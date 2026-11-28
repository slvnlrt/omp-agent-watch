import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setImmediate as nextMacrotask } from "node:timers/promises";
import {
	type AgentRefLike,
	type BranchEntryLike,
	classifyCompaction,
	collectSnapshots,
	createAgentWatch,
	CUSTOM_TYPE,
	DEFAULT_CONFIG,
	evaluate,
	firstReadingAfter,
	formatAlerts,
	formatTokens,
	type MessageLike,
	type RegistryLike,
	resolveConfig,
	restoreSeen,
	type ShakeLogRecord,
	snapshotOf,
	tickIntervalMs,
	type WatchApi,
	type WatchContext,
} from "../src/watch.ts";

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 27, 12, 0, 0);

function assistant(timestamp: number, context: number, model = "claude-opus-5-5"): MessageLike {
	return {
		role: "assistant",
		timestamp,
		provider: "anthropic",
		model,
		usage: { input: 2, cacheRead: context - 1002, cacheWrite: 1000 },
	};
}

type RefExtra = Partial<AgentRefLike> & {
	runStartedAt?: number;
	streaming?: boolean;
	hasPendingWake?: boolean;
	cacheWarmingStatus?: { state?: string; reason?: string };
	/** Listeners registered through `session.subscribe`, so a test can emit session events. */
	listeners?: ((event: unknown) => void)[];
};

function ref(id: string, messages: MessageLike[], extra: RefExtra = {}): AgentRefLike {
	const { runStartedAt, streaming, hasPendingWake, cacheWarmingStatus, listeners, ...rest } = extra;
	return {
		id,
		kind: "sub",
		status: "running",
		sessionFile: `/sessions/main/${id.replaceAll(".", "/")}.jsonl`,
		createdAt: T0 - 120 * MIN,
		session: {
			agent: { state: { messages, streamMessage: streaming ? {} : null } },
			runStartedAt: runStartedAt ?? T0 - 100 * MIN,
			...(hasPendingWake === undefined ? {} : { hasPendingWake }),
			...(cacheWarmingStatus === undefined ? {} : { cacheWarmingStatus }),
			...(listeners === undefined
				? {}
				: {
						subscribe: (listener: (event: unknown) => void) => {
							listeners.push(listener);
							return () => void listeners.splice(listeners.indexOf(listener), 1);
						},
					}),
		},
		...rest,
	};
}

function registryOf(refs: AgentRefLike[]): RegistryLike {
	return { list: () => refs, isRunning: r => r.status === "running" && r.session?.runStartedAt !== undefined };
}

describe("resolveConfig", () => {
	it("uses defaults when nothing is set", () => {
		const { config, sources, problems } = resolveConfig({}, {});
		assert.deepEqual(config, { handoverAfterShakeTokens: 280_000, ceilingTokens: 420_000, idleMinutes: 50 });
		assert.deepEqual(config, DEFAULT_CONFIG);
		assert.deepEqual(sources, { handoverAfterShakeTokens: "default", ceilingTokens: "default", idleMinutes: "default" });
		assert.deepEqual(problems, []);
	});

	it("prefers the plugin setting, then the environment", () => {
		const { config, sources } = resolveConfig(
			{ handoverAfterShakeTokens: 250_000 },
			{ OMP_AGENT_WATCH_HANDOVER_AFTER_SHAKE_TOKENS: "20000", OMP_AGENT_WATCH_CEILING_TOKENS: "400000", OMP_AGENT_WATCH_IDLE_MINUTES: "2" },
		);
		assert.deepEqual(config, { handoverAfterShakeTokens: 250_000, ceilingTokens: 400_000, idleMinutes: 2 });
		assert.deepEqual(sources, { handoverAfterShakeTokens: "setting", ceilingTokens: "env", idleMinutes: "env" });
	});

	it("reports and skips invalid values; 0 is a valid value (disabled)", () => {
		const { config, problems } = resolveConfig({ idleMinutes: "soon" }, { OMP_AGENT_WATCH_IDLE_MINUTES: "0" });
		assert.equal(config.idleMinutes, 0);
		assert.equal(problems.length, 1);
		assert.match(problems[0], /idleMinutes/);
	});

	it("derives the check interval from the idle threshold", () => {
		assert.equal(tickIntervalMs({ ...DEFAULT_CONFIG, idleMinutes: 50 }), 60_000);
		assert.equal(tickIntervalMs({ ...DEFAULT_CONFIG, idleMinutes: 2 }), 30_000);
		assert.equal(tickIntervalMs({ ...DEFAULT_CONFIG, idleMinutes: 0.01 }), 5_000);
		assert.equal(tickIntervalMs({ ...DEFAULT_CONFIG, idleMinutes: 0 }), 60_000);
	});
});

