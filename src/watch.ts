/**
 * omp-agent-watch core: tells the main agent when a subagent's context passes a
 * threshold, or when a live subagent has made no model request for too long and nothing
 * (a live child, an owned job, or the prompt-cache warmer) is keeping it alive.
 *
 * This module has no runtime import from the host so it can be unit-tested with
 * plain fakes; `index.ts` wires it to Oh My Pi's agent registry and plugin settings.
 */

export const PLUGIN_NAME = "omp-agent-watch";
/** `customType` of the notifications sent to the main agent; also the dedupe record. */
export const CUSTOM_TYPE = "omp-agent-watch";

export interface WatchConfig {
	/** Notify once per agent when its context reaches this many tokens; 0 disables. */
	contextThresholdTokens: number;
	/** Notify once per idle spell after this many minutes without a model request; 0 disables. */
	idleMinutes: number;
}

export const DEFAULT_CONFIG: WatchConfig = { contextThresholdTokens: 500_000, idleMinutes: 50 };

/** Environment fallbacks, used when the plugin setting is unset (same names as the manifest's `env`). */
export const SETTING_ENV: Record<keyof WatchConfig, string> = {
	contextThresholdTokens: "OMP_AGENT_WATCH_CONTEXT_TOKENS",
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
	const sources = { contextThresholdTokens: "default", idleMinutes: "default" } as ResolvedConfig["sources"];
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
// Snapshots and evaluation
// ---------------------------------------------------------------------------

export interface AgentSnapshot {
	/** Dedupe identity: the agent's transcript path (unique per agent), else its id. */
	key: string;
	id: string;
	parentId: string;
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
	const messages = session.agent?.state?.messages ?? session.messages ?? [];
	let lastAssistantAt: number | undefined;
	let model: string | undefined;
	let contextTokens: number | undefined;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role !== "assistant") continue;
		if (lastAssistantAt === undefined) {
			lastAssistantAt = typeof message.timestamp === "number" ? message.timestamp : undefined;
			if (message.provider && message.model) model = `${message.provider}/${message.model}`;
		}
		const usage = message.usage;
		const tokens = usage ? (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0) : 0;
		if (tokens > 0) {
			contextTokens = tokens;
			break;
		}
	}
	if (!model && session.model?.provider && session.model.id) model = `${session.model.provider}/${session.model.id}`;
	const wakePending = readFlag(session, "hasPendingWake") === true;
	const status = readStatus(session);
	const warmingStopped = wakePending && status ? stoppedReason(status) : undefined;
	const lastRequestAt = Math.max(lastAssistantAt ?? 0, session.runStartedAt ?? 0) || ref.createdAt;
	const dot = ref.id.lastIndexOf(".");
	return {
		key: ref.sessionFile ?? ref.id,
		id: ref.id,
		parentId: ref.parentId ?? (dot > 0 ? ref.id.slice(0, dot) : "Main"),
		running,
		requesting: session.agent?.state?.streamMessage != null,
		lastRequestAt,
		contextTokens,
		model,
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

export type Alert =
	| { kind: "context"; key: string; agent: AgentSnapshot; at: number }
	| { kind: "idle"; key: string; agent: AgentSnapshot; at: number; idleMs: number };

export function evaluate(
	snapshots: readonly AgentSnapshot[],
	now: number,
	config: WatchConfig,
	seen: ReadonlySet<string>,
): Alert[] {
	const alerts: Alert[] = [];
	const idleMs = config.idleMinutes * 60_000;
	for (const agent of snapshots) {
		if (
			config.contextThresholdTokens > 0 &&
			agent.contextTokens !== undefined &&
			agent.contextTokens >= config.contextThresholdTokens
		) {
			const key = `context|${agent.key}`;
			if (!seen.has(key)) alerts.push({ kind: "context", key, agent, at: now });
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
		const ctx = a.contextTokens === undefined ? "unknown" : `${formatTokens(a.contextTokens)} tokens`;
		if (alert.kind === "context") {
			return `- Context: ${who} is at ${ctx}, past the ${formatTokens(config.contextThresholdTokens)} threshold; model ${a.model ?? "unknown"}; seen ${formatTime(alert.at)}.`;
		}
		const stopped = a.warmingStopped ? `; its cache warmer has stopped (${a.warmingStopped})` : "";
		return `- Idle: ${who} has made no model request for ${Math.floor(alert.idleMs / 60_000)} min (last request ${formatTime(a.lastRequestAt)}; threshold ${config.idleMinutes} min) and is still running${stopped}; context ${ctx}; model ${a.model ?? "unknown"}.`;
	});
	return [`[agent-watch] ${alerts.length === 1 ? "1 subagent alert" : `${alerts.length} subagent alerts`}:`, ...lines].join("\n");
}

interface AlertRecord {
	key: string;
	kind: Alert["kind"];
	agentId: string;
	parentId: string;
	contextTokens?: number;
	lastRequestAt: number;
	model?: string;
	at: number;
}

export interface NotificationDetails {
	version: 1;
	alerts: AlertRecord[];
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

export function createAgentWatch(pi: WatchApi, deps: WatchDeps): void {
	const now = deps.now ?? Date.now;
	const seen = new Set<string>();
	const reportedProblems = new Set<string>();
	let timer: unknown;
	let timerCtx: WatchContext | undefined;
	let ticking = false;
	let sent = 0;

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
		for (const problem of resolved.problems) {
			if (reportedProblems.has(problem)) continue;
			reportedProblems.add(problem);
			ctx.ui?.notify(`agent-watch: ${problem}`, "warning");
		}
		return resolved;
	};

	const tick = async (ctx: WatchContext): Promise<void> => {
		if (ticking) return;
		ticking = true;
		try {
			const { config } = await loadConfig(ctx);
			const alerts = evaluate(collectSnapshots(deps.registry()), now(), config, seen);
			if (alerts.length === 0) return;
			const details: NotificationDetails = {
				version: 1,
				alerts: alerts.map(alert => ({
					key: alert.key,
					kind: alert.kind,
					agentId: alert.agent.id,
					parentId: alert.agent.parentId,
					contextTokens: alert.agent.contextTokens,
					lastRequestAt: alert.agent.lastRequestAt,
					model: alert.agent.model,
					at: alert.at,
				})),
			};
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
	});

	pi.registerCommand("agent-watch", {
		description: "Show agent-watch thresholds and the subagents it watches",
		handler: async (_args, ctx) => {
			const { config, sources } = await loadConfig(ctx);
			const snapshots = collectSnapshots(deps.registry());
			const running = snapshots.filter(s => s.running).length;
			ctx.ui?.notify(
				[
					`agent-watch: context threshold ${config.contextThresholdTokens > 0 ? formatTokens(config.contextThresholdTokens) : "off"} (${sources.contextThresholdTokens}), idle threshold ${config.idleMinutes > 0 ? `${config.idleMinutes} min` : "off"} (${sources.idleMinutes}), check every ${tickIntervalMs(config) / 1000} s.`,
					`${snapshots.length} live subagent session(s), ${running} running; ${sent} alert(s) sent by this process; ${seen.size} alert key(s) known.`,
					timer === undefined ? "Watcher not armed in this session (only the main session runs it)." : "Watcher armed.",
				].join("\n"),
				"info",
			);
		},
	});
}
