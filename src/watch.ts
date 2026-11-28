/**
 * omp-agent-watch core: tells the main agent when a subagent needs attention.
 *
 * - Handover due: a subagent is still above `handoverAfterShakeTokens` right after an automatic shake.
 * - Summary happened: a subagent was compacted by a summary method (its standing rules may be lost).
 * - Ceiling: a subagent's context is above `ceilingTokens`, by any route (backstop).
 * - Idle: a live subagent made no model request for too long and nothing (a live child, an owned
 *   job, or the prompt-cache warmer) is keeping it alive.
 *
 * It also appends one record per automatic shake (tokens before and after) to a JSONL log.
 *
 * This module has no runtime import from the host so it can be unit-tested with
 * plain fakes; `index.ts` wires it to Oh My Pi's agent registry, plugin settings and data directory.
 */

export const PLUGIN_NAME = "omp-agent-watch";
/** `customType` of the notifications sent to the main agent; also the dedupe record. */
export const CUSTOM_TYPE = "omp-agent-watch";

export interface WatchConfig {
	/** Alert when a subagent's context is still above this many tokens after an automatic shake; 0 disables. */
	handoverAfterShakeTokens: number;
	/** Alert once per agent when its context is above this many tokens, by any route; 0 disables. */
	ceilingTokens: number;
	/** Notify once per idle spell after this many minutes without a model request; 0 disables. */
	idleMinutes: number;
}

export const DEFAULT_CONFIG: WatchConfig = { handoverAfterShakeTokens: 280_000, ceilingTokens: 420_000, idleMinutes: 50 };

/** Environment fallbacks, used when the plugin setting is unset (same names as the manifest's `env`). */
export const SETTING_ENV: Record<keyof WatchConfig, string> = {
	handoverAfterShakeTokens: "OMP_AGENT_WATCH_HANDOVER_AFTER_SHAKE_TOKENS",
	ceilingTokens: "OMP_AGENT_WATCH_CEILING_TOKENS",
	idleMinutes: "OMP_AGENT_WATCH_IDLE_MINUTES",
};

// ---------------------------------------------------------------------------
// Structural views of the host objects (only the fields this plugin reads)
// ---------------------------------------------------------------------------

export interface UsageLike {
	input?: number;
	cacheRead?: number;
	cacheWrite?: number;
}

export interface MessageLike {
	role?: string;
	timestamp?: number;
	provider?: string;
	model?: string;
	usage?: UsageLike;
}

export interface SessionLike {
	readonly agent?: { readonly state?: { readonly messages?: readonly MessageLike[]; readonly streamMessage?: unknown } };
	readonly messages?: readonly MessageLike[];
	readonly runStartedAt?: number;
	readonly model?: { provider?: string; id?: string };
	/** The run has a live child, owned job, queued delivery or running tool: it will resume without outside help. */
	readonly hasPendingWake?: boolean;
	/** In-process sessions only (worker-thread mirrors do not expose it). */
	readonly cacheWarmingStatus?: { readonly state?: string; readonly reason?: string };
	/** Session events (in-process sessions and worker-thread mirrors alike); returns the unsubscribe function. */
	subscribe?(listener: (event: unknown) => void): (() => void) | void;
}

export interface AgentRefLike {
	id: string;
	kind: string;
	parentId?: string;
	status: string;
	session: SessionLike | null;
	sessionFile: string | null;
	createdAt: number;
}

export interface RegistryLike {
	list(): AgentRefLike[];
	isRunning(ref: AgentRefLike): boolean;
}

export interface BranchEntryLike {
	type?: string;
	customType?: string;
	details?: unknown;
}

export interface WatchContext {
	readonly cwd: string;
	readonly agent?: { kind: string; id: string };
	readonly sessionManager: { getBranch(): readonly BranchEntryLike[] };
	readonly ui?: { notify(message: string, level?: "info" | "warning" | "error"): void };
	setInterval(callback: () => unknown, ms: number): unknown;
	clearTimer(timer: unknown): void;
}

export interface WatchApi {
	on(event: string, handler: (event: unknown, ctx: WatchContext) => unknown): void;
	sendMessage(
		message: { customType: string; content: string; display: boolean; details?: unknown; attribution?: "agent" | "user" },
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" | "aside" },
	): void;
	registerCommand(
		name: string,
		options: { description?: string; handler: (args: string, ctx: WatchContext) => unknown },
	): void;
}