describe("snapshotOf", () => {
	it("reads the latest request time, model and context", () => {
		const s = snapshotOf(ref("A.B", [assistant(T0 - 30 * MIN, 100_000), { role: "toolResult" }, assistant(T0 - 10 * MIN, 120_000)]), true);
		assert.ok(s);
		assert.equal(s.lastRequestAt, T0 - 10 * MIN);
		assert.equal(s.contextTokens, 120_000);
		assert.equal(s.model, "anthropic/claude-opus-5-5");
		assert.equal(s.parentId, "A");
		assert.equal(s.key, "/sessions/main/A/B.jsonl");
	});

	it("takes the time of a failed request but the context of the last one with usage", () => {
		const failed: MessageLike = { role: "assistant", timestamp: T0 - 5 * MIN, provider: "anthropic", model: "x", usage: { input: 0 } };
		const s = snapshotOf(ref("A", [assistant(T0 - 20 * MIN, 90_000), failed]), true);
		assert.equal(s?.lastRequestAt, T0 - 5 * MIN);
		assert.equal(s?.contextTokens, 90_000);
		assert.equal(s?.parentId, "Main");
	});

	it("counts a run started after the last request as activity (revived agent)", () => {
		const s = snapshotOf(ref("A", [assistant(T0 - 600 * MIN, 50_000)], { runStartedAt: T0 - 1000 }), true);
		assert.equal(s?.lastRequestAt, T0 - 1000);
	});

	it("skips the main agent, advisors and agents without a live session", () => {
		assert.equal(snapshotOf({ ...ref("Main", []), kind: "main" }, true), undefined);
		assert.equal(snapshotOf({ ...ref("advisor", []), kind: "advisor" }, true), undefined);
		assert.equal(snapshotOf({ ...ref("A", []), status: "parked", session: null }, false), undefined);
	});
});

