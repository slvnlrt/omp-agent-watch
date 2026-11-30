import { readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { WatchContext } from "./watch.ts";

/** Fields of the installed daemon's UnitSnapshot, not the human-facing proc listing. */
export interface LaunchUnitLike {
	kind: string;
	owner?: string;
	state: string;
	pids: readonly number[];
	policy: { hold: string };
	startedAt?: number;
}

/** `launch/services.ts` uses a spawn-capable client. Reuse its native line IPC and v1 list RPC
 * without opening a service, subscribing to events, or giving it any path that starts the daemon. */
export async function listLaunchServices(
	cwds: ReadonlySet<string>,
	ctx: WatchContext,
	signal: AbortSignal,
): Promise<readonly LaunchUnitLike[] | undefined> {
	if (cwds.size === 0) return [];
	if (signal.aborted || process.env.OMP_DAEMON_TCP?.trim()) return undefined;
	// Host-internal exports are optional: an incompatible OMP must only lose this coverage.
	const { getDaemonDir, VERSION } = await import("@oh-my-pi/pi-utils/dirs");
	const { IpcConnection, ipcEndpoint } = await import("@oh-my-pi/pi-natives");
	const dir = process.env.OMP_DAEMON_DIR || getDaemonDir();
	let token: string;
	try {
		token = (await readFile(join(dir, "token"), { encoding: "utf8", signal })).trim();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	if (!token || signal.aborted) return undefined;
	const scopes = new Set(await Promise.all([...cwds].map(cwd => realpath(cwd).catch(() => resolve(cwd)))));
	if (signal.aborted) return undefined;
	const socket = await IpcConnection.connect(ipcEndpoint(dir, "daemon"), { framing: "lines", timeoutMs: 250 });
	if (signal.aborted) {
		socket.destroy();
		return undefined;
	}
	return new Promise(resolve => {
		const units: LaunchUnitLike[] = [];
		const pending = new Set<string>();
		let welcomed = false;
		let complete = false;
		let timer: unknown;
		const finish = (result?: readonly LaunchUnitLike[]): void => {
			if (complete) return;
			complete = true;
			signal.removeEventListener("abort", cancel);
			try {
				if (timer !== undefined) ctx.clearTimer(timer);
			} catch {
				// Closing sessions can already have disposed their timers.
			} finally {
				socket.destroy();
				resolve(result);
			}
		};
		const cancel = () => finish();
		signal.addEventListener("abort", cancel, { once: true });
		try {
			timer = ctx.setTimeout(cancel, 750);
			socket.start(line => {
				if (complete) return;
				try {
					const message = JSON.parse(line) as { v?: number; daemon?: unknown; id?: string; ok?: boolean; result?: { units?: LaunchUnitLike[] } };
					if (!welcomed) {
						if (message.v !== 1 || !message.daemon) return finish();
						welcomed = true;
						let sequence = 0;
						for (const cwd of scopes) {
							const id = String(++sequence);
							pending.add(id);
							socket.send(JSON.stringify({ id, op: "list", kind: "proc", scope: { kind: "project", dir: cwd } }));
						}
						return;
					}
					if (message.id === undefined || !pending.delete(message.id)) return;
					if (!message.ok || !Array.isArray(message.result?.units)) return finish();
					for (const unit of message.result.units) units.push(unit);
					if (pending.size === 0) finish(units);
				} catch {
					finish();
				}
			}, cancel);
			// The protocol accepts an empty executable vector; this client never offers an upgrade executable.
			socket.send(JSON.stringify({ v: 1, token, client: { pid: process.pid, build: VERSION, exe: [] } }));
		} catch {
			finish();
		}
	});
}