export interface WatchDeps {
	registry(): RegistryLike;
	/** Raw plugin settings (global lockfile merged with project overrides). */
	loadSettings(cwd: string): Promise<Record<string, unknown>>;
	env: Record<string, string | undefined>;
	now?: () => number;
	/** Appends one record to the shake log. Omitted: shakes are not logged. */
	logShake?(record: ShakeLogRecord): Promise<void> | void;
	/** Where the shake log is, for the status command only. */
	shakeLogPath?: string;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface ResolvedConfig {
	config: WatchConfig;
	/** Where each value came from, for the status command. */
	sources: Record<keyof WatchConfig, "setting" | "env" | "default">;
	problems: string[];
}

function parseNonNegative(value: unknown): number | undefined {
	const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
	return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export function resolveConfig(settings: Record<string, unknown>, env: Record<string, string | undefined>): ResolvedConfig {
	const config = { ...DEFAULT_CONFIG };
	const sources = { handoverAfterShakeTokens: "default", ceilingTokens: "default", idleMinutes: "default" } as ResolvedConfig["sources"];
	const problems: string[] = [];
	for (const key of Object.keys(DEFAULT_CONFIG) as (keyof WatchConfig)[]) {
		const candidates: [unknown, "setting" | "env", string][] = [
			[settings[key], "setting", `plugin setting ${key}`],
			[env[SETTING_ENV[key]], "env", SETTING_ENV[key]],
		];
		for (const [raw, source, label] of candidates) {
			if (raw === undefined || raw === null || raw === "") continue;
			const parsed = parseNonNegative(raw);
			if (parsed === undefined) {
				problems.push(`${label}=${JSON.stringify(raw)} is not a number >= 0; ignored`);
				continue;
			}
			config[key] = parsed;
			sources[key] = source;
			break;
		}
	}
	return { config, sources, problems };
}

/** Check interval: a quarter of the idle threshold, between 5 s and 60 s. */
export function tickIntervalMs(config: WatchConfig): number {
	if (config.idleMinutes <= 0) return 60_000;
	return Math.min(60_000, Math.max(5_000, Math.floor((config.idleMinutes * 60_000) / 4)));
}

// ---------------------------------------------------------------------------
// Usage readings and snapshots
// ---------------------------------------------------------------------------

export interface UsageReading {
	tokens: number;
	/** Timestamp of the assistant message that reported it. */
	at?: number;
}

function messagesOf(session: SessionLike): readonly MessageLike[] {
	return session.agent?.state?.messages ?? session.messages ?? [];
}

/** input + cacheRead + cacheWrite of one assistant message; 0 when it reported no usage. */
function tokensOf(message: MessageLike): number {
	const usage = message.usage;
	return usage ? (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0) : 0;
}

/** The latest request that reported usage. */
export function latestReading(messages: readonly MessageLike[]): UsageReading | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role !== "assistant") continue;
		const tokens = tokensOf(message);
		if (tokens > 0) return { tokens, at: typeof message.timestamp === "number" ? message.timestamp : undefined };
	}
	return undefined;
}

/** The first request that reported usage after `bound` (a message timestamp): the first one that saw the shaken history. */
export function firstReadingAfter(messages: readonly MessageLike[], bound: number): UsageReading | undefined {
	for (const message of messages) {
		if (message?.role !== "assistant" || typeof message.timestamp !== "number" || message.timestamp <= bound) continue;
		const tokens = tokensOf(message);
		if (tokens > 0) return { tokens, at: message.timestamp };
	}
	return undefined;
}

function modelOf(session: SessionLike): string | undefined {
	const messages = messagesOf(session);
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role === "assistant" && message.provider && message.model) return `${message.provider}/${message.model}`;
	}
	return session.model?.provider && session.model.id ? `${session.model.provider}/${session.model.id}` : undefined;
}

export interface AgentIdentity {
	/** Dedupe identity: the agent's transcript path (unique per agent), else its id. */
	key: string;
	id: string;
	parentId: string;
}