describe("evaluate", () => {
	const config = DEFAULT_CONFIG;
	const shaken = (tokensBefore: number | undefined, tokensAfter: number | undefined) => ({
		key: "/sessions/main/S/W.jsonl",
		id: "S.W",
		parentId: "S",
		model: "anthropic/claude-opus-5-5",
		at: T0 - MIN,
		tokensBefore,
		tokensAfter,
	});

	it("alerts once per agent when the context is above the ceiling, by any route", () => {
		const snaps = collectSnapshots(registryOf([ref("Big", [assistant(T0 - MIN, 430_000)]), ref("Edge", [assistant(T0 - MIN, 420_000)]), ref("Small", [assistant(T0 - MIN, 300_000)])]));
		const alerts = evaluate(snaps, T0, config, new Set());
		assert.deepEqual(alerts.map(a => `${a.kind}:${a.agent.id}`), ["ceiling:Big"]);
		assert.match(formatAlerts(alerts, config), /- Ceiling: `Big` \(parent `Main`\) is at 430K tokens, above the 420K ceiling; model anthropic\/claude-opus-5-5;/);
		assert.deepEqual(evaluate(snaps, T0 + MIN, config, new Set(alerts.map(a => a.key))), []);
	});

	it("alerts handover due when a shake leaves the context above the threshold", () => {
		const alerts = evaluate([], T0, config, new Set(), { shakes: [shaken(400_000, 300_000)], summaries: [] });
		assert.deepEqual(alerts.map(a => a.kind), ["handover"]);
		const text = formatAlerts(alerts, config);
		assert.match(text, /- Handover due: `S\.W` \(parent `S`\) is at 300K tokens after an automatic shake \(it was 400K before\), still above the 280K recovery threshold\./);
		assert.match(text, /commit and write its checkpoint now, then continue with a fresh agent/);
		assert.deepEqual(evaluate([], T0 + MIN, config, new Set(alerts.map(a => a.key)), { shakes: [shaken(400_000, 300_000)], summaries: [] }), []);
	});

	it("does not alert when a shake brings the context to or below the threshold, or its result is unknown", () => {
		const events = { shakes: [shaken(400_000, 200_000), shaken(400_000, 280_000), shaken(400_000, undefined)], summaries: [] };
		assert.deepEqual(evaluate([], T0, config, new Set(), events), []);
		assert.deepEqual(evaluate([], T0, { ...config, handoverAfterShakeTokens: 0 }, new Set(), { shakes: [shaken(400_000, 900_000)], summaries: [] }), []);
	});

	it("alerts on a summary compaction, once per compaction, with the rules-may-be-lost advice", () => {
		const summary = { key: "/sessions/main/S/W.jsonl", id: "S.W", parentId: "S", model: "anthropic/claude-opus-5-5", at: T0 - MIN, method: "remote", tokensBefore: 371_000 };
		const alerts = evaluate([], T0, config, new Set(), { shakes: [], summaries: [summary] });
		assert.deepEqual(alerts.map(a => a.kind), ["summary"]);
		assert.match(formatAlerts(alerts, config), /- Summary compaction: `S\.W` \(parent `S`\) was compacted from 371K tokens by a summary \(method remote\), not by a shake\. Its standing rules may be lost: have it re-read its brief and checkpoint, or rotate it;/);
		assert.deepEqual(evaluate([], T0, config, new Set(alerts.map(a => a.key)), { shakes: [], summaries: [summary] }), []);
		assert.equal(evaluate([], T0, config, new Set(alerts.map(a => a.key)), { shakes: [], summaries: [{ ...summary, at: T0 }] }).length, 1);
	});

	it("alerts once per idle spell, again after a new request", () => {
		const seen = new Set<string>();
		const idle = collectSnapshots(registryOf([ref("W", [assistant(T0 - 51 * MIN, 1000)])]));
		const first = evaluate(idle, T0, config, seen);
		assert.deepEqual(first.map(a => a.kind), ["idle"]);
		for (const a of first) seen.add(a.key);
		assert.deepEqual(evaluate(idle, T0 + 30 * MIN, config, seen), []);
		const later = collectSnapshots(registryOf([ref("W", [assistant(T0 - 51 * MIN, 1000), assistant(T0 + 10 * MIN, 2000)])]));
		assert.deepEqual(evaluate(later, T0 + 59 * MIN, config, seen), []);
		assert.deepEqual(evaluate(later, T0 + 60 * MIN, config, seen).map(a => a.kind), ["idle"]);
	});

	it("does not call finished, streaming or recently active agents idle", () => {
		const snaps = collectSnapshots(
			registryOf([
				ref("Done", [assistant(T0 - 90 * MIN, 1000)], { status: "idle" }),
				ref("Streaming", [assistant(T0 - 90 * MIN, 1000)], { streaming: true }),
				ref("Fresh", [assistant(T0 - 49 * MIN, 1000)]),
			]),
		);
		assert.deepEqual(evaluate(snaps, T0, config, new Set()), []);
	});

	it("honours disabled thresholds", () => {
		const snaps = collectSnapshots(registryOf([ref("X", [assistant(T0 - 90 * MIN, 900_000)])]));
		assert.deepEqual(evaluate(snaps, T0, { handoverAfterShakeTokens: 0, ceilingTokens: 0, idleMinutes: 0 }, new Set()), []);
	});

	it("does not call a run paused on live children or jobs idle (its cache warmer refreshes it)", () => {
		const old = [assistant(T0 - 111 * MIN, 150_000)];
		const snaps = collectSnapshots(
			registryOf([
				ref("PausedMirror", old, { hasPendingWake: true }),
				ref("PausedScheduled", old, { hasPendingWake: true, cacheWarmingStatus: { state: "scheduled" } }),
				ref("PausedRefreshing", old, { hasPendingWake: true, cacheWarmingStatus: { state: "refreshing" } }),
				ref("PausedBridging", old, { hasPendingWake: true, cacheWarmingStatus: { state: "inactive", reason: "bridge compaction in progress" } }),
			]),
		);
		assert.deepEqual(snaps.map(s => s.warmed), [true, true, true, true]);
		assert.deepEqual(evaluate(snaps, T0, config, new Set()), []);
	});

	it("still alerts on a run with no live child or job, and on a paused run whose warmer has stopped", () => {
		const old = [assistant(T0 - 111 * MIN, 150_000)];
		const snaps = collectSnapshots(
			registryOf([
				ref("NothingLive", old, { hasPendingWake: false }),
				ref("UnknownHost", old),
				ref("WarmerMissed", old, { hasPendingWake: true, cacheWarmingStatus: { state: "inactive", reason: "refresh missed the cache" } }),
			]),
		);
		const alerts = evaluate(snaps, T0, config, new Set());
		assert.deepEqual(alerts.map(a => a.agent.id), ["NothingLive", "UnknownHost", "WarmerMissed"]);
		assert.match(formatAlerts(alerts, config), /`WarmerMissed` .* and is still running; its cache warmer has stopped \(refresh missed the cache\);/);
		assert.doesNotMatch(formatAlerts(alerts.slice(0, 1), config), /warmer/);
	});
});

