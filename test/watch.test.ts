import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	type AgentRefLike,
	type BranchEntryLike,
	collectSnapshots,
	createAgentWatch,
	CUSTOM_TYPE,
	DEFAULT_CONFIG,
	evaluate,
	formatAlerts,
	formatTokens,
	type MessageLike,
	type RegistryLike,
	resolveConfig,
	restoreSeen,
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
};

function ref(id: string, messages: MessageLike[], extra: RefExtra = {}): AgentRefLike {
	const { runStartedAt, streaming, hasPendingWake, cacheWarmingStatus, ...rest } = extra;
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
		assert.deepEqual(config, DEFAULT_CONFIG);
		assert.deepEqual(sources, { contextThresholdTokens: "default", idleMinutes: "default" });
		assert.deepEqual(problems, []);
	});

	it("prefers the plugin setting, then the environment", () => {
		const { config, sources } = resolveConfig(
			{ contextThresholdTokens: 400_000 },
			{ OMP_AGENT_WATCH_CONTEXT_TOKENS: "20000", OMP_AGENT_WATCH_IDLE_MINUTES: "2" },
		);
		assert.deepEqual(config, { contextThresholdTokens: 400_000, idleMinutes: 2 });
		assert.deepEqual(sources, { contextThresholdTokens: "setting", idleMinutes: "env" });
	});

	it("reports and skips invalid values; 0 is a valid value (disabled)", () => {
		const { config, problems } = resolveConfig({ idleMinutes: "soon" }, { OMP_AGENT_WATCH_IDLE_MINUTES: "0" });
		assert.equal(config.idleMinutes, 0);
		assert.equal(problems.length, 1);
		assert.match(problems[0], /idleMinutes/);
	});

	it("derives the check interval from the idle threshold", () => {
		assert.equal(tickIntervalMs({ contextThresholdTokens: 1, idleMinutes: 50 }), 60_000);
		assert.equal(tickIntervalMs({ contextThresholdTokens: 1, idleMinutes: 2 }), 30_000);
		assert.equal(tickIntervalMs({ contextThresholdTokens: 1, idleMinutes: 0.01 }), 5_000);
		assert.equal(tickIntervalMs({ contextThresholdTokens: 1, idleMinutes: 0 }), 60_000);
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
	const config = { contextThresholdTokens: 500_000, idleMinutes: 50 };

	it("alerts once per agent on context", () => {
		const snaps = collectSnapshots(registryOf([ref("Big", [assistant(T0 - MIN, 510_000)]), ref("Small", [assistant(T0 - MIN, 300_000)])]));
		const alerts = evaluate(snaps, T0, config, new Set());
		assert.deepEqual(alerts.map(a => `${a.kind}:${a.agent.id}`), ["context:Big"]);
		assert.deepEqual(evaluate(snaps, T0 + MIN, config, new Set(alerts.map(a => a.key))), []);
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
		assert.deepEqual(evaluate(snaps, T0, { contextThresholdTokens: 0, idleMinutes: 0 }, new Set()), []);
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

describe("createAgentWatch", () => {
	function harness(refs: AgentRefLike[], branch: BranchEntryLike[] = [], kind = "main") {
		const handlers = new Map<string, (event: unknown, ctx: WatchContext) => unknown>();
		const sent: { message: Parameters<WatchApi["sendMessage"]>[0]; options: Parameters<WatchApi["sendMessage"]>[1] }[] = [];
		const intervals: { fn: () => unknown; ms: number }[] = [];
		const pi: WatchApi = {
			on: (event, handler) => void handlers.set(event, handler),
			sendMessage: (message, options) => void sent.push({ message, options }),
			registerCommand: () => {},
		};
		const ctx: WatchContext = {
			cwd: "/tmp",
			agent: { kind, id: kind === "main" ? "Main" : "Sub" },
			sessionManager: { getBranch: () => branch },
			setInterval: (fn, ms) => intervals.push({ fn, ms }),
			clearTimer: () => {},
		};
		let clock = T0;
		createAgentWatch(pi, {
			registry: () => registryOf(refs),
			loadSettings: async () => ({ contextThresholdTokens: 20_000, idleMinutes: 2 }),
			env: {},
			now: () => clock,
		});
		return {
			start: () => handlers.get("session_start")?.({}, ctx),
			// The watcher's interval callback returns the tick's promise; awaiting it needs no real timer.
			tick: async () => {
				await intervals[0].fn();
			},
			advance: (ms: number) => void (clock += ms),
			sent,
			intervals,
		};
	}

	it("arms only in the main session", async () => {
		const h = harness([], [], "sub");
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
		assert.match(message.content, /Context: `S\.W` \(parent `S`\) is at 25K tokens, past the 20K threshold; model anthropic\/claude-opus-5-5/);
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
		const restarted = harness([agent], [persisted]);
		await restarted.start();
		await restarted.tick();
		assert.equal(restarted.sent.length, 0);
	});
});