function identityOf(ref: AgentRefLike): AgentIdentity {
	const dot = ref.id.lastIndexOf(".");
	return {
		key: ref.sessionFile ?? ref.id,
		id: ref.id,
		parentId: ref.parentId ?? (dot > 0 ? ref.id.slice(0, dot) : "Main"),
	};
}

export interface AgentSnapshot extends AgentIdentity {
	running: boolean;
	/** A model response is streaming right now. */
	requesting: boolean;
	/** Start of the latest model request (or of the current run, whichever is later). */
	lastRequestAt: number;
	/** input + cacheRead + cacheWrite of the latest request that reported usage. */
	contextTokens?: number;
	model?: string;
	/** The run is paused on a live child or job and its prompt-cache warmer is (or may be) refreshing: not idle. */
	warmed: boolean;
	/** Why warming is known to have stopped although the run is paused on live work. */
	warmingStopped?: string;
}

/** Reasons for which a warmer that is not scheduled is still protecting the cache (it bridges the wait by compaction). */
const PROTECTIVE_STOP_REASONS: Record<string, true> = { "bridge compaction in progress": true, "bridged by compaction": true };

function readFlag(session: SessionLike, name: "hasPendingWake"): boolean | undefined {
	try {
		const value = session[name];
		return typeof value === "boolean" ? value : undefined;
	} catch {
		return undefined;
	}
}

function readStatus(session: SessionLike): { state?: string; reason?: string } | undefined {
	try {
		return session.cacheWarmingStatus ?? undefined;
	} catch {
		return undefined;
	}
}

/** Why the warmer is known not to be protecting the cache, or undefined when it is (or its state is unknown). */
function stoppedReason(status: { state?: string; reason?: string }): string | undefined {
	if (status.state !== "inactive") return undefined;
	const reason = status.reason ?? "unknown reason";
	return PROTECTIVE_STOP_REASONS[reason] === true ? undefined : reason;
}

export function snapshotOf(ref: AgentRefLike, running: boolean): AgentSnapshot | undefined {
	const session = ref.session;
	if (ref.kind !== "sub" || !session) return undefined;
	const messages = messagesOf(session);
	let lastAssistantAt: number | undefined;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role !== "assistant") continue;
		lastAssistantAt = typeof message.timestamp === "number" ? message.timestamp : undefined;
		break;
	}
	const wakePending = readFlag(session, "hasPendingWake") === true;
	const status = readStatus(session);
	const warmingStopped = wakePending && status ? stoppedReason(status) : undefined;
	const lastRequestAt = Math.max(lastAssistantAt ?? 0, session.runStartedAt ?? 0) || ref.createdAt;
	return {
		...identityOf(ref),
		running,
		requesting: session.agent?.state?.streamMessage != null,
		lastRequestAt,
		contextTokens: latestReading(messages)?.tokens,
		model: modelOf(session),
		warmed: wakePending && warmingStopped === undefined,
		warmingStopped,
	};
}

export function collectSnapshots(registry: RegistryLike): AgentSnapshot[] {
	const out: AgentSnapshot[] = [];
	for (const ref of registry.list()) {
		const snapshot = snapshotOf(ref, ref.kind === "sub" && registry.isRunning(ref));
		if (snapshot) out.push(snapshot);
	}
	return out;
}

// ---------------------------------------------------------------------------
// Compaction events
// ---------------------------------------------------------------------------

export type CompactionOutcome = { kind: "shake" } | { kind: "summary"; method: string; tokensBefore?: number };

/** Reads one field of an untyped host object; undefined when it is not an object or lacks the field. */
function fieldOf(value: unknown, name: string): unknown {
	return value !== null && typeof value === "object" && name in value ? Reflect.get(value, name) : undefined;
}

/**
 * Classifies a session event. Only an `auto_compaction_end` that committed something counts: aborted,
 * skipped (nothing to do) and failed passes (`errorMessage`, which includes "shake could not reach the
 * recovery band, trying the next method") are ignored, since the next method reports under its own event.
 * A shake's end event carries no token counts (`result` is undefined); a committed summary carries
 * `result.tokensBefore` and `action` naming the method (`context-full` is the `soft` method).
 */