describe("formatting and persistence", () => {
	it("formats token counts", () => {
		assert.equal(formatTokens(950), "950");
		assert.equal(formatTokens(512_345), "512K");
		assert.equal(formatTokens(1_234_567), "1.23M");
	});

	it("restores notified keys from the session branch", () => {
		const seen = new Set<string>();
		const entries: BranchEntryLike[] = [
			{ type: "custom_message", customType: CUSTOM_TYPE, details: { version: 1, alerts: [{ key: "context|/a.jsonl" }] } },
			{ type: "custom_message", customType: "other", details: { alerts: [{ key: "nope" }] } },
			{ type: "message" },
		];
		restoreSeen(entries, seen);
		assert.deepEqual([...seen], ["context|/a.jsonl"]);
	});
});

describe("compaction events", () => {
	const end = (fields: Record<string, unknown>) => ({ type: "auto_compaction_end", aborted: false, willRetry: false, ...fields });

	it("recognises a committed shake and a committed summary of each method", () => {
		assert.deepEqual(classifyCompaction(end({ action: "shake", result: undefined, skipped: false })), { kind: "shake" });
		for (const action of ["remote", "snapcompact", "handoff"]) {
			assert.deepEqual(classifyCompaction(end({ action, result: { summary: "s", tokensBefore: 371_000 } })), { kind: "summary", method: action, tokensBefore: 371_000 });
		}
		assert.deepEqual(classifyCompaction(end({ action: "context-full", result: { summary: "s" } })), { kind: "summary", method: "soft", tokensBefore: undefined });
	});

	it("ignores starts, aborted, skipped and failed passes, and anything else", () => {
		assert.equal(classifyCompaction({ type: "auto_compaction_start", reason: "threshold", action: "shake" }), undefined);
		assert.equal(classifyCompaction(end({ action: "shake", aborted: true })), undefined);
		assert.equal(classifyCompaction(end({ action: "shake", skipped: true })), undefined);
		assert.equal(classifyCompaction(end({ action: "shake", errorMessage: "Auto-shake reclaimed ~9 tokens but context is still above the threshold; trying the next preferred compaction method." })), undefined);
		assert.equal(classifyCompaction(end({ action: "remote", result: undefined })), undefined);
		assert.equal(classifyCompaction(end({ action: "remote", result: { summary: "s" }, errorMessage: "boom" })), undefined);
		assert.equal(classifyCompaction({ type: "message_end" }), undefined);
		assert.equal(classifyCompaction(null), undefined);
		assert.equal(classifyCompaction("auto_compaction_end"), undefined);
	});

	it("takes the first request after a bound, not the latest", () => {
		const messages = [assistant(T0 - 5 * MIN, 390_000), { role: "toolResult" }, assistant(T0, 1_500), assistant(T0 + MIN, 300_000), assistant(T0 + 2 * MIN, 310_000)];
		assert.deepEqual(firstReadingAfter(messages, T0 - 5 * MIN), { tokens: 1_500, at: T0 });
		assert.deepEqual(firstReadingAfter(messages, T0), { tokens: 300_000, at: T0 + MIN });
		assert.equal(firstReadingAfter(messages, T0 + 2 * MIN), undefined);
	});
});

