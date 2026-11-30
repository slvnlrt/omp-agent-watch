// Type-check-only declarations of the host values this plugin imports. At run time Oh My Pi resolves these
// specifiers to its own bundled copy; the plugin reads them through the structural types in src/watch.ts.
declare module "@oh-my-pi/pi-coding-agent" {
	export const AgentRegistry: { global(): unknown };
}

declare module "@oh-my-pi/pi-coding-agent/extensibility/plugins" {
	export function getPluginSettings(pluginName: string, cwd: string): Promise<Record<string, unknown>>;
}

declare module "@oh-my-pi/pi-utils/dirs" {
	export const VERSION: string;
	export function getDaemonDir(): string;
	export function getPluginsLockfile(): string;
}

declare module "@oh-my-pi/pi-natives" {
	interface LineConnection {
		start(onLine: (line: string) => void, onClose: () => void): void;
		send(line: string): void;
		destroy(): void;
	}
	export const IpcConnection: {
		connect(endpoint: string, opts: { framing: "lines"; timeoutMs: number }): Promise<LineConnection>;
	};
	export function ipcEndpoint(dir: string, name: string): string;
}