export function classifyCompaction(event: unknown): CompactionOutcome | undefined {
	if (fieldOf(event, "type") !== "auto_compaction_end") return undefined;
	if (fieldOf(event, "aborted") === true || fieldOf(event, "skipped") === true || typeof fieldOf(event, "errorMessage") === "string") return undefined;
	const action = fieldOf(event, "action");
	if (action === "shake") return { kind: "shake" };
	const result = fieldOf(event, "result");
	if (typeof action !== "string" || result === null || typeof result !== "object") return undefined;
	const tokensBefore = fieldOf(result, "tokensBefore");
	return {
		kind: "summary",
		method: action === "context-full" ? "soft" : action,
		tokensBefore: typeof tokensBefore === "number" && Number.isFinite(tokensBefore) ? tokensBefore : undefined,
	};
}

/** One automatic shake of one subagent, with its context before and after (after = its next model request). */
export interface ShakeRecord extends AgentIdentity {
	model?: string;
	/** Wall clock of the shake event. */
	at: number;
	tokensBefore?: number;
	tokensAfter?: number;
	/** Why `tokensAfter` is unknown (the agent left or was compacted again before its next request). */
	unresolved?: string;
}

export interface SummaryRecord extends AgentIdentity {
	model?: string;
	at: number;
	method: string;
	tokensBefore?: number;
}

export interface ShakeLogRecord {
	time: string;
	agent: string;
	parent: string;
	model: string | null;
	tokensBefore: number | null;
	tokensAfter: number | null;
	freed: number | null;
	unresolved?: string;
}

export function toLogRecord(shake: ShakeRecord): ShakeLogRecord {
	const before = shake.tokensBefore ?? null;
	const after = shake.tokensAfter ?? null;
	return {
		time: new Date(shake.at).toISOString(),
		agent: shake.id,
		parent: shake.parentId,
		model: shake.model ?? null,
		tokensBefore: before,
		tokensAfter: after,
		freed: before !== null && after !== null ? before - after : null,
		...(shake.unresolved ? { unresolved: shake.unresolved } : {}),
	};
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

type AlertAgent = AgentIdentity & { model?: string };

export type Alert =
	| { kind: "handover"; key: string; agent: AlertAgent; at: number; shake: ShakeRecord }
	| { kind: "summary"; key: string; agent: AlertAgent; at: number; summary: SummaryRecord }
	| { kind: "ceiling"; key: string; agent: AgentSnapshot; at: number }
	| { kind: "idle"; key: string; agent: AgentSnapshot; at: number; idleMs: number };

/** Compaction events seen since the previous check, already resolved to their token counts. */
export interface CompactionEvents {
	shakes: readonly ShakeRecord[];
	summaries: readonly SummaryRecord[];
}

export function evaluate(
	snapshots: readonly AgentSnapshot[],
	now: number,
	config: WatchConfig,
	seen: ReadonlySet<string>,
	events: CompactionEvents = { shakes: [], summaries: [] },
): Alert[] {
	const alerts: Alert[] = [];
	for (const shake of events.shakes) {
		if (config.handoverAfterShakeTokens <= 0 || shake.tokensAfter === undefined || shake.tokensAfter <= config.handoverAfterShakeTokens) continue;
		const key = `handover|${shake.key}|${shake.at}`;
		if (!seen.has(key)) alerts.push({ kind: "handover", key, agent: shake, at: now, shake });
	}
	for (const summary of events.summaries) {
		const key = `summary|${summary.key}|${summary.at}`;
		if (!seen.has(key)) alerts.push({ kind: "summary", key, agent: summary, at: now, summary });
	}
	const idleMs = config.idleMinutes * 60_000;
	for (const agent of snapshots) {
		if (config.ceilingTokens > 0 && agent.contextTokens !== undefined && agent.contextTokens > config.ceilingTokens) {
			const key = `ceiling|${agent.key}`;
			if (!seen.has(key)) alerts.push({ kind: "ceiling", key, agent, at: now });
		}
		if (idleMs > 0 && agent.running && !agent.requesting && !agent.warmed && now - agent.lastRequestAt >= idleMs) {
			const key = `idle|${agent.key}|${agent.lastRequestAt}`;
			if (!seen.has(key)) alerts.push({ kind: "idle", key, agent, at: now, idleMs: now - agent.lastRequestAt });
		}
	}
	return alerts;
}

// ---------------------------------------------------------------------------
// Formatting and persistence
// ---------------------------------------------------------------------------

export function formatTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
	if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
	return String(tokens);
}

