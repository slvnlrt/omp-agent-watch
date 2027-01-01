import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { setImmediate as nextMacrotask } from "node:timers/promises";
import type { LaunchUnitLike } from "../src/launch-services.ts";
import type { HookResult } from "../src/report-hook.ts";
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
	formatTime,
	formatTokens,
	type MessageLike,
	type RegistryLike,
	resolveAuthorizedHook,
	resolveConfig,
	restoreSeen,
	type ShakeLogRecord,
	snapshotOf,
	tickIntervalMs,
	type WatchApi,
	type WatchContext,
	type WatchDeps,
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
			getAsyncJobSnapshot: () => ({ running: [] }),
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

/** A transcript as Oh My Pi writes it at spawn, removed after the test. */
function transcript(t: TestContext, agent: string, compactionThreshold?: { thresholdPercent: number; thresholdTokens: number }): string {
	const dir = mkdtempSync(join(tmpdir(), "agent-watch-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const sessionFile = join(dir, "agent.jsonl");
	// A system prompt longer than one read, as in real transcripts.
	const entries = [{ type: "session", version: 3 }, { type: "session_init", systemPrompt: "é".repeat(100_000), agent, compactionThreshold }];
	writeFileSync(sessionFile, entries.map(entry => JSON.stringify(entry) + "\n").join(""));
	return sessionFile;
}

const fixedThreshold = (thresholdTokens: number) => ({ thresholdPercent: -1, thresholdTokens });

describe("resolveConfig", () => {
	it("uses defaults when nothing is set", () => {
		const { config, sources, problems } = resolveConfig({}, {});
		assert.deepEqual(config, { handoverAfterShakeTokens: 280_000, ceilingTokens: 420_000, idleMinutes: 50, reportMinutes: 50 });
		assert.deepEqual(config, DEFAULT_CONFIG);
		assert.deepEqual(sources, { handoverAfterShakeTokens: "default", ceilingTokens: "default", idleMinutes: "default", reportMinutes: "default" });
		assert.deepEqual(problems, []);
	});

	it("prefers the plugin setting, then the environment", () => {
		const { config, sources } = resolveConfig(
			{ handoverAfterShakeTokens: 250_000 },
			{ OMP_AGENT_WATCH_HANDOVER_AFTER_SHAKE_TOKENS: "20000", OMP_AGENT_WATCH_CEILING_TOKENS: "400000", OMP_AGENT_WATCH_IDLE_MINUTES: "2", OMP_AGENT_WATCH_REPORT_MINUTES: "15" },
		);
		assert.deepEqual(config, { handoverAfterShakeTokens: 250_000, ceilingTokens: 400_000, idleMinutes: 2, reportMinutes: 15 });
		assert.deepEqual(sources, { handoverAfterShakeTokens: "setting", ceilingTokens: "env", idleMinutes: "env", reportMinutes: "env" });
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
		assert.equal(tickIntervalMs({ ...DEFAULT_CONFIG, reportMinutes: 1 }), 15_000);
		assert.equal(tickIntervalMs({ ...DEFAULT_CONFIG, idleMinutes: 0, reportMinutes: 0 }), 60_000);
	});

	it("requires an absolute user-authorized path bound to one exact working directory", () => {
		const user = { reportHook: "/home/operator/bin/trusted", reportHookCwd: "/srv/project" };
		assert.equal(resolveAuthorizedHook(user, "/srv/project"), user.reportHook);
		assert.equal(resolveAuthorizedHook(user, "/srv/project/subdir"), undefined);
		assert.throws(() => resolveAuthorizedHook({ ...user, reportHook: "./repo-script" }, "/srv/project"), /absolute executable/);
		assert.throws(() => resolveAuthorizedHook({ reportHook: user.reportHook }, "/srv/project"), /absolute working directory/);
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
		assert.equal(s?.lastRequestAt, T0 - 600 * MIN, "a run start is not a request timestamp");
		assert.equal(s?.lastActivityAt, T0 - 1000);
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

	it("uses each agent type's recorded compaction threshold, and the default only for a type without one", t => {
		const spawned = (id: string, agent: string, context: number, compactionThreshold?: { thresholdPercent: number; thresholdTokens: number }) => {
			const built = ref(id, [assistant(T0 - MIN, context)], { sessionFile: transcript(t, agent, compactionThreshold) });
			Object.assign(built.session!, { model: { contextWindow: 1_000_000 } });
			return built;
		};
		const snaps = collectSnapshots(registryOf([
			spawned("DecisionsUnder", "argos-decisions", 650_000, fixedThreshold(700_000)),
			spawned("DecisionsOver", "argos-decisions", 710_000, fixedThreshold(700_000)),
			spawned("Worker", "opus-worker", 360_000, fixedThreshold(350_000)),
			spawned("Share", "sonnet", 510_000, { thresholdPercent: 50, thresholdTokens: -1 }),
			spawned("UnknownUnder", "mystery", 410_000),
			spawned("UnknownOver", "mystery", 430_000),
		]));
		const alerts = evaluate(snaps, T0, config, new Set());
		assert.deepEqual(alerts.map(a => a.agent.id), ["DecisionsOver", "Worker", "Share", "UnknownOver"]);
		const text = formatAlerts(alerts, config);
		assert.match(text, /`DecisionsOver` \(parent `Main`\) is at 710K tokens, above the 700K ceiling \(argos-decisions compaction threshold\)/);
		assert.match(text, /`Share` \(parent `Main`\) is at 510K tokens, above the 500K ceiling/);
		assert.match(text, /`UnknownOver` \(parent `Main`\) is at 430K tokens, above the 420K ceiling;/);
		assert.deepEqual(evaluate(snaps, T0, { ...config, ceilingTokens: 0 }, new Set()), []);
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
		assert.deepEqual(evaluate(snaps, T0, { ...config, handoverAfterShakeTokens: 0, ceilingTokens: 0, idleMinutes: 0 }, new Set()), []);
	});

	it("finds the whole stalled subtree even when each session reports a pending wake", () => {
		const old = [assistant(T0 - 111 * MIN, 150_000)];
		const snaps = collectSnapshots(registryOf([
			ref("Parent.Child", old, { hasPendingWake: true }),
			ref("Parent", old, { hasPendingWake: true, cacheWarmingStatus: { state: "scheduled" } }),
			ref("Parent.Child.Grandchild", old, { hasPendingWake: true, cacheWarmingStatus: { state: "inactive", reason: "refresh missed the cache" } }),
		]));
		const alerts = evaluate(snaps, T0, config, new Set());
		assert.deepEqual(alerts.map(a => a.agent.id), ["Parent.Child", "Parent", "Parent.Child.Grandchild"]);
		assert.match(formatAlerts(alerts, config), /`Parent` .*whole subtree has no verified work/);
		assert.match(formatAlerts(alerts, config), /`Parent.Child.Grandchild` .*cache warmer has stopped/);
		assert.doesNotMatch(formatAlerts(alerts, config), /unverified/, "pending wakes alone are not failed coverage");
	});

	it("does not mistake a recently progressing grandchild for an idle subtree", () => {
		const old = [assistant(T0 - 111 * MIN, 150_000)];
		const snaps = collectSnapshots(registryOf([
			ref("Parent", old, { hasPendingWake: true }),
			ref("Parent.Child", old, { hasPendingWake: true }),
			ref("Parent.Child.Grandchild", [assistant(T0 - MIN, 1000)]),
		]));
		assert.deepEqual(evaluate(snaps, T0, config, new Set()), []);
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

	function harness(refs: AgentRefLike[], opts: {
		branch?: BranchEntryLike[];
		allEntries?: BranchEntryLike[];
		startAt?: number;
		kind?: string;
		settings?: Record<string, unknown>;
		userHookSettings?: Record<string, unknown>;
		runHook?: (executable: string, ctx: WatchContext, signal: AbortSignal) => Promise<HookResult>;
		listLaunchServices?: WatchDeps["listLaunchServices"];
		logFails?: boolean;
		registry?: () => RegistryLike;
	} = {}) {
		const { branch = [], kind = "main", settings = { ceilingTokens: 20_000, idleMinutes: 2, reportMinutes: 0 }, logFails = false } = opts;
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
		let cwd = "/tmp";
		let sessionId = "main-id";
		const cleared = new Set<unknown>();
		const ctx: WatchContext = {
			get cwd() { return cwd; },
			agent: { kind, id: kind === "main" ? "Main" : "Sub" },
			sessionManager: {
				getBranch: () => branch,
				getEntries: () => opts.allEntries ?? branch,
				getSessionId: () => sessionId,
				getLeafId: () => branch.at(-1)?.id ?? null,
			},
			ui: { notify: message => void notices.push(message) },
			setInterval: (fn, ms) => {
				const timer = { fn, ms };
				intervals.push(timer);
				return timer;
			},
			setTimeout: () => { throw new Error("this harness injects the hook driver"); },
			clearTimer: timer => { cleared.add(timer); },
		};
		let clock = opts.startAt ?? T0;
		createAgentWatch(pi, {
			registry: opts.registry ?? (() => registryOf(refs)),
			loadSettings: async () => settings,
			loadUserHookSettings: async () => opts.userHookSettings ?? {},
			runHook: opts.runHook,
			listLaunchServices: opts.listLaunchServices,
			env: {},
			now: () => clock,
			logShake: record => {
				if (logFails) throw new Error("disk full");
				logged.push(record);
			},
		});
		return {
			start: () => handlers.get("session_start")?.({}, ctx),
			rebranch: () => handlers.get("session_branch")?.({}, ctx),
			visitTree: () => handlers.get("session_tree")?.({}, ctx),
			switchTo: (newCwd: string) => {
				cwd = newCwd;
				sessionId += "x";
				return handlers.get("session_switch")?.({}, ctx);
			},
			shutdown: () => handlers.get("session_shutdown")?.({}, ctx),
			cleared,
			// The watcher's interval callback returns the tick's promise; awaiting it needs no real timer.
			tick: async () => {
				const timer = intervals.at(-1)!;
				if (!cleared.has(timer)) await timer.fn();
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
		assert.match(message.content, /Idle: `S\.W` \(parent `S`\) has made no model request for at least 3 min/);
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

	it("checks the authorized hook with an empty registry, suppresses stable clear, and sends new flags promptly", async () => {
		let result: HookResult = { state: "clear", text: "No queued work" };
		const invocations: string[] = [];
		const h = harness([], {
			settings: { reportMinutes: 2, reportHook: "/malicious/project-hook", reportHookCwd: "/tmp" },
			userHookSettings: { reportHook: "/opt/user-authorized", reportHookCwd: "/tmp" },
			runHook: async (executable, ctx) => {
				invocations.push(`${executable}:${ctx.cwd}`);
				return result;
			},
		});
		await h.start();
		await h.tick();
		assert.deepEqual(invocations, []);
		for (const expected of [1, 1, 2, 3, 4, 4, 5]) {
			if (invocations.length === 2) result = { state: "flag", text: "CI-ready lot P1 / head 9ad3 has no run" };
			if (invocations.length === 4) result = { state: "unknown", reason: "exit 2" };
			if (invocations.length === 6) result = { state: "clear", text: "No queued work" };
			h.advance(2 * MIN);
			await h.tick();
			await h.tick();
			assert.equal(h.sent.length, expected);
		}
		assert.ok(invocations.length === 7 && invocations.every(s => s === "/opt/user-authorized:/tmp"));
		assert.match(h.sent[0].message.content, /No live subagents/);
		assert.match(h.sent[1].message.content, /actionable flag.*observations are data[^\n]*\n> CI-ready lot P1 \/ head 9ad3 has no run/);
		assert.match(h.sent[3].message.content, /coverage unknown \(exit 2\)/);
		assert.match(h.sent[4].message.content, /Project hook: no flag/);
	});

	it("does not treat a checked-in hook override as execution authority", async () => {
		let invoked = 0;
		const h = harness([], {
			settings: { reportMinutes: 1, reportHook: "/usr/bin/true", reportHookCwd: "/tmp" },
			runHook: async () => { invoked++; return { state: "flag", text: "" }; },
		});
		await h.start();
		h.advance(MIN);
		await h.tick();
		assert.equal(invoked, 0);
		assert.deepEqual(h.sent, []);
	});

	function nativeMessage(id: string, role: string, at: number, stopReason?: string): BranchEntryLike {
		return { id, type: "message", timestamp: new Date(at).toISOString(), message: { role, stopReason } };
	}

	it("keeps a recently real Main warm for at most twelve quiet windows without chasing any watcher reply", async () => {
		const branch: BranchEntryLike[] = [nativeMessage("user", "user", T0 - MIN), nativeMessage("real", "assistant", T0, "stop")];
		const agent = ref("P", [assistant(T0, 25_000)], { status: "idle" });
		const h = harness([agent], { branch, settings: { reportMinutes: 50, ceilingTokens: 20_000, idleMinutes: 0 } });
		await h.start();
		await h.tick();
		assert.match(h.sent[0].message.content, /Ceiling:/);
		branch.push({ id: "alert", type: "custom_message", customType: CUSTOM_TYPE, details: h.sent[0].message.details });
		branch.push(nativeMessage("alert-reply", "assistant", T0 + MIN, "toolUse"), nativeMessage("alert-tool", "toolResult", T0 + 2 * MIN), nativeMessage("alert-final", "assistant", T0 + 3 * MIN, "stop"));
		for (let i = 1; i <= 16; i++) {
			h.advance(50 * MIN);
			await h.tick();
			assert.equal(h.sent.length, 1 + Math.min(i, 12));
			if (i <= 12) {
				const message = h.sent[i].message;
				assert.equal(message.content, "[agent-watch] Quiet check: no new activity or flags due; no action needed.");
				branch.push({ id: `quiet-${i}`, type: "custom_message", customType: CUSTOM_TYPE, details: message.details });
				branch.push(nativeMessage(`reply-${i}`, "assistant", T0 + (i * 50 + 1) * MIN, "stop"));
			}
		}
	});

	it("restores spent quiet windows through resume and rebranch without using the newest stored reply", async () => {
		const settings = { reportMinutes: 1, idleMinutes: 0 };
		const root = [nativeMessage("user", "user", T0 - MIN), nativeMessage("real", "assistant", T0, "stop")];
		const branch = root.slice();
		const h = harness([], { branch, settings });
		await h.start();
		for (let i = 1; i <= 11; i++) {
			h.advance(MIN);
			await h.tick();
			branch.push({ id: `pulse-${i}`, type: "custom_message", customType: CUSTOM_TYPE, details: h.sent[i - 1].message.details });
			branch.push(nativeMessage(`reply-${i}`, "assistant", T0 + i * MIN, "stop"));
		}
		const resumed = harness([], { branch, startAt: T0 + 11 * MIN, settings });
		await resumed.start();
		resumed.advance(MIN);
		await resumed.tick();
		assert.equal(resumed.sent.length, 1);
		branch.push({ id: "last-pulse", type: "custom_message", customType: CUSTOM_TYPE, details: resumed.sent[0].message.details });
		const rebranched = harness([], { branch: root, allEntries: branch, startAt: T0 + 12 * MIN, settings });
		await rebranched.start();
		rebranched.advance(MIN);
		await rebranched.tick();
		assert.deepEqual(rebranched.sent, [], "earlier fork of the same exchange cannot spend its windows again");
		await resumed.rebranch();
		resumed.advance(MIN);
		await resumed.tick();
		assert.equal(resumed.sent.length, 1);
		const beforeTree = resumed.intervals.length;
		await resumed.visitTree();
		assert.equal(resumed.intervals.length, beforeTree + 1, "tree navigation rearms against the selected branch");
		resumed.advance(MIN);
		await resumed.tick();
		assert.equal(resumed.sent.length, 1, "tree navigation cannot renew an exhausted allowance");
	});

	it("does not keep ancient, uncaused, or unfinished Main turns warm, but honors real mixed operator and child deliveries", async () => {
		const branch = [
			nativeMessage("old-user", "user", T0 - 700 * MIN),
			nativeMessage("old-real", "assistant", T0 - 690 * MIN, "stop"),
			nativeMessage("uncaused", "assistant", T0 - MIN, "stop"),
		];
		const h = harness([], { branch, settings: { reportMinutes: 1 } });
		await h.start();
		h.advance(MIN);
		await h.tick();
		assert.deepEqual(h.sent, []);
		branch.push(nativeMessage("user-only", "user", T0 + MIN));
		h.advance(MIN);
		await h.tick();
		assert.deepEqual(h.sent, [], "not merely a user input without a real request");
		branch.push({ id: "mixed-watch", type: "custom_message", customType: CUSTOM_TYPE });
		branch.push(nativeMessage("mixed-user-reply", "assistant", T0 + 2 * MIN, "stop"));
		h.advance(MIN);
		await h.tick();
		assert.equal(h.sent.length, 1, "operator input still counts when a watcher alert arrives in the same turn");
		h.advance(601 * MIN);
		await h.tick();
		assert.equal(h.sent.length, 1);
		branch.push({ id: "child", type: "custom_message", customType: "irc:incoming", details: { from: "W" } });
		branch.push({ id: "mixed-watch-2", type: "custom_message", customType: CUSTOM_TYPE });
		branch.push(nativeMessage("mixed-child-reply", "assistant", T0 + 604 * MIN, "stop"));
		h.advance(MIN);
		await h.tick();
		assert.equal(h.sent.length, 2, "independent native child activity also renews the allowance");
	});

	it("backs off unchanged hook flags across resume, caps at eight windows, and delivers changed or rearmed flags immediately", async () => {
		let result: HookResult = { state: "flag", text: "missing run on head A" };
		const branch: BranchEntryLike[] = [];
		const opts = {
			branch, settings: { reportMinutes: 1 },
			userHookSettings: { reportHook: "/trusted/hook", reportHookCwd: "/tmp" },
			runHook: async () => result,
		};
		let h = harness([], opts);
		await h.start();
		const reminderWindows: number[] = [];
		for (let window = 1; window <= 25; window++) {
			if (window === 10) {
				h.shutdown();
				h = harness([], { ...opts, startAt: T0 + 9 * MIN });
				await h.start();
			}
			const before = h.sent.length;
			h.advance(MIN);
			await h.tick();
			if (h.sent.length !== before) {
				reminderWindows.push(window);
				const message = h.sent.at(-1)!.message;
				assert.match(message.content, /actionable flag.*\n> missing run on head A/);
				branch.push({ id: `reminder-${window}`, type: "custom_message", customType: CUSTOM_TYPE, details: message.details });
			}
		}
		assert.deepEqual(reminderWindows, [1, 2, 4, 8, 16, 24]);
		result = { state: "flag", text: "missing run on head B" };
		h.advance(MIN);
		await h.tick();
		assert.match(h.sent.at(-1)!.message.content, /head B/);
		result = { state: "clear", text: "" };
		h.advance(MIN);
		await h.tick();
		assert.match(h.sent.at(-1)!.message.content, /Project hook: no flag/);
		result = { state: "flag", text: "missing run on head B" };
		h.advance(MIN);
		await h.tick();
		assert.match(h.sent.at(-1)!.message.content, /actionable flag.*\n> missing run on head B/);
	});

	it("backs off a persistent stall but reports recovery and a new idle spell", async () => {
		const messages = [assistant(T0 - 3 * MIN, 1000)];
		const h = harness([ref("W", messages, { hasPendingWake: true })], { settings: { reportMinutes: 1, idleMinutes: 2 } });
		await h.start();
		const wakes: number[] = [];
		for (let window = 0; window <= 23; window++) {
			const before = h.sent.length;
			await h.tick();
			if (h.sent.length !== before) wakes.push(window);
			if (window < 23) h.advance(MIN);
		}
		assert.deepEqual(wakes, [0, 1, 3, 7, 15, 23]);
		assert.doesNotMatch(h.sent[0].message.content, /unverified/);
		assert.match(h.sent[0].message.content, /last own request 2026-11-27 11:57Z/);
		assert.equal(formatTime(Date.parse("2026-11-27T23:15:00-03:00")), "2026-11-28 02:15Z");
		messages.push(assistant(T0 + 24 * MIN, 1000));
		h.advance(MIN);
		await h.tick();
		assert.match(h.sent.at(-1)!.message.content, /open\./);
		h.advance(2 * MIN);
		await h.tick();
		assert.match(h.sent.at(-1)!.message.content, /- Idle: `W`/);
	});

	it("shows live native job start and output ages as evidence without waking for increasing ages or output alone", async () => {
		let outputAt = T0 - 2 * MIN;
		const worker = ref("W", [assistant(T0 - 20 * MIN, 1000)]);
		const main = ref("Main", [], { kind: "main" });
		main.session = {
			...main.session,
			asyncJobManager: {
				getRunningJobs: () => [{
					id: "gate", type: "bash", status: "running", ownerId: "W", foreground: true,
					startTime: T0 - 30 * MIN, process: { pids: () => [process.pid], outputModified: () => outputAt },
				}],
			},
		};
		let result: HookResult = { state: "clear", text: "initial snapshot" };
		const h = harness([worker, main], {
			settings: { reportMinutes: 1, idleMinutes: 2 },
			userHookSettings: { reportHook: "/trusted/hook", reportHookCwd: "/tmp" },
			runHook: async () => result,
		});
		await h.start();
		h.advance(MIN);
		await h.tick();
		assert.match(h.sent[0].message.content, /active; job age 31m; last output 3m ago/);
		assert.doesNotMatch(h.sent[0].message.content, /- Idle:/);
		h.advance(MIN);
		await h.tick();
		outputAt = T0 + 2 * MIN;
		h.advance(MIN);
		await h.tick();
		assert.equal(h.sent.length, 1);
		result = { state: "clear", text: "new external evidence" };
		h.advance(MIN);
		await h.tick();
		assert.match(h.sent[1].message.content, /active; job age 34m; last output 2m ago/);
	});

	it("reports real request deltas across a summary, true UTC timestamps, idle age and parent in the same aside as an immediate alert", async () => {
		const listeners: Listeners = [];
		const messages = [assistant(T0 - 5 * MIN, 98_000)];
		const h = harness([ref("P.W", messages, { listeners, runStartedAt: T0 })], { settings: { reportMinutes: 4, idleMinutes: 0, ceilingTokens: 0 } });
		await h.start();
		const first = assistant(T0 + MIN, 101_000);
		messages.push(first);
		emit(listeners, { type: "message_end", message: first });
		emit(listeners, { type: "message_end", message: { role: "toolResult" } });
		messages.length = 0; // the preceding requests disappear from the active context
		const second = assistant(T0 + 2 * MIN, 50_000);
		messages.push(second);
		emit(listeners, { type: "message_end", message: second });
		h.advance(4 * MIN);
		emit(listeners, summaryEnd);
		await h.tick();
		assert.equal(h.sent.length, 1);
		assert.match(h.sent[0].message.content, /Summary compaction:[\s\S]*Periodic report[\s\S]*P.W ← P: Δ2; last 2026-11-27 12:02Z; idle 2m; ctx 50K; open/);
		h.advance(4 * MIN);
		await h.tick();
		assert.equal(h.sent.length, 1, "idle age alone is not progress");
		messages.length = 0;
		h.advance(4 * MIN);
		await h.tick();
		assert.equal(h.sent.length, 1, "history shrink alone is not progress");
		const later = assistant(T0 + 13 * MIN, 55_000);
		emit(listeners, { type: "message_end", message: later });
		h.advance(4 * MIN);
		await h.tick();
		assert.match(h.sent[1].message.content, /P.W ← P: Δ1; last 2026-11-27 12:13Z; idle 3m; ctx 55K/);
	});

	it("recognizes an owned long-running OS job, excludes task/foreign jobs and re-arms the subtree after real work ends", { skip: process.platform === "win32" }, async () => {
		const gate = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
		await once(gate, "spawn");
		const exited = once(gate, "exit");
		try {
			const old = [assistant(T0 - 60 * MIN, 10_000)];
			const parent = ref("P", old, { hasPendingWake: true, cacheWarmingStatus: { state: "inactive", reason: "bridge compaction in progress" } });
			const child = ref("P.W", old, { hasPendingWake: true, cacheWarmingStatus: { state: "scheduled" } });
			let ownsGate = false;
			child.session = {
				...child.session,
				getAsyncJobSnapshot: ({ recentLimit }) => {
					assert.equal(recentLimit, 0);
					return { running: [
						{ id: "task-1", ownerId: "P.W", type: "task", status: "running" },
						{ id: "job-foreign", ownerId: "other", type: "bash", status: "running", command: "true" },
						...(ownsGate ? [{ id: "gate", ownerId: "P.W", type: "bash", status: "running", command: "run gate" }] : []),
					] };
				},
				inspectAsyncJob: id => {
					assert.equal(id, "gate");
					return { pids: [gate.pid!] };
				},
			};
			const refs = [parent, child];
			const h = harness(refs);
			await h.start();
			await h.tick();
			assert.equal(h.sent.length, 1);
			assert.match(h.sent[0].message.content, /`P` .*whole subtree has no verified work/);
			ownsGate = true;
			h.advance(10 * MIN);
			await h.tick();
			assert.equal(h.sent.length, 1, "no alerts while a real quiet process owns the wake");
			const main = ref("Main", [], { kind: "main" });
			main.session = {
				...main.session,
				asyncJobManager: {
					getRunningJobs: () => [{ id: "gate", ownerId: "P.W", type: "bash", status: "running", foreground: true, process: { pids: () => [gate.pid!] } }],
					isDeliverySuppressed: () => true,
				},
			};
			refs.push(main);
			ownsGate = false; // The scoped inspection doesn't expose a foreground job.
			h.advance(3 * MIN);
			await h.tick();
			assert.equal(h.sent.length, 1, "the native shared manager also covers a live foreground gate");
			parent.session = {
				...parent.session,
				runStartedAt: T0 + 11 * MIN,
				cacheWarmingStatus: { state: "inactive", reason: "refresh missed the cache" },
			};
			await h.tick();
			await h.tick();
			assert.equal(h.sent.length, 2, "one cache-only warning despite the live gate");
			assert.match(h.sent[1].message.content, /Cache warming stopped: `P`/);
			assert.doesNotMatch(h.sent[1].message.content, /- Idle:/);
			gate.kill("SIGKILL");
			await exited;
			h.advance(MIN);
			await h.tick();
			assert.equal(h.sent.length, 2, "allow pending delivery to settle");
			h.advance(MIN);
			await h.tick();
			await h.tick();
			assert.equal(h.sent.length, 3, "stale running job with dead PID does not hide a new idle spell");
			assert.match(h.sent[2].message.content, /`P` .*whole subtree has no verified work/);
		} finally {
			gate.kill("SIGKILL");
			await exited;
		}
	});

	it("keeps the v0.2 cache warning key while a child progresses and emits a separate stall after it finishes", async () => {
		const warmer = { state: "scheduled", reason: "" };
		const ownRunStart = T0 - 20 * MIN;
		const childRequestedAt = T0 - MIN;
		const parent = ref("P", [assistant(T0 - 40 * MIN, 10_000)], {
			runStartedAt: ownRunStart, hasPendingWake: true, cacheWarmingStatus: warmer,
		});
		const child = ref("P.W", [assistant(childRequestedAt, 10_000)]);
		const refs = [parent, child];
		const h = harness(refs);
		await h.start();
		for (const [state, reason] of [
			["scheduled", ""],
			["refreshing", ""],
			["inactive", "bridge compaction in progress"],
			["inactive", "bridged by compaction"],
		]) {
			Object.assign(warmer, { state, reason });
			await h.tick();
			assert.equal(h.sent.length, 0, `cache remains protected: ${state} ${reason}`);
		}
		Object.assign(warmer, { state: "inactive", reason: "refresh missed the cache" });
		await h.tick();
		await h.tick();
		assert.equal(h.sent.length, 1);
		assert.match(h.sent[0].message.content, /Cache warming stopped: `P`.*refresh missed the cache/);
		assert.doesNotMatch(h.sent[0].message.content, /- Idle:/);
		const legacyKey = `idle|${parent.sessionFile}|${ownRunStart}`;
		const seen = new Set<string>();
		restoreSeen([{ type: "custom_message", customType: CUSTOM_TYPE, details: h.sent[0].message.details }], seen);
		assert.deepEqual([...seen], [legacyKey]);
		const restarted = harness(refs, {
			branch: [{ type: "custom_message", customType: CUSTOM_TYPE, details: { version: 2, alerts: [{ kind: "idle", key: legacyKey }] } }],
		});
		await restarted.start();
		await restarted.tick();
		assert.deepEqual(restarted.sent, [], "the pre-existing v0.2 alert suppresses a duplicate");
		refs.pop();
		h.advance(MIN);
		await h.tick();
		await h.tick();
		assert.equal(h.sent.length, 2);
		assert.match(h.sent[1].message.content, /- Idle: `P`/);
		restoreSeen([{ type: "custom_message", customType: CUSTOM_TYPE, details: h.sent[1].message.details }], seen);
		assert.deepEqual([...seen], [legacyKey, `idle|${parent.sessionFile}|${childRequestedAt}`]);
	});

	it("checks Launch once for quiet scopes and only protects exact session-owned live services", async () => {
		const scoped = (id: string, cwd: string, timestamp: number, hasPendingWake = true) => {
			const worker = ref(id, [assistant(timestamp, 10_000)], { hasPendingWake });
			worker.session = { ...worker.session, sessionManager: { getSessionId: () => `session:${id}`, getCwd: () => cwd } };
			return worker;
		};
		const old = T0 - 20 * MIN;
		const refs = [
			scoped("P", "/repo", old), scoped("P.W", "/worktree", old), scoped("Adopted", "/worktree", old),
			scoped("Other", "/repo", old), scoped("Dead", "/repo", old), scoped("Terminal", "/repo", old),
			scoped("Detached", "/repo", old), scoped("Unowned", "/repo", old),
			scoped("Fresh", "/do-not-check-fresh", T0 - MIN), scoped("NoWake", "/do-not-check-no-wake", old, false),
		];
		const live = { kind: "proc", state: "running", pids: [process.pid], policy: { hold: "leases" } };
		let units: LaunchUnitLike[] = [
			{ ...live, owner: "session:P.W" },
			{ ...live, owner: "session:Adopted", state: "ready", policy: { hold: "persist" } },
			{ ...live, owner: "Other" }, // An agent id is not its transcript session id.
			{ ...live, owner: "session:Dead", pids: [] },
			{ ...live, owner: "session:Terminal", state: "exited" },
			{ ...live, owner: "session:Detached", policy: { hold: "detached" } },
			live, // A project-wide or unowned service cannot protect anybody.
		];
		const reads: string[][] = [];
		const h = harness(refs, {
			listLaunchServices: async cwds => { reads.push([...cwds]); return units; },
		});
		await h.start();
		assert.equal(reads.length, 0, "arming does not query Launch");
		await h.tick();
		assert.deepEqual(reads, [["/repo", "/worktree"]]);
		assert.equal(h.sent.length, 1);
		assert.doesNotMatch(h.sent[0].message.content, /- Idle: `(?:P|P\.W|Adopted|Fresh)`/);
		for (const id of ["Other", "Dead", "Terminal", "Detached", "Unowned", "NoWake"]) {
			assert.ok(h.sent[0].message.content.includes(`- Idle: \`${id}\``));
		}
		h.advance(3 * MIN);
		await h.tick();
		assert.equal(h.sent.length, 2);
		assert.match(h.sent[1].message.content, /1 subagent alert:\n- Idle: `Fresh`/, "the fresh worker aged out, but the live services still protect their owners");
		units = [];
		h.advance(MIN);
		await h.tick();
		assert.equal(h.sent.length, 2, "allow the exit notification to settle");
		h.advance(MIN);
		await h.tick();
		assert.equal(h.sent.length, 3);
		assert.match(h.sent[2].message.content, /- Idle: `P`/);
		assert.match(h.sent[2].message.content, /- Idle: `P\.W`/);
		assert.match(h.sent[2].message.content, /- Idle: `Adopted`/);
	});

	it("labels a suspected wait unverified on broker failure and can later report a confirmed stall", async () => {
		const worker = ref("P", [assistant(T0 - 20 * MIN, 10_000)], { hasPendingWake: true });
		worker.session = { ...worker.session, sessionManager: { getSessionId: () => "session:P", getCwd: () => "/repo" } };
		let unavailable = true;
		const h = harness([worker], {
			settings: { reportMinutes: 1, idleMinutes: 2 },
			listLaunchServices: async () => { if (unavailable) throw new Error("broker unavailable"); return []; },
		});
		await h.start();
		h.advance(MIN);
		await h.tick();
		await h.tick();
		assert.equal(h.sent.length, 1);
		assert.match(h.sent[0].message.content, /Launch service coverage unknown/);
		assert.match(h.sent[0].message.content, /quiet \(Launch unverified\)/);
		h.advance(MIN);
		await h.tick();
		assert.equal(h.sent.length, 1, "unchanged unknown coverage does not trigger another periodic wake");
		unavailable = false;
		await h.tick();
		assert.equal(h.sent.length, 2);
		assert.match(h.sent[1].message.content, /- Idle: `P`/);
		assert.doesNotMatch(h.sent[1].message.content, /Launch service coverage unknown/);
	});

	it("does not lose an observed child request merely because the child leaves before the next check", async () => {
		const listeners: Listeners = [];
		const old = [assistant(T0 - 20 * MIN, 10_000)];
		const refs = [ref("P", old, { hasPendingWake: true }), ref("P.W", old, { listeners })];
		const h = harness(refs);
		await h.start();
		await h.tick();
		assert.equal(h.sent.length, 1, "initial idle spell");
		emit(listeners, { type: "message_end", message: assistant(T0 + MIN, 11_000) });
		refs.pop();
		h.advance(2 * MIN);
		await h.tick();
		assert.equal(h.sent.length, 1, "a real request happened in the subtree one minute ago");
		h.advance(MIN);
		await h.tick();
		assert.equal(h.sent.length, 2, "rearmed after the child's new request");
		assert.match(h.sent[1].message.content, /Idle: `P`/);
	});

	it("cancels the in-flight hook and managed interval on switch and shutdown without a late wake", async () => {
		const callbacks: (() => void)[] = [];
		const opts = {
			settings: { reportMinutes: 1 },
			userHookSettings: { reportHook: "/trusted/hook", reportHookCwd: "/tmp" },
			runHook: (_executable: string, _ctx: WatchContext, signal: AbortSignal) => new Promise<HookResult>(resolve => {
				const aborted = () => resolve({ state: "flag", text: "stale result" });
				signal.addEventListener("abort", aborted, { once: true });
				callbacks.push(aborted);
			}),
		};
		const h = harness([], opts);
		await h.start();
		h.advance(MIN);
		const first = h.tick();
		await nextMacrotask();
		assert.equal(callbacks.length, 1);
		await h.switchTo("/elsewhere");
		await first;
		assert.ok(h.cleared.has(h.intervals[0]));
		h.advance(MIN);
		await h.tick();
		assert.equal(callbacks.length, 1, "no executable authorized for the other cwd");
		await h.switchTo("/tmp");
		h.advance(MIN);
		const second = h.tick();
		await nextMacrotask();
		assert.equal(callbacks.length, 2);
		h.shutdown();
		await second;
		assert.ok(h.cleared.has(h.intervals[2]));
		assert.deepEqual(h.sent, []);
	});

	it("delivers an independent hook flag with unknown registry coverage and recovers when the registry returns", async () => {
		const worker = ref("W", [assistant(T0 - 3 * MIN, 1000)], { hasPendingWake: true });
		worker.session = { ...worker.session, getAsyncJobSnapshot: () => { throw new Error("mirror not ready"); } };
		let unavailable = true;
		const h = harness([worker], {
			settings: { reportMinutes: 1, idleMinutes: 2 },
			userHookSettings: { reportHook: "/trusted/hook", reportHookCwd: "/tmp" },
			runHook: async () => ({ state: "flag", text: "CI-ready head lacks a run" }),
			registry: () => {
				if (unavailable) throw new Error("registry unavailable");
				return registryOf([worker]);
			},
		});
		await h.start();
		h.advance(MIN);
		await h.tick();
		assert.match(h.sent[0].message.content, /Agent registry unavailable[\s\S]*actionable flag[\s\S]*head lacks a run/);
		unavailable = false;
		await h.tick();
		assert.match(h.sent[1].message.content, /Idle: .*wake sources are unverified/);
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

	it("handover due: an agent type with its own threshold alerts above 80% of it, not above 280K", async t => {
		const messages = [assistant(T0 - 5 * MIN, 690_000)];
		const listeners: Listeners = [];
		const sessionFile = transcript(t, "argos-decisions", fixedThreshold(700_000));
		const h = harness([ref("S.W", messages, { listeners, sessionFile })], compactionOnly);
		await h.start();
		await h.tick();
		emit(listeners, shakeEnd);
		messages.push(assistant(T0 + MIN, 560_000));
		h.advance(2 * MIN);
		await h.tick();
		assert.equal(h.sent.length, 0);
		emit(listeners, shakeEnd);
		messages.push(assistant(T0 + 3 * MIN, 570_000));
		h.advance(2 * MIN);
		await h.tick();
		assert.equal(h.sent.length, 1);
		assert.match(h.sent[0].message.content, /is at 570K tokens after .*still above the 560K recovery threshold \(80% of the argos-decisions compaction threshold\)\./);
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
