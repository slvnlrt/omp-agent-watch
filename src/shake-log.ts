import { appendFile, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ShakeLogRecord } from "./watch.ts";

const DAY = 86_400_000;

/** All Main processes append to the same UTC day; no rename or shared rotation lock. */
export function shakeWriter(directory: string, now: () => number = Date.now) {
	let preparedDay: string | undefined;
	return async (record: ShakeLogRecord): Promise<void> => {
		const time = now();
		const day = new Date(time).toISOString().slice(0, 10);
		if (preparedDay !== day) {
			await mkdir(directory, { recursive: true });
			const cutoff = new Date(time - 29 * DAY).toISOString().slice(0, 10);
			for (const name of await readdir(directory)) {
				const date = /^shakes-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name)?.[1];
				if (date && date < cutoff) await rm(join(directory, name), { force: true });
			}
			preparedDay = day;
		}
		await appendFile(join(directory, `shakes-${day}.jsonl`), `${JSON.stringify(record)}\n`);
	};
}