/** Local wall-clock time with its UTC offset, e.g. `2026-11-27 14:03 UTC+01:00`. */
export function formatTime(ms: number): string {
	const d = new Date(ms);
	const pad = (n: number) => String(n).padStart(2, "0");
	const offset = -d.getTimezoneOffset();
	const sign = offset >= 0 ? "+" : "-";
	const abs = Math.abs(offset);
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

export function formatAlerts(alerts: readonly Alert[], config: WatchConfig): string {
	const lines = alerts.map(alert => {
		const a = alert.agent;
		const who = `\`${a.id}\` (parent \`${a.parentId}\`)`;
		const model = a.model ?? "unknown";
		switch (alert.kind) {
			case "handover": {
				const { tokensBefore, tokensAfter } = alert.shake;
				const was = tokensBefore === undefined ? "" : ` (it was ${formatTokens(tokensBefore)} before)`;
				return `- Handover due: ${who} is at ${formatTokens(tokensAfter ?? 0)} tokens after an automatic shake${was}, still above the ${formatTokens(config.handoverAfterShakeTokens)} recovery threshold. Have it commit and write its checkpoint now, then continue with a fresh agent; model ${model}; shaken ${formatTime(alert.shake.at)}.`;
			}
			case "summary": {
				const was = alert.summary.tokensBefore === undefined ? "" : ` from ${formatTokens(alert.summary.tokensBefore)} tokens`;
				return `- Summary compaction: ${who} was compacted${was} by a summary (method ${alert.summary.method}), not by a shake. Its standing rules may be lost: have it re-read its brief and checkpoint, or rotate it; model ${model}; compacted ${formatTime(alert.summary.at)}.`;
			}
			case "ceiling": {
				const ctx = alert.agent.contextTokens === undefined ? "unknown" : `${formatTokens(alert.agent.contextTokens)} tokens`;
				return `- Ceiling: ${who} is at ${ctx}, above the ${formatTokens(config.ceilingTokens)} ceiling; model ${model}; seen ${formatTime(alert.at)}.`;
			}
			case "idle": {
				const ctx = alert.agent.contextTokens === undefined ? "unknown" : `${formatTokens(alert.agent.contextTokens)} tokens`;
				const stopped = alert.agent.warmingStopped ? `; its cache warmer has stopped (${alert.agent.warmingStopped})` : "";
				return `- Idle: ${who} has made no model request for ${Math.floor(alert.idleMs / 60_000)} min (last request ${formatTime(alert.agent.lastRequestAt)}; threshold ${config.idleMinutes} min) and is still running${stopped}; context ${ctx}; model ${model}.`;
			}
		}
	});
	return [`[agent-watch] ${alerts.length === 1 ? "1 subagent alert" : `${alerts.length} subagent alerts`}:`, ...lines].join("\n");
}

interface AlertRecord {
	key: string;
	kind: Alert["kind"];
	agentId: string;
	parentId: string;
	contextTokens?: number;
	tokensBefore?: number;
	method?: string;
	lastRequestAt?: number;
	model?: string;
	at: number;
}

export interface NotificationDetails {
	version: 2;
	alerts: AlertRecord[];
}

function recordOf(alert: Alert): AlertRecord {
	const base = { key: alert.key, kind: alert.kind, agentId: alert.agent.id, parentId: alert.agent.parentId, model: alert.agent.model, at: alert.at };
	switch (alert.kind) {
		case "handover":
			return { ...base, contextTokens: alert.shake.tokensAfter, tokensBefore: alert.shake.tokensBefore };
		case "summary":
			return { ...base, tokensBefore: alert.summary.tokensBefore, method: alert.summary.method };
		case "ceiling":
			return { ...base, contextTokens: alert.agent.contextTokens };
		case "idle":
			return { ...base, contextTokens: alert.agent.contextTokens, lastRequestAt: alert.agent.lastRequestAt };
	}
}

/** Keys already notified in this session branch (the notifications themselves are the record). */
export function restoreSeen(entries: readonly BranchEntryLike[], into: Set<string>): void {
	for (const entry of entries) {
		if (entry.type !== "custom_message" || entry.customType !== CUSTOM_TYPE) continue;
		const alerts = (entry.details as Partial<NotificationDetails> | undefined)?.alerts;
		if (!Array.isArray(alerts)) continue;
		for (const record of alerts) if (typeof record?.key === "string") into.add(record.key);
	}
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

interface Subscription {
	session: SessionLike;
	off?: () => void;
}

/** A shake whose next request has not happened yet. */
interface PendingShake extends ShakeRecord {
	/** Timestamp bound: the first request after it saw the shaken history. */
	bound: number;
}

export function createAgentWatch(pi: WatchApi, deps: WatchDeps): void {
	const now = deps.now ?? Date.now;
	const seen = new Set<string>();
	const reportedProblems = new Set<string>();
	const subscriptions = new Map<string, Subscription>();
	const pendingShakes = new Map<string, PendingShake>();
	let summaries: SummaryRecord[] = [];
	let timer: unknown;
	let timerCtx: WatchContext | undefined;
	let ticking = false;
	let sent = 0;
	let loggedShakes = 0;

	const reportProblem = (problem: string, ctx: WatchContext | undefined) => {
		if (reportedProblems.has(problem)) return;
		reportedProblems.add(problem);
		ctx?.ui?.notify(`agent-watch: ${problem}`, "warning");
	};

	const loadConfig = async (ctx: WatchContext): Promise<ResolvedConfig> => {
		let settings: Record<string, unknown> = {};
		const problems: string[] = [];
		try {
			settings = await deps.loadSettings(ctx.cwd);
		} catch (error) {
			problems.push(`plugin settings unreadable (${String(error)}); using environment and defaults`);
		}
		const resolved = resolveConfig(settings, deps.env);
		resolved.problems.unshift(...problems);
		for (const problem of resolved.problems) reportProblem(problem, ctx);
		return resolved;
	};

	const logShake = (shake: ShakeRecord): void => {
		if (!deps.logShake) return;
		loggedShakes++;
		Promise.resolve()
			.then(() => deps.logShake?.(toLogRecord(shake)))
			.catch(error => reportProblem(`cannot write the shake log (${String(error)})`, timerCtx));
	};

	/** A shake that will never get its "after" reading: log it as such. */
	const abandon = (key: string, why: string): void => {
		const pending = pendingShakes.get(key);
		if (!pending) return;
		pendingShakes.delete(key);
		const { bound: _bound, ...shake } = pending;
		logShake({ ...shake, unresolved: why });
	};

	const listenerFor = (identity: AgentIdentity, session: SessionLike) => (event: unknown): void => {
		try {
			const outcome = classifyCompaction(event);
			if (!outcome) return;
			abandon(identity.key, "compacted again before its next request");
			const at = now();
			if (outcome.kind === "shake") {
				const before = latestReading(messagesOf(session));
				pendingShakes.set(identity.key, {
					...identity,
					model: modelOf(session),
					at,
					tokensBefore: before?.tokens,
					bound: before?.at ?? at,
				});
			} else {
				summaries.push({ ...identity, model: modelOf(session), at, method: outcome.method, tokensBefore: outcome.tokensBefore });
			}
		} catch {
			// A listener must never throw into the host's event dispatch.
		}
	};

	/** Keeps one event subscription per live subagent session; drops those of agents that are gone. */
	const syncSubscriptions = (registry: RegistryLike): void => {
		const live = new Set<string>();
		for (const ref of registry.list()) {
			if (ref.kind !== "sub" || !ref.session) continue;
			const identity = identityOf(ref);
			live.add(identity.key);
			const current = subscriptions.get(identity.key);
			if (current?.session === ref.session) continue;
			current?.off?.();
			let off: (() => void) | void = undefined;
			try {
				off = ref.session.subscribe?.(listenerFor(identity, ref.session));
			} catch (error) {
				reportProblem(`cannot subscribe to the events of ${identity.id} (${String(error)}); its compactions are not reported`, timerCtx);
			}
			subscriptions.set(identity.key, { session: ref.session, off: typeof off === "function" ? off : undefined });
		}
		for (const [key, subscription] of subscriptions) {
			if (live.has(key)) continue;
			subscription.off?.();
			subscriptions.delete(key);
		}
	};

	/** Shakes whose agent has made its next request: log them and hand them to the evaluation. */
	const resolveShakes = (): ShakeRecord[] => {
		const resolved: ShakeRecord[] = [];
		for (const [key, pending] of [...pendingShakes]) {
			const subscription = subscriptions.get(key);
			if (!subscription) {
				abandon(key, "agent left before its next request");
				continue;
			}
			const after = firstReadingAfter(messagesOf(subscription.session), pending.bound);
			if (!after) continue;
			pendingShakes.delete(key);
			const { bound: _bound, ...shake } = pending;
			const record = { ...shake, tokensAfter: after.tokens };
			logShake(record);
			resolved.push(record);
		}
		return resolved;
	};

	const tick = async (ctx: WatchContext): Promise<void> => {
		if (ticking) return;
		ticking = true;
		try {
			const { config } = await loadConfig(ctx);
			const registry = deps.registry();
			syncSubscriptions(registry);
			const events: CompactionEvents = { shakes: resolveShakes(), summaries };
			summaries = [];
			const alerts = evaluate(collectSnapshots(registry), now(), config, seen, events);
			if (alerts.length === 0) return;
			const details: NotificationDetails = { version: 2, alerts: alerts.map(recordOf) };
			for (const alert of alerts) seen.add(alert.key);
			sent += alerts.length;
			pi.sendMessage(
				{ customType: CUSTOM_TYPE, content: formatAlerts(alerts, config), display: true, details, attribution: "agent" },
				{ deliverAs: "aside", triggerTurn: true },
			);
		} finally {
			ticking = false;
		}
	};

	const isMain = (ctx: WatchContext) => ctx.agent?.kind === "main";

	pi.on("session_start", async (_event, ctx) => {
		if (!isMain(ctx)) return;
		restoreSeen(ctx.sessionManager.getBranch(), seen);
		if (timer !== undefined && timerCtx) timerCtx.clearTimer(timer);
		const { config } = await loadConfig(ctx);
		timerCtx = ctx;
		timer = ctx.setInterval(() => tick(ctx), tickIntervalMs(config));
	});

	// A session switch keeps the timer; seen keys are per agent transcript, so they stay valid.
	pi.on("session_switch", (_event, ctx) => {
		if (isMain(ctx)) restoreSeen(ctx.sessionManager.getBranch(), seen);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		if (!isMain(ctx) || timer === undefined) return;
		ctx.clearTimer(timer);
		timer = undefined;
		timerCtx = undefined;
		for (const subscription of subscriptions.values()) subscription.off?.();
		subscriptions.clear();
		for (const key of [...pendingShakes.keys()]) abandon(key, "session closed before its next request");
	});

	pi.registerCommand("agent-watch", {
		description: "Show agent-watch thresholds and the subagents it watches",
		handler: async (_args, ctx) => {
			const { config, sources } = await loadConfig(ctx);
			const snapshots = collectSnapshots(deps.registry());
			const running = snapshots.filter(s => s.running).length;
			const limit = (tokens: number) => (tokens > 0 ? formatTokens(tokens) : "off");
			ctx.ui?.notify(
				[
					`agent-watch: handover after shake above ${limit(config.handoverAfterShakeTokens)} (${sources.handoverAfterShakeTokens}), ceiling ${limit(config.ceilingTokens)} (${sources.ceilingTokens}), idle threshold ${config.idleMinutes > 0 ? `${config.idleMinutes} min` : "off"} (${sources.idleMinutes}), check every ${tickIntervalMs(config) / 1000} s.`,
					`${snapshots.length} live subagent session(s), ${running} running; ${[...subscriptions.values()].filter(s => s.off).length} event subscription(s); ${pendingShakes.size} shake(s) awaiting their next request; ${loggedShakes} shake(s) logged by this process${deps.shakeLogPath ? ` to ${deps.shakeLogPath}` : ""}.`,
					`${sent} alert(s) sent by this process; ${seen.size} alert key(s) known.`,
					timer === undefined ? "Watcher not armed in this session (only the main session runs it)." : "Watcher armed.",
				].join("\n"),
				"info",
			);
		},
	});
}
