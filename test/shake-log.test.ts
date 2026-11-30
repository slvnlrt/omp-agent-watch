import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { shakeWriter } from "../src/shake-log.ts";

test("prunes only expired daily shake logs and keeps complete JSON lines across a UTC day boundary", async t => {
	const dir = await mkdtemp(join(tmpdir(), "agent-watch-log-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	for (const name of ["shakes.jsonl", "shakes-2026-10-31.jsonl", "shakes-2026-11-01.jsonl", "other.jsonl"]) {
		await writeFile(join(dir, name), "keep unless expired");
	}
	let now = Date.parse("2026-11-30T23:59:59Z");
	const write = shakeWriter(dir, () => now);
	const row = { agent: "A", parent: "Main", time: new Date(now).toISOString(), model: null, freed: null, tokensBefore: null, tokensAfter: null };
	await write(row);
	await write(row);
	assert.deepEqual((await readdir(dir)).sort(), ["other.jsonl", "shakes-2026-11-01.jsonl", "shakes-2026-11-30.jsonl", "shakes.jsonl"]);
	assert.equal(await readFile(join(dir, "shakes-2026-11-30.jsonl"), "utf8"), `${JSON.stringify(row)}\n`.repeat(2));
	now += 1_000;
	await write(row);
	assert.deepEqual((await readdir(dir)).sort(), ["other.jsonl", "shakes-2026-11-30.jsonl", "shakes-2026-12-01.jsonl", "shakes.jsonl"]);
});