describe("createAgentWatch", () => {
	type Listeners = ((event: unknown) => void)[];

	function harness(refs: AgentRefLike[], opts: { branch?: BranchEntryLike[]; kind?: string; settings?: Record<string, unknown>; logFails?: boolean } = {}) {
		const { branch = [], kind = "main", settings = { ceilingTokens: 20_000, idleMinutes: 2 }, logFails = false } = opts;
		const handlers = new Map<string, (event: unknown, ctx: WatchContext) => unknown>();
		const sent: { message: Parameters<WatchApi["sendMessage"]>[0]; options: Parameters<WatchApi["sendMessage"]>[1] }[] = [];
		const intervals: { fn: () => unknown; ms: number }[] = [];
		const logged: ShakeLogRecord[] = [];
		const notices: string[] = [];
		const pi: WatchApi = {
			on: (event, handler) => void handlers.set(event, handler),
			sendMessage: (message, options) => void sent.push({ message, options }),
			registerCommand: () => {},
		};
		const ctx: WatchContext = {
			cwd: "/tmp",
			agent: { kind, id: kind === "main" ? "Main" : "Sub" },
			sessionManager: { getBranch: () => branch },
			ui: { notify: message => void notices.push(message) },
			setInterval: (fn, ms) => intervals.push({ fn, ms }),
			clearTimer: () => {},
		};
		let clock = T0;
		createAgentWatch(pi, {
			registry: () => registryOf(refs),
			loadSettings: async () => settings,
			env: {},
			now: () => clock,
			logShake: record => {
				if (logFails) throw new Error("disk full");
				logged.push(record);
			},
		});
		return {
			start: () => handlers.get("session_start")?.({}, ctx),
			// The watcher's interval callback returns the tick's promise; awaiting it needs no real timer.
			tick: async () => {
				await intervals[0].fn();
				// The shake log is written from a detached promise chain: let it settle.
				await nextMacrotask();
			},
			advance: (ms: number) => void (clock += ms),
			sent,
			intervals,
			logged,
			notices,
		};
	}

	const shakeEnd = { type: "auto_compaction_end", action: "shake", result: undefined, aborted: false, willRetry: false, skipped: false };
	const summaryEnd = { type: "auto_compaction_end", action: "remote", result: { summary: "s", tokensBefore: 371_000 }, aborted: false, willRetry: false };
	const emit = (listeners: Listeners, event: unknown) => {
		for (const listener of [...listeners]) listener(event);
	};
	/** Watcher with the ceiling and idle alerts off, so that only compaction alerts can fire. */
	const compactionOnly = { settings: { ceilingTokens: 0, idleMinutes: 0 } };

	it("arms only in the main session", async () => {
		const h = harness([], { kind: "sub" });
		await h.start();
		assert.equal(h.intervals.length, 0);
	});

	it("sends one batched aside notification per new alert and never repeats it", async () => {
		const h = harness([ref("S.W", [assistant(T0 - 3 * MIN, 25_000)])]);
		await h.start();
		assert.equal(h.intervals[0].ms, 30_000);
		await h.tick();
		assert.equal(h.sent.length, 1);
		const { message, options } = h.sent[0];
		assert.deepEqual(options, { deliverAs: "aside", triggerTurn: true });
		assert.equal(message.customType, CUSTOM_TYPE);
		assert.match(message.content, /Ceiling: `S\.W` \(parent `S`\) is at 25K tokens, above the 20K ceiling; model anthropic\/claude-opus-5-5/);
		assert.match(message.content, /Idle: `S\.W` \(parent `S`\) has made no model request for 3 min/);
		h.advance(MIN);
		await h.tick();
		assert.equal(h.sent.length, 1);
	});

	it("does not repeat after a restart (keys come back from the transcript)", async () => {
		const agent = ref("S.W", [assistant(T0 - 3 * MIN, 25_000)]);
		const first = harness([agent]);
		await first.start();
		await first.tick();
		const persisted: BranchEntryLike = { type: "custom_message", customType: CUSTOM_TYPE, details: first.sent[0].message.details };
		const restarted = harness([agent], { branch: [persisted] });
		await restarted.start();
		await restarted.tick();
		assert.equal(restarted.sent.length, 0);
	});

	it("handover due: a shake that leaves the next request above 280K alerts, and is logged with its before and after", async () => {
		const messages = [assistant(T0 - 5 * MIN, 390_000)];
		const listeners: Listeners = [];
		const h = harness([ref("S.W", messages, { listeners })], compactionOnly);
		await h.start();
		await h.tick();
		assert.equal(listeners.length, 1);
		emit(listeners, shakeEnd);
		await h.tick();
		assert.equal(h.sent.length, 0, "no alert before the agent's next request");
		assert.equal(h.logged.length, 0);
		messages.push(assistant(T0 + MIN, 300_000), assistant(T0 + 2 * MIN, 305_000));
		h.advance(3 * MIN);
		await h.tick();
		assert.equal(h.sent.length, 1);
		assert.match(h.sent[0].message.content, /- Handover due: `S\.W` \(parent `S`\) is at 300K tokens after an automatic shake \(it was 390K before\), still above the 280K recovery threshold\./);
		assert.deepEqual(h.logged, [
			{ time: new Date(T0).toISOString(), agent: "S.W", parent: "S", model: "anthropic/claude-opus-5-5", tokensBefore: 390_000, tokensAfter: 300_000, freed: 90_000 },
		]);
		await h.tick();
		assert.equal(h.sent.length, 1);
		assert.equal(h.logged.length, 1);
	});

	it("a shake that brings the context below 280K raises no alert but is still logged", async () => {
		const messages = [assistant(T0 - 5 * MIN, 360_000)];
		const listeners: Listeners = [];
		const h = harness([ref("S.W", messages, { listeners })], compactionOnly);
		await h.start();
		await h.tick();
		emit(listeners, shakeEnd);
		messages.push(assistant(T0 + MIN, 150_000));
		h.advance(2 * MIN);
		await h.tick();
		assert.equal(h.sent.length, 0);
		assert.equal(h.logged.length, 1);
		assert.equal(h.logged[0].tokensBefore, 360_000);
		assert.equal(h.logged[0].tokensAfter, 150_000);
		assert.equal(h.logged[0].freed, 210_000);
	});

	it("summary happened: a committed summary compaction alerts once, with its method", async () => {
		const listeners: Listeners = [];
		const h = harness([ref("S.W", [assistant(T0 - 5 * MIN, 371_000)], { listeners })], compactionOnly);
		await h.start();
		await h.tick();
		emit(listeners, summaryEnd);
		await h.tick();
		assert.equal(h.sent.length, 1);
		assert.match(h.sent[0].message.content, /- Summary compaction: `S\.W` \(parent `S`\) was compacted from 371K tokens by a summary \(method remote\), not by a shake\. Its standing rules may be lost: have it re-read its brief and checkpoint, or rotate it;/);
		await h.tick();
		assert.equal(h.sent.length, 1);
		assert.equal(h.logged.length, 0, "a summary is not a shake");
	});

	it("raises nothing for aborted, skipped or failed passes", async () => {
		const messages = [assistant(T0 - 5 * MIN, 390_000)];
		const listeners: Listeners = [];
		const h = harness([ref("S.W", messages, { listeners })], compactionOnly);
		await h.start();
		await h.tick();
		emit(listeners, { ...shakeEnd, aborted: true });
		emit(listeners, { ...shakeEnd, skipped: true });
		emit(listeners, { ...shakeEnd, errorMessage: "Auto-shake reclaimed ~9 tokens but context is still above the threshold; trying the next preferred compaction method." });
		emit(listeners, { ...summaryEnd, result: undefined, errorMessage: "Auto-compaction failed: boom" });
		messages.push(assistant(T0 + MIN, 300_000));
		await h.tick();
		assert.equal(h.sent.length, 0);
		assert.equal(h.logged.length, 0);
	});

	it("hard ceiling: backstop for any route, once per agent", async () => {
		const h = harness([ref("S.W", [assistant(T0, 430_000)]), ref("S.X", [assistant(T0, 400_000)])], { settings: { idleMinutes: 0 } });
		await h.start();
		await h.tick();
		assert.equal(h.sent.length, 1);
		assert.match(h.sent[0].message.content, /- Ceiling: `S\.W` \(parent `S`\) is at 430K tokens, above the 420K ceiling/);
		assert.doesNotMatch(h.sent[0].message.content, /S\.X/);
		await h.tick();
		assert.equal(h.sent.length, 1);
	});

	it("logs a shake as unresolved when the agent leaves, or is compacted again, before its next request", async () => {
		const leftListeners: Listeners = [];
		const againListeners: Listeners = [];
		const refs = [
			ref("S.L", [assistant(T0 - 5 * MIN, 390_000)], { listeners: leftListeners }),
			ref("S.A", [assistant(T0 - 5 * MIN, 380_000)], { listeners: againListeners }),
		];
		const h = harness(refs, compactionOnly);
		await h.start();
		await h.tick();
		emit(leftListeners, shakeEnd);
		emit(againListeners, shakeEnd);
		emit(againListeners, summaryEnd);
		refs.splice(0, 1);
		await h.tick();
		const byAgent = Object.fromEntries(h.logged.map(r => [r.agent, r]));
		assert.equal(h.logged.length, 2);
		assert.deepEqual([byAgent["S.L"].tokensBefore, byAgent["S.L"].tokensAfter, byAgent["S.L"].freed, byAgent["S.L"].unresolved], [390_000, null, null, "agent left before its next request"]);
		assert.deepEqual([byAgent["S.A"].tokensBefore, byAgent["S.A"].tokensAfter, byAgent["S.A"].unresolved], [380_000, null, "compacted again before its next request"]);
		assert.equal(h.sent.length, 1, "only the summary of S.A alerts");
		assert.match(h.sent[0].message.content, /Summary compaction: `S\.A`/);
	});

	it("subscribes once per live subagent and drops the subscription when the agent leaves", async () => {
		const listeners: Listeners = [];
		const refs = [ref("S.W", [assistant(T0 - 5 * MIN, 100_000)], { listeners })];
		const h = harness(refs, compactionOnly);
		await h.start();
		await h.tick();
		await h.tick();
		assert.equal(listeners.length, 1);
		refs.length = 0;
		await h.tick();
		assert.equal(listeners.length, 0);
	});

	it("warns once when the shake log cannot be written", async () => {
		const messages = [assistant(T0 - 5 * MIN, 390_000)];
		const listeners: Listeners = [];
		const h = harness([ref("S.W", messages, { listeners })], { ...compactionOnly, logFails: true });
		await h.start();
		await h.tick();
		emit(listeners, shakeEnd);
		messages.push(assistant(T0 + MIN, 150_000));
		await h.tick();
		emit(listeners, shakeEnd);
		messages.push(assistant(T0 + 2 * MIN, 150_000));
		await h.tick();
		assert.deepEqual(h.notices, ["agent-watch: cannot write the shake log (Error: disk full)"]);
	});
});
