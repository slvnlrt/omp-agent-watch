/**
 * omp-agent-watch core: tells the main agent when a subagent needs attention.
 *
 * - Handover due: a subagent is still above 80% of its own compaction threshold (else `handoverAfterShakeTokens`)
 *   right after an automatic shake.
 * - Summary happened: a subagent was compacted by a summary method (its standing rules may be lost).
 * - Ceiling: a subagent's context is above its own compaction threshold (`task.agentCompactionThresholdOverrides`
 *   for its agent type), else `ceilingTokens`, by any route (backstop).
 * - Idle: an open subagent's whole subtree is quiet and has no verified live work.
 * - Periodic: compact request deltas and optional trusted project observations.
 *
 * It also appends one record per automatic shake (tokens before and after) to a JSONL log.
 *
 * This module has no runtime import from the host so it can be unit-tested with
 * plain fakes; `index.ts` wires it to Oh My Pi's agent registry, plugin settings and data directory.
 */

import { createHash } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { LaunchUnitLike } from "./launch-services.ts";
import { formatHook, type HookResult } from "./report-hook.ts";

export const PLUGIN_NAME = "omp-agent-watch";
/** `customType` of the notifications sent to the main agent; also the dedupe record. */
export const CUSTOM_TYPE = "omp-agent-watch";

const QUIET_WINDOWS = 12;
const QUIET_MAX_MS = 10 * 60 * 60_000;
/** Cadence delays after each notification, capped at eight windows. */
const REMINDER_DELAYS = [1, 2, 4, 8] as const;
const REAL_CUSTOM_INPUTS: Readonly<Record<string, true>> = { "irc:incoming": true, "async-result": true, "async-notify": true, "launch-completion": true };

export interface WatchConfig {
	/** Alert when a subagent's context is still above this many tokens after an automatic shake; 0 disables. */
	handoverAfterShakeTokens: number;
	/** Alert once per agent when its context is above this many tokens, by any route; 0 disables. */
	ceilingTokens: number;
	/** Notify once per idle spell after this many minutes without a model request; 0 disables. */
	idleMinutes: number;
	/** Check for a periodic report after this many minutes; 0 disables reports and the hook. */
	reportMinutes: number;
}

export const DEFAULT_CONFIG: WatchConfig = { handoverAfterShakeTokens: 280_000, ceilingTokens: 420_000, idleMinutes: 50, reportMinutes: 50 };

/** Environment fallbacks, used when the plugin setting is unset (same names as the manifest's `env`). */
export const SETTING_ENV: Record<keyof WatchConfig, string> = {
	handoverAfterShakeTokens: "OMP_AGENT_WATCH_HANDOVER_AFTER_SHAKE_TOKENS",
	ceilingTokens: "OMP_AGENT_WATCH_CEILING_TOKENS",
	idleMinutes: "OMP_AGENT_WATCH_IDLE_MINUTES",
	reportMinutes: "OMP_AGENT_WATCH_REPORT_MINUTES",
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
/** `getAsyncJobSnapshot({ recentLimit: 0 }).running` rows on the session or main-thread mirror. */
export interface RunningJobLike {
	id: string;
	type: string;
	status: string;
	ownerId?: string;
	command?: string;
	startTime?: number;
}

interface JobManagerLike {
	getRunningJobs(): readonly (Omit<RunningJobLike, "command"> & {
		foreground?: unknown;
		process?: { pids(): readonly number[]; outputModified?(): number | undefined };
	})[];
	isDeliverySuppressed?(id: string): boolean;
}

export interface SessionLike {
	readonly agent?: { readonly state?: { readonly messages?: readonly MessageLike[]; readonly streamMessage?: unknown } };
	readonly messages?: readonly MessageLike[];
	readonly runStartedAt?: number;
	readonly model?: { provider?: string; id?: string; contextWindow?: number };
	readonly sessionManager?: { getSessionId(): string; getCwd(): string };
	/** A wake source may be queued, a tool or a stalled descendant; not evidence of progress. */
	readonly hasPendingWake?: boolean;
	readonly cacheWarmingStatus?: { readonly state?: string; readonly reason?: string };
	/** Local main AgentSession only; worker mirrors offer the snapshot and inspection methods below. */
	readonly asyncJobManager?: JobManagerLike;
	getAsyncJobSnapshot?(options: { recentLimit: number }): { running: readonly RunningJobLike[] } | null;
	inspectAsyncJob?(id: string): { pids: readonly number[]; outputModified?: number } | undefined;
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
	id?: string;
	timestamp?: string;
	type?: string;
	customType?: string;
	excludeFromContext?: boolean;
	message?: { role?: string; timestamp?: number; stopReason?: string; customType?: string };
	details?: unknown;
}

export interface WatchContext {
	readonly cwd: string;
	readonly agent?: { kind: string; id: string };
	readonly sessionManager: {
		getBranch(): readonly BranchEntryLike[];
		getEntries?(): readonly BranchEntryLike[];
		getSessionId?(): string;
		getLeafId?(): string | null;
	};
	readonly ui?: { notify(message: string, level?: "info" | "warning" | "error"): void };
	setInterval(callback: () => unknown, ms: number): unknown;
	setTimeout(callback: () => void, ms: number): unknown;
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
	/** Deliberately separate from settings merged with untrusted project overrides. */
	loadUserHookSettings?(): Promise<Record<string, unknown>>;
	runHook?(executable: string, ctx: WatchContext, signal: AbortSignal): Promise<HookResult>;
	/** Read-only Launch broker probe, scoped to only the quiet candidates' project directories. */
	listLaunchServices?(cwds: ReadonlySet<string>, ctx: WatchContext, signal: AbortSignal): Promise<readonly LaunchUnitLike[] | undefined>;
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
	const sources: ResolvedConfig["sources"] = { handoverAfterShakeTokens: "default", ceilingTokens: "default", idleMinutes: "default", reportMinutes: "default" };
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
				problems.push(`${label} is not a number >= 0; ignored`);
				continue;
			}
			config[key] = parsed;
			sources[key] = source;
			break;
		}
	}
	return { config, sources, problems };
}

/** Managed check interval: a quarter of the shortest enabled cadence, between 5 s and 60 s. */
export function tickIntervalMs(config: WatchConfig): number {
	const cadence = Math.min(config.idleMinutes || Infinity, config.reportMinutes || Infinity);
	return Math.min(60_000, Math.max(5_000, Math.floor(cadence * 15_000)));
}

/** Both values must come from the user lockfile. A project may supply neither authority nor path. */
export function resolveAuthorizedHook(settings: Record<string, unknown>, cwd: string): string | undefined {
	const { reportHook, reportHookCwd } = settings;
	if (!reportHook && !reportHookCwd) return;
	if (typeof reportHookCwd !== "string" || !isAbsolute(reportHookCwd)) {
		throw new Error("reportHookCwd must be an absolute working directory in the user plugin settings");
	}
	if (resolve(reportHookCwd) !== resolve(cwd)) return;
	if (typeof reportHook !== "string" || !isAbsolute(reportHook) || reportHook.includes("\0")) {
		throw new Error("reportHook must be an absolute executable path in the user plugin settings");
	}
	return reportHook;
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
	createdAt: number;
	/** Timestamp of the latest actual conversational request, not the current run's start. */
	lastRequestAt?: number;
	/** Latest request, current run start or creation, whichever is later. */
	lastActivityAt: number;
	/** input + cacheRead + cacheWrite of the latest request that reported usage. */
	contextTokens?: number;
	contextAt?: number;
	/** This agent's own compaction threshold, which replaces `ceilingTokens` for it; unset when its type has none. */
	ownThreshold?: OwnThreshold;
	model?: string;
	pendingWake?: boolean;
	jobCoverageUnknown?: boolean;
	launchCoverageUnknown?: boolean;
	liveJob?: boolean;
	jobEvidence?: JobEvidence;
	/** Why OMP's cache warmer stopped, when exposed by a local session. */
	warmingStopped?: string;
	/** Cumulative completed conversational requests observed by this watcher. */
	requests?: number;
	/** Continuous observation began here; an older report boundary cannot be counted exactly. */
	countedSince?: number;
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

export interface OwnThreshold {
	tokens: number;
	agentType: string;
}

/** What Oh My Pi recorded at spawn: the agent type and its `task.agentCompactionThresholdOverrides` entry, if any. */
interface SpawnInit {
	agent?: string;
	compactionThreshold?: { thresholdTokens?: number; thresholdPercent?: number };
}

/** The transcript's `session_init` entry, written before the first request. Reads no further than it. */
function readSessionInit(path: string): SpawnInit | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const chunk = Buffer.allocUnsafe(65_536);
		const decoder = new StringDecoder("utf8");
		let rest = "";
		for (let size = readSync(fd, chunk); size > 0; size = readSync(fd, chunk)) {
			const lines = (rest + decoder.write(chunk.subarray(0, size))).split("\n");
			rest = lines.pop() ?? "";
			const line = lines.find(l => l.startsWith('{"type":"session_init"'));
			if (line) return JSON.parse(line) as SpawnInit;
		}
		return undefined;
	} catch {
		// Not written yet or unreadable: the next check tries again.
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/** One transcript read per live session: the record is fixed at spawn and Oh My Pi re-applies it on revival. */
const spawnInits = new WeakMap<SessionLike, SpawnInit>();

function ownThresholdOf(session: SessionLike, sessionFile: string | null): OwnThreshold | undefined {
	let init = spawnInits.get(session);
	if (!init) {
		init = sessionFile ? readSessionInit(sessionFile) : undefined;
		if (!init) return undefined;
		// Keep the two fields only: the entry also carries the whole system prompt.
		init = { agent: init.agent, compactionThreshold: init.compactionThreshold };
		spawnInits.set(session, init);
	}
	const { agent: agentType, compactionThreshold: threshold } = init;
	if (!agentType || !threshold) return undefined;
	let tokens = threshold.thresholdTokens ?? 0;
	// A percentage entry is a share of the window of the model the agent runs now.
	if (tokens <= 0) tokens = Math.floor(((threshold.thresholdPercent ?? 0) * (session.model?.contextWindow ?? 0)) / 100);
	return tokens > 0 ? { tokens, agentType } : undefined;
}

export function snapshotOf(ref: AgentRefLike, running: boolean): AgentSnapshot | undefined {
	const session = ref.session;
	if (ref.kind !== "sub" || !session) return undefined;
	const messages = messagesOf(session);
	let lastRequestAt: number | undefined;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role !== "assistant") continue;
		lastRequestAt = typeof message.timestamp === "number" ? message.timestamp : undefined;
		break;
	}
	const stream = session.agent?.state?.streamMessage;
	const streamAt = fieldOf(stream, "timestamp");
	if (fieldOf(stream, "role") === "assistant" && typeof streamAt === "number") lastRequestAt = Math.max(lastRequestAt ?? 0, streamAt);
	const pendingWake = readFlag(session, "hasPendingWake");
	const status = pendingWake ? readStatus(session) : undefined;
	const context = latestReading(messages);
	return {
		...identityOf(ref),
		running,
		requesting: stream != null,
		createdAt: ref.createdAt,
		lastRequestAt,
		lastActivityAt: Math.max(lastRequestAt ?? 0, session.runStartedAt ?? 0, ref.createdAt),
		contextTokens: context?.tokens,
		contextAt: context?.at,
		ownThreshold: ownThresholdOf(session, ref.sessionFile),
		model: modelOf(session),
		pendingWake,
		warmingStopped: status ? stoppedReason(status) : undefined,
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

function hasLivePid(pids: readonly number[]): boolean {
	for (const pid of pids) {
		if (!Number.isSafeInteger(pid) || pid <= 0) continue;
		try {
			process.kill(pid, 0);
			return true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "EPERM") return true;
			if (code !== "ESRCH") throw error;
		}
	}
	return false;
}

interface JobEvidence {
	startedAt?: number;
	outputAt?: number;
}

/** Read the shared manager once. Unlike inspectAsyncJob this includes foreground bash jobs. */
function liveJobOwners(main: AgentRefLike | undefined): Map<string, JobEvidence> | undefined {
	try {
		const manager = main?.session?.asyncJobManager;
		if (!manager) return undefined;
		const owners = new Map<string, JobEvidence>();
		for (const job of manager.getRunningJobs()) {
			if (job.status !== "running" || job.type !== "bash" || !job.ownerId || !job.process || owners.has(job.ownerId)) continue;
			if (!job.foreground && manager.isDeliverySuppressed?.(job.id)) continue;
			if (!hasLivePid(job.process.pids())) continue;
			const evidence: JobEvidence = { startedAt: job.startTime };
			try {
				evidence.outputAt = job.process.outputModified?.();
			} catch {
				// Optional output evidence cannot invalidate the proven live process.
			}
			owners.set(job.ownerId, evidence);
		}
		return owners;
	} catch {
		return undefined; // Try each candidate's scoped session APIs below.
	}
}

/** A task job or queued delivery can represent the very same dead wait; only a live owned OS process is evidence. */
function probeJob(session: SessionLike, agent: AgentSnapshot): void {
	try {
		const view = session.getAsyncJobSnapshot?.({ recentLimit: 0 });
		if (!view) {
			agent.jobCoverageUnknown = true;
			return;
		}
		const jobs = view.running;
		for (const job of jobs) {
			if (job.status !== "running" || job.ownerId !== agent.id || job.type !== "bash" || !job.command) continue;
			const inspection = session.inspectAsyncJob?.(job.id);
			if (!inspection) {
				agent.jobCoverageUnknown = true;
				continue;
			}
			if (hasLivePid(inspection.pids)) {
				agent.liveJob = true;
				agent.jobEvidence = { startedAt: job.startTime, outputAt: inspection.outputModified };
				return;
			}
		}
	} catch {
		agent.jobCoverageUnknown = true;
	}
}

interface SubtreeWork {
	at: number;
	active: boolean;
	hasDescendant: boolean;
	jobCoverageUnknown: boolean;
	launchCoverageUnknown: boolean;
}

/** Propagate verified work once per edge, from leaves up; carry observed work across detach/compaction. */
function subtreeWork(
	snapshots: readonly AgentSnapshot[],
	now: number,
	previous: ReadonlyMap<string, SubtreeWork>,
): Map<string, SubtreeWork> {
	interface Node { agent: AgentSnapshot; work: SubtreeWork; children: number }
	const byId = new Map<string, Node>();
	const work = new Map<string, SubtreeWork>();
	for (const agent of snapshots) {
		const active = agent.running && (agent.requesting || agent.liveJob === true);
		const entry = {
			at: Math.max(active ? now : agent.lastActivityAt, previous.get(agent.key)?.at ?? 0),
			active, hasDescendant: false,
			jobCoverageUnknown: agent.jobCoverageUnknown === true, launchCoverageUnknown: agent.launchCoverageUnknown === true,
		};
		byId.set(agent.id, { agent, work: entry, children: 0 });
		work.set(agent.key, entry);
	}
	const leaves: Node[] = [];
	for (const { agent } of byId.values()) {
		const parent = byId.get(agent.parentId);
		if (parent) parent.children++;
	}
	for (const node of byId.values()) if (node.children === 0) leaves.push(node);
	for (let i = 0; i < leaves.length; i++) {
		const { agent, work: child } = leaves[i];
		const parent = byId.get(agent.parentId);
		if (!parent) continue;
		parent.work.at = Math.max(parent.work.at, child.at);
		parent.work.active ||= child.active;
		parent.work.hasDescendant = true;
		parent.work.jobCoverageUnknown ||= child.jobCoverageUnknown;
		parent.work.launchCoverageUnknown ||= child.launchCoverageUnknown;
		if (--parent.children === 0) leaves.push(parent);
	}
	return work;
}

function isStalled(agent: AgentSnapshot, work: SubtreeWork, now: number, config: WatchConfig): boolean {
	return config.idleMinutes > 0 && agent.running && !work.active && now - work.at >= config.idleMinutes * 60_000;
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
	ownThreshold?: OwnThreshold;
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
	| ({ kind: "idle"; key: string; agent: AgentSnapshot; at: number } & (
		| { issue: "stall"; work: SubtreeWork }
		| { issue: "cache"; stopped: string }
	));

/** Compaction events seen since the previous check, already resolved to their token counts. */
export interface CompactionEvents {
	shakes: readonly ShakeRecord[];
	summaries: readonly SummaryRecord[];
}

/** Oh My Pi's recovery band: an agent a shake leaves above this share of its threshold has no room left. */
const RECOVERY_SHARE = 0.8;

function handoverLimit(shake: ShakeRecord, config: WatchConfig): number {
	return shake.ownThreshold ? Math.floor(shake.ownThreshold.tokens * RECOVERY_SHARE) : config.handoverAfterShakeTokens;
}

export function evaluate(
	snapshots: readonly AgentSnapshot[],
	now: number,
	config: WatchConfig,
	seen: ReadonlySet<string>,
	events: CompactionEvents = { shakes: [], summaries: [] },
	work = subtreeWork(snapshots, now, new Map()),
): Alert[] {
	const alerts: Alert[] = [];
	for (const shake of events.shakes) {
		if (config.handoverAfterShakeTokens <= 0 || shake.tokensAfter === undefined || shake.tokensAfter <= handoverLimit(shake, config)) continue;
		const key = `handover|${shake.key}|${shake.at}`;
		if (!seen.has(key)) alerts.push({ kind: "handover", key, agent: shake, at: now, shake });
	}
	for (const summary of events.summaries) {
		const key = `summary|${summary.key}|${summary.at}`;
		if (!seen.has(key)) alerts.push({ kind: "summary", key, agent: summary, at: now, summary });
	}
	for (const agent of snapshots) {
		if (config.ceilingTokens > 0 && agent.contextTokens !== undefined && agent.contextTokens > (agent.ownThreshold?.tokens ?? config.ceilingTokens)) {
			const key = `ceiling|${agent.key}`;
			if (!seen.has(key)) alerts.push({ kind: "ceiling", key, agent, at: now });
		}
		const state = work.get(agent.key);
		if (state && isStalled(agent, state, now, config)) {
			const idleKey = `idle|${agent.key}|${state.at}`;
			const key = state.launchCoverageUnknown ? `${idleKey}|launch-unverified` : idleKey;
			if (!seen.has(idleKey) && !seen.has(key)) alerts.push({ kind: "idle", issue: "stall", key, agent, at: now, work: state });
		} else if (config.idleMinutes > 0 && agent.running && !agent.requesting && agent.warmingStopped
			&& now - agent.lastActivityAt >= config.idleMinutes * 60_000) {
			// Retain the v0.2 idle-spell key for a stopped warmer, even when the subtree is healthy.
			const key = `idle|${agent.key}|${agent.lastActivityAt}`;
			if (!seen.has(key)) alerts.push({ kind: "idle", issue: "cache", key, agent, at: now, stopped: agent.warmingStopped });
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

/** UTC wall-clock time, e.g. `2026-11-27 13:03Z`. */
export function formatTime(ms: number): string {
	return new Date(ms).toISOString().slice(0, 16).replace("T", " ") + "Z";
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
				return `- Handover due: ${who} is at ${formatTokens(tokensAfter ?? 0)} tokens after an automatic shake${was}, still above the ${formatTokens(handoverLimit(alert.shake, config))} recovery threshold${alert.shake.ownThreshold ? ` (${RECOVERY_SHARE * 100}% of the ${alert.shake.ownThreshold.agentType} compaction threshold)` : ""}. Have it commit and write its checkpoint now, then continue with a fresh agent; model ${model}; shaken ${formatTime(alert.shake.at)}.`;
			}
			case "summary": {
				const was = alert.summary.tokensBefore === undefined ? "" : ` from ${formatTokens(alert.summary.tokensBefore)} tokens`;
				return `- Summary compaction: ${who} was compacted${was} by a summary (method ${alert.summary.method}), not by a shake. Its standing rules may be lost: have it re-read its brief and checkpoint, or rotate it; model ${model}; compacted ${formatTime(alert.summary.at)}.`;
			}
			case "ceiling": {
				const ctx = alert.agent.contextTokens === undefined ? "unknown" : `${formatTokens(alert.agent.contextTokens)} tokens`;
				const own = alert.agent.ownThreshold;
				const ceiling = own ? `${formatTokens(own.tokens)} ceiling (${own.agentType} compaction threshold)` : `${formatTokens(config.ceilingTokens)} ceiling`;
				return `- Ceiling: ${who} is at ${ctx}, above the ${ceiling}; model ${model}; seen ${formatTime(alert.at)}.`;
			}
			case "idle": {
				const ctx = alert.agent.contextTokens === undefined ? "unknown" : `${formatTokens(alert.agent.contextTokens)} tokens`;
				const agent = alert.agent;
				if (alert.issue === "cache") {
					const ownIdle = Math.floor((alert.at - agent.lastActivityAt) / 60_000);
					return `- Cache warming stopped: ${who} has made no model request of its own for at least ${ownIdle} min (${alert.stopped}); context ${ctx}; model ${model}. This is not a subtree stall; let verified work continue and expect a colder next request.`;
				}
				const idleMs = alert.at - alert.work.at;
				const last = agent.lastRequestAt === undefined ? "no recorded model request" : `last own request ${formatTime(agent.lastRequestAt)}`;
				const quiet = alert.work.hasDescendant ? "its whole subtree has no verified work" : "no verified live work";
				const unknown = alert.work.launchCoverageUnknown ? "; Launch service coverage unknown"
					: alert.work.jobCoverageUnknown ? "; some wake sources are unverified (job coverage unavailable)" : "";
				const stopped = agent.warmingStopped ? `; its cache warmer has stopped (${agent.warmingStopped})` : "";
				return `- Idle: ${who} has made no model request for at least ${Math.floor(idleMs / 60_000)} min (${last}; threshold ${config.idleMinutes} min) and is still running; ${quiet}${unknown}${stopped}; context ${ctx}; model ${model}. Check its handover, descendants and owned jobs before waking or retiring it.`;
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
	watch?: WatchReceipt;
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

interface Reminder {
	key: string;
	at: number;
	sends: number;
}

interface WatchReceipt {
	quiet?: { realAt: number; sent: number };
	reminders: Reminder[];
	hookDigest?: string;
}

interface MainActivity {
	leafId?: string;
	pendingReal?: boolean;
	pendingWatch?: boolean;
	continuingReal?: boolean;
	realAt?: number;
	quietSent: number;
}

/** Follow native branch input records into assistant requests, never infer cause from a reply alone. */
function readMainActivity(branch: readonly BranchEntryLike[], prior: MainActivity): MainActivity {
	let previous = prior.leafId ? branch.length - 1 : -1;
	while (previous >= 0 && branch[previous]?.id !== prior.leafId) previous--;
	const activity: MainActivity = previous < 0 ? { quietSent: 0 } : prior;
	for (let i = previous + 1; i < branch.length; i++) {
		const entry = branch[i]!;
		const message = entry.type === "message" ? entry.message : undefined;
		const kind = entry.type === "custom_message" ? entry.customType : message?.role === "custom" ? message.customType : undefined;
		if (kind === CUSTOM_TYPE) {
			const quiet = (entry.details as Partial<NotificationDetails> | undefined)?.watch?.quiet;
			if (quiet?.realAt !== undefined && quiet.realAt === activity.realAt && Number.isInteger(quiet.sent)) {
				activity.quietSent = Math.max(activity.quietSent, Math.min(QUIET_WINDOWS, quiet.sent));
			}
			if (!entry.excludeFromContext) activity.pendingWatch = true;
		} else if (message?.role === "user" || (kind && !entry.excludeFromContext && Object.hasOwn(REAL_CUSTOM_INPUTS, kind))) {
			activity.pendingReal = true;
		} else if (message?.role === "toolResult" && activity.continuingReal) {
			// A watcher aside at a real tool boundary must not hide that real continuation.
			activity.pendingReal = true;
		} else if (message?.role === "assistant") {
			const real = activity.pendingReal || (!activity.pendingWatch && activity.continuingReal);
			activity.pendingReal = activity.pendingWatch = false;
			activity.continuingReal = real === true && message.stopReason === "toolUse";
			const at = entry.timestamp === undefined ? message.timestamp : Date.parse(entry.timestamp);
			if (real && message.stopReason !== "error" && message.stopReason !== "aborted"
				&& at !== undefined && Number.isFinite(at) && (activity.realAt === undefined || at > activity.realAt)) {
				activity.realAt = at;
				activity.quietSent = 0;
			}
		}
	}
	if (activity.realAt === prior.realAt) activity.quietSent = Math.max(activity.quietSent, prior.quietSent);
	activity.leafId = branch.at(-1)?.id;
	return activity;
}

function digestHook(hook: HookResult | undefined): string | undefined {
	if (!hook || hook.state === "clear" && !hook.text) return undefined;
	const reason = hook.state === "unknown" ? hook.reason : "";
	return createHash("sha256").update(JSON.stringify([hook.state, reason, hook.text ?? ""])).digest("hex");
}

function reminderDue(previous: Reminder | undefined, at: number, period: number): boolean {
	if (!previous) return true;
	const windows = REMINDER_DELAYS[Math.min(previous.sends - 1, REMINDER_DELAYS.length - 1)]!;
	return at - previous.at >= windows * period;
}

interface ReportRow {
	agent: AgentSnapshot;
	state: "stalled" | "quiet (Launch unverified)" | "active" | "open" | "settled";
	delta?: number;
}

interface PeriodicReport {
	at: number;
	rows: Map<string, ReportRow>;
	hookDigest?: string;
	registryUnavailable?: boolean;
}

function buildReport(
	snapshots: readonly AgentSnapshot[] | undefined,
	work: ReadonlyMap<string, SubtreeWork>,
	previous: PeriodicReport,
	hook: HookResult | undefined,
	now: number,
	config: WatchConfig,
): { report: PeriodicReport; notable: boolean } {
	const hookDigest = digestHook(hook);
	const hookChanged = hookDigest !== previous.hookDigest;
	if (!snapshots) {
		return { report: { ...previous, hookDigest, registryUnavailable: true }, notable: hookChanged || !previous.registryUnavailable };
	}
	let notable = hookChanged || !!previous.registryUnavailable || snapshots.length !== previous.rows.size;
	const rows = new Map<string, ReportRow>();
	for (const agent of snapshots) {
		const old = previous.rows.get(agent.key);
		const status = work.get(agent.key);
		const stalled = status && isStalled(agent, status, now, config);
		const state = stalled ? status?.launchCoverageUnknown ? "quiet (Launch unverified)" : "stalled"
			: !agent.running ? "settled" : status?.active ? "active" : "open";
		const previousRequests = old?.agent.requests ?? 0;
		const delta = agent.requests === undefined || agent.countedSince === undefined || agent.countedSince > previous.at || agent.requests < previousRequests
			? undefined : agent.requests - previousRequests;
		notable ||= !old || delta !== undefined && delta > 0
			|| agent.lastRequestAt !== old.agent.lastRequestAt || agent.contextTokens !== old.agent.contextTokens
			|| agent.parentId !== old.agent.parentId || state !== old.state;
		rows.set(agent.key, { agent, state, delta });
	}
	return { report: { at: now, rows, hookDigest }, notable };
}

function formatReport(report: PeriodicReport, at: number, hook: HookResult | undefined): string {
	const lines = [`[agent-watch] Periodic report (${formatTime(at)}); Δ = completed requests since the previous available sample:`];
	if (report.registryUnavailable) lines.push("- Agent registry unavailable; subagent coverage unknown.");
	else if (report.rows.size === 0) lines.push("- No live subagents.");
	if (!report.registryUnavailable) for (const { agent, state, delta } of report.rows.values()) {
		const last = agent.lastRequestAt === undefined ? "—" : formatTime(agent.lastRequestAt);
		const age = agent.running && !agent.requesting ? `${Math.max(0, Math.floor((report.at - agent.lastActivityAt) / 60_000))}m` : "—";
		const evidence = agent.jobEvidence;
		const jobAge = evidence?.startedAt !== undefined && Number.isFinite(evidence.startedAt)
			? `; job age ${Math.max(0, Math.floor((at - evidence.startedAt) / 60_000))}m` : "";
		const outputAge = evidence?.outputAt !== undefined && Number.isFinite(evidence.outputAt)
			? `; last output ${Math.max(0, Math.floor((at - evidence.outputAt) / 60_000))}m ago` : "";
		lines.push(`- ${agent.id} ← ${agent.parentId}: Δ${delta ?? "?"}; last ${last}; idle ${age}; ctx ${agent.contextTokens === undefined ? "?" : formatTokens(agent.contextTokens)}; ${state}${jobAge}${outputAge}.`);
	}
	if (hook) lines.push(formatHook(hook));
	return lines.join("\n");
}

interface WatchRun {
	ctx: WatchContext;
	sessionId?: string;
	controller: AbortController;
	timer?: unknown;
	ticking: boolean;
	period: number;
	dueAt: number;
	report: PeriodicReport;
	work: Map<string, SubtreeWork>;
	main: MainActivity;
	reminders: Map<string, Reminder>;
	recovered: boolean;
}

interface WatchSample {
	snapshots: AgentSnapshot[];
	observed: AgentSnapshot[];
	possibleLaunch: Map<AgentSnapshot, SessionLike>;
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

interface Subscription extends AgentIdentity {
	session: SessionLike;
	sessionFile: string | null;
	off?: () => void;
	/** Counts conversational assistant completion events, not cache warm or compaction requests. */
	requests: number;
	countedSince: number;
	bootstrapLatestAt?: number;
	lastRequestAt?: number;
	context?: UsageReading;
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
	let shakes: ShakeRecord[] = [];
	let run: WatchRun | undefined;
	let sent = 0;
	let loggedShakes = 0;

	const reportProblem = (problem: string, ctx: WatchContext | undefined) => {
		if (reportedProblems.has(problem)) return;
		reportedProblems.add(problem);
		try {
			ctx?.ui?.notify(`agent-watch: ${problem}`, "warning");
		} catch {
			// A closing UI cannot be allowed to throw out of a callback.
		}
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
			.catch(error => reportProblem(`cannot write the shake log (${String(error)})`, run?.ctx));
	};

	/** A shake that will never get its "after" reading: log it as such. */
	const abandon = (key: string, why: string): void => {
		const pending = pendingShakes.get(key);
		if (!pending) return;
		pendingShakes.delete(key);
		const { bound: _bound, ...shake } = pending;
		logShake({ ...shake, unresolved: why });
	};

	const listenerFor = (identity: AgentIdentity, subscription: Subscription) => (event: unknown): void => {
		try {
			if (fieldOf(event, "type") === "message_end") {
				const message = fieldOf(event, "message") as MessageLike | undefined;
				if (message?.role !== "assistant") return;
				const at = message.timestamp;
				if (at !== undefined && subscription.bootstrapLatestAt !== undefined && at <= subscription.bootstrapLatestAt) return;
				subscription.requests++;
				if (at !== undefined) subscription.lastRequestAt = Math.max(subscription.lastRequestAt ?? 0, at);
				const tokens = tokensOf(message);
				if (tokens > 0) subscription.context = { tokens, at };
				return;
			}
			const outcome = classifyCompaction(event);
			if (!outcome) return;
			const { session } = subscription;
			abandon(identity.key, "compacted again before its next request");
			const at = now();
			if (outcome.kind === "shake") {
				const before = latestReading(messagesOf(session));
				pendingShakes.set(identity.key, {
					...identity,
					model: modelOf(session),
					ownThreshold: ownThresholdOf(session, subscription.sessionFile),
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
	const syncSubscriptions = (refs: readonly AgentRefLike[], boundary: number, at: number): AgentSnapshot[] => {
		const live = new Set<string>();
		for (const ref of refs) {
			if (ref.kind !== "sub" || !ref.session) continue;
			const identity = identityOf(ref);
			live.add(identity.key);
			const current = subscriptions.get(identity.key);
			if (current?.session === ref.session) continue;
			current?.off?.();
			const subscription: Subscription = { ...identity, session: ref.session, sessionFile: ref.sessionFile, requests: 0, countedSince: at };
			try {
				if (ref.session.subscribe) {
					const messages = messagesOf(ref.session);
					for (let i = messages.length - 1; i >= 0; i--) {
						const message = messages[i];
						if (message?.role !== "assistant" || typeof message.timestamp !== "number") continue;
						subscription.bootstrapLatestAt ??= message.timestamp;
						if (message.timestamp <= boundary) break;
						subscription.requests++;
					}
					if (ref.createdAt >= boundary) subscription.countedSince = boundary;
					const off = ref.session.subscribe(listenerFor(identity, subscription));
					if (typeof off === "function") subscription.off = off;
				}
			} catch {
				reportProblem(`cannot subscribe to ${identity.id}; its request count and compactions are unavailable`, run?.ctx);
			}
			subscriptions.set(identity.key, subscription);
		}
		const departed: AgentSnapshot[] = [];
		for (const [key, subscription] of subscriptions) {
			if (live.has(key)) continue;
			subscription.off?.();
			subscriptions.delete(key);
			const { id, parentId, lastRequestAt } = subscription;
			if (lastRequestAt !== undefined) departed.push({ key, id, parentId, lastRequestAt, lastActivityAt: lastRequestAt, createdAt: lastRequestAt, running: false, requesting: false });
		}
		return departed;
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

	const sample = (state: WatchRun, at: number, config: WatchConfig, includeJobEvidence = false): WatchSample => {
		const registry = deps.registry();
		const refs = registry.list();
		const departed = syncSubscriptions(refs, state.report.at, at);
		const snapshots: AgentSnapshot[] = [];
		const possibleLaunch = new Map<AgentSnapshot, SessionLike>();
		let knownOwners: Map<string, JobEvidence> | undefined;
		let checkedManager = false;
		for (const ref of refs) {
			if (ref.kind !== "sub" || !ref.session) continue;
			const agent = snapshotOf(ref, registry.isRunning(ref));
			if (!agent) continue;
			const sub = subscriptions.get(agent.key);
			if (sub) {
				if (sub.off) {
					agent.requests = sub.requests;
					agent.countedSince = sub.countedSince;
				}
				if (sub.lastRequestAt !== undefined) agent.lastRequestAt = Math.max(agent.lastRequestAt ?? 0, sub.lastRequestAt);
				sub.lastRequestAt = agent.lastRequestAt;
				agent.lastActivityAt = Math.max(agent.lastActivityAt, agent.lastRequestAt ?? 0);
				if (agent.contextTokens !== undefined && (agent.contextAt ?? 0) >= (sub.context?.at ?? 0)) {
					sub.context = { tokens: agent.contextTokens, at: agent.contextAt };
				}
				agent.contextTokens = sub.context?.tokens ?? agent.contextTokens;
			}
			const quiet = config.idleMinutes > 0 && at - agent.lastActivityAt >= config.idleMinutes * 60_000;
			if (agent.running && !agent.requesting && (quiet || includeJobEvidence)) {
				if (!checkedManager) {
					checkedManager = true;
					knownOwners = liveJobOwners(refs.find(ref => ref.kind === "main" && ref.id === state.ctx.agent?.id));
				}
				if (knownOwners) {
					agent.jobEvidence = knownOwners.get(agent.id);
					agent.liveJob = agent.jobEvidence !== undefined;
				} else if (quiet) {
					probeJob(ref.session, agent);
				}
				// An owned launch is itself a pending wake on 19.3.0. Missing mirror data is not a negative.
				if (quiet && deps.listLaunchServices && agent.pendingWake !== false && !agent.liveJob) possibleLaunch.set(agent, ref.session);
			}
			snapshots.push(agent);
		}
		// Include a descendant's last request even if it completed and detached between samples.
		const observed = departed.length ? snapshots.concat(departed) : snapshots;
		state.work = subtreeWork(observed, at, state.work);
		return { snapshots, observed, possibleLaunch };
	};

	const verifyLaunch = async (sampled: WatchSample, state: WatchRun, at: number): Promise<void> => {
		const query = deps.listLaunchServices;
		if (!query || sampled.possibleLaunch.size === 0) return;
		const owners = new Map<string, AgentSnapshot>();
		const cwds = new Set<string>();
		let changed = false;
		for (const [agent, session] of sampled.possibleLaunch) {
			const work = state.work.get(agent.key);
			if (!work || work.active) continue;
			try {
				const owner = session.sessionManager?.getSessionId();
				const cwd = session.sessionManager?.getCwd();
				if (owner && cwd && isAbsolute(cwd)) {
					owners.set(owner, agent);
					cwds.add(cwd);
					continue;
				}
			} catch {
				// A disappearing worker may no longer reveal its actual session identity.
			}
			agent.launchCoverageUnknown = true;
			changed = true;
		}
		if (owners.size > 0) {
			try {
				const units = await query(cwds, state.ctx, state.controller.signal);
				if (!units) throw new Error("Launch service snapshot unavailable");
				for (const unit of units) {
					const agent = unit.owner ? owners.get(unit.owner) : undefined;
					if (!agent || agent.liveJob || unit.kind !== "proc"
						|| (unit.state !== "running" && unit.state !== "ready" && unit.state !== "starting")
						|| (unit.policy.hold !== "leases" && unit.policy.hold !== "persist")
						|| !hasLivePid(unit.pids)) continue;
					agent.liveJob = true;
					agent.jobEvidence = { startedAt: unit.startedAt };
					changed = true;
				}
			} catch {
				for (const agent of owners.values()) if (!agent.liveJob) agent.launchCoverageUnknown = true;
				changed = true;
			}
		}
		if (changed) state.work = subtreeWork(sampled.observed, at, state.work);
	};

	const current = (state: WatchRun) => run === state && state.sessionId === state.ctx.sessionManager.getSessionId?.();

	const tick = async (state: WatchRun): Promise<void> => {
		if (run !== state || state.ticking) return;
		state.ticking = true;
		const { ctx, controller } = state;
		try {
			if (!current(state)) return;
			const { config } = await loadConfig(ctx);
			if (!current(state)) return;
			const period = config.reportMinutes * 60_000;
			if (period !== state.period) {
				state.period = period;
				state.dueAt = period > 0 ? state.report.at + period : Infinity;
			}
			const due = now() >= state.dueAt;
			let hook: HookResult | undefined;
			if (due && deps.loadUserHookSettings && deps.runHook) {
				try {
					const executable = resolveAuthorizedHook(await deps.loadUserHookSettings(), ctx.cwd);
					if (!current(state)) return;
					if (executable) hook = await deps.runHook(executable, ctx, controller.signal);
				} catch {
					hook = { state: "unknown", reason: "cannot read or use the user-authorized hook configuration" };
				}
				if (!current(state)) return;
			}
			const at = now();
			// Compare report slots, not the variable time taken by a hook or broker check.
			const reminderAt = due ? state.dueAt + Math.floor((at - state.dueAt) / period) * period : at;
			let snapshots: AgentSnapshot[] | undefined;
			try {
				const sampled = sample(state, at, config, due);
				if (sampled.possibleLaunch.size > 0) await verifyLaunch(sampled, state, at);
				if (!current(state)) return;
				snapshots = sampled.snapshots;
				shakes.push(...resolveShakes());
			} catch {
				reportProblem("could not complete a registry check; monitoring will retry", ctx);
			}
			const alerts = evaluate(snapshots ?? [], at, config, seen, { shakes, summaries }, state.work);
			const periodic = due ? buildReport(snapshots, state.work, state.report, hook, at, config) : undefined;
			const content: string[] = [];
			const dueReminders = new Set<string>();
			const newAlertKeys = new Set(alerts.map(alert => alert.key));
			if (snapshots) {
				const activeStalls = new Set<string>();
				for (const agent of snapshots) {
					const work = state.work.get(agent.key);
					if (!work || !isStalled(agent, work, at, config)) continue;
					const key = `idle|${agent.key}|${work.at}`;
					activeStalls.add(key);
					if (work.launchCoverageUnknown || work.jobCoverageUnknown) continue;
					const previous = state.reminders.get(key);
					if (newAlertKeys.has(key) || (periodic && reminderDue(previous, reminderAt, period))) {
						dueReminders.add(key);
					}
				}
				for (const key of state.reminders.keys()) {
					if (key.startsWith("idle|") && !activeStalls.has(key)) {
						state.reminders.delete(key);
						state.recovered = true;
					}
				}
			}
			if (alerts.length > 0) content.push(formatAlerts(alerts, config));
			let quietPulse = false;
			if (periodic) {
				const hookKey = hook?.state === "flag" ? `hook|${periodic.report.hookDigest}` : undefined;
				for (const key of state.reminders.keys()) if (key.startsWith("hook|") && key !== hookKey) state.reminders.delete(key);
				const showHook = hookKey === undefined || reminderDue(state.reminders.get(hookKey), reminderAt, period);
				if (hookKey !== undefined && showHook) dueReminders.add(hookKey);
				if (periodic.notable || state.recovered || alerts.length > 0 || dueReminders.size > 0) {
					content.push(formatReport(periodic.report, at, showHook ? hook : undefined));
				} else {
					try {
						const leafId = ctx.sessionManager.getLeafId?.();
						if (!leafId || leafId !== state.main.leafId) state.main = readMainActivity(ctx.sessionManager.getBranch(), state.main);
						const { realAt, quietSent } = state.main;
						quietPulse = realAt !== undefined && at >= realAt && at - realAt <= QUIET_MAX_MS && quietSent < QUIET_WINDOWS;
					} catch {
						// No transcript evidence: fail closed on quiet maintenance, not on normal notices.
					}
					if (quietPulse) content.push("[agent-watch] Quiet check: no new activity or flags due; no action needed.");
				}
			}
			if (content.length > 0) {
				const reminders = new Map(state.reminders);
				for (const key of dueReminders) {
					const sends = Math.min(REMINDER_DELAYS.length, (reminders.get(key)?.sends ?? 0) + 1);
					reminders.set(key, { key, at: reminderAt, sends });
				}
				const quietSent = state.main.quietSent + Number(quietPulse);
				const realAt = state.main.realAt;
				const details: NotificationDetails = {
					version: 2, alerts: alerts.map(recordOf),
					watch: {
						quiet: realAt === undefined ? undefined : { realAt, sent: quietSent },
						reminders: [...reminders.values()],
						hookDigest: periodic ? periodic.report.hookDigest : state.report.hookDigest,
					},
				};
				pi.sendMessage(
					{ customType: CUSTOM_TYPE, content: content.join("\n\n"), display: true, details, attribution: "agent" },
					{ deliverAs: "aside", triggerTurn: true },
				);
				state.reminders = reminders;
				state.main.quietSent = quietSent;
				for (const alert of alerts) seen.add(alert.key);
				sent += alerts.length;
			}
			summaries = [];
			shakes = [];
			if (periodic) {
				state.recovered = false;
				state.report = periodic.report;
				state.dueAt = reminderAt + period;
			}
		} catch {
			reportProblem("could not complete a watch check; monitoring will retry", ctx);
		} finally {
			state.ticking = false;
		}
	};

	const stop = (): void => {
		if (!run) return;
		const previous = run;
		run = undefined;
		previous.controller.abort();
		if (previous.timer !== undefined) previous.ctx.clearTimer(previous.timer);
	};

	const arm = async (_event: unknown, ctx: WatchContext): Promise<void> => {
		if (ctx.agent?.kind !== "main") return;
		const previous = run;
		stop();
		const at = now();
		const state: WatchRun = {
			ctx, sessionId: ctx.sessionManager.getSessionId?.(), controller: new AbortController(), ticking: false,
			period: 0, dueAt: Infinity, report: { at, rows: new Map() }, work: new Map(),
			main: { quietSent: 0 }, reminders: new Map(), recovered: false,
		};
		run = state;
		let branch: readonly BranchEntryLike[] = [];
		try {
			branch = ctx.sessionManager.getBranch();
		} catch {
			reportProblem("could not restore the transcript watch state", ctx);
		}
		restoreSeen(branch, seen);
		state.main = readMainActivity(branch, state.main);
		const realAt = state.main.realAt;
		if (realAt !== undefined) {
			// A rebranch can omit receipts after its fork point; those wakes have still been spent.
			if (previous?.main.realAt === realAt) state.main.quietSent = Math.max(state.main.quietSent, previous.main.quietSent);
			let entries: readonly BranchEntryLike[] | undefined;
			try {
				entries = ctx.sessionManager.getEntries?.();
			} catch {
				// The selected branch still supplies its own receipts.
			}
			for (const entry of entries ?? []) {
				if (entry.type !== "custom_message" || entry.customType !== CUSTOM_TYPE) continue;
				const quiet = (entry.details as Partial<NotificationDetails> | undefined)?.watch?.quiet;
				if (quiet?.realAt === realAt && Number.isInteger(quiet.sent)) {
					state.main.quietSent = Math.max(state.main.quietSent, Math.min(QUIET_WINDOWS, quiet.sent));
				}
			}
		}
		let receipt: WatchReceipt | undefined;
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i]!;
			if (entry.type !== "custom_message" || entry.customType !== CUSTOM_TYPE) continue;
			const saved = (entry.details as Partial<NotificationDetails> | undefined)?.watch;
			if (!Array.isArray(saved?.reminders)) continue;
			receipt = saved;
			for (const reminder of saved.reminders) {
				if (typeof reminder?.key === "string" && Number.isFinite(reminder.at) && Number.isInteger(reminder.sends) && reminder.sends > 0) {
					state.reminders.set(reminder.key, reminder);
				}
			}
			break;
		}
		const { config } = await loadConfig(ctx);
		if (!current(state)) return;
		state.period = config.reportMinutes * 60_000;
		if (state.period > 0) state.dueAt = at + state.period;
		try {
			const { snapshots } = sample(state, at, config);
			state.report = buildReport(snapshots, state.work, state.report, undefined, at, config).report;
		} catch {
			reportProblem("could not read the initial registry; monitoring will retry", ctx);
		}
		state.report.hookDigest = receipt?.hookDigest;
		state.timer = ctx.setInterval(() => tick(state), tickIntervalMs(config));
	};

	pi.on("session_start", arm);
	pi.on("session_switch", arm);
	pi.on("session_clear", arm);
	pi.on("session_branch", arm);
	pi.on("session_tree", arm);

	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.agent?.kind !== "main") return;
		stop();
		for (const subscription of subscriptions.values()) subscription.off?.();
		subscriptions.clear();
		for (const key of [...pendingShakes.keys()]) abandon(key, "session closed before its next request");
		summaries = [];
		shakes = [];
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
					`agent-watch: handover after shake above ${limit(config.handoverAfterShakeTokens)} (${sources.handoverAfterShakeTokens}), ceiling ${limit(config.ceilingTokens)} (${sources.ceilingTokens}; an agent type with a compaction threshold override uses that, and 80% of it after a shake), idle threshold ${config.idleMinutes > 0 ? `${config.idleMinutes} min` : "off"} (${sources.idleMinutes}), check every ${tickIntervalMs(config) / 1000} s.`,
					`Periodic report ${config.reportMinutes > 0 ? `every ${config.reportMinutes} min` : "off"} (${sources.reportMinutes}); project executables require a user-authorized path and cwd.`,
					`${snapshots.length} live subagent session(s), ${running} running; ${[...subscriptions.values()].filter(s => s.off).length} event subscription(s); ${pendingShakes.size} shake(s) awaiting their next request; ${loggedShakes} shake(s) logged by this process${deps.shakeLogPath ? ` to ${deps.shakeLogPath}` : ""}.`,
					`${sent} alert(s) sent by this process; ${seen.size} alert key(s) known.`,
					run?.timer === undefined ? "Watcher not armed in this session (only the main session runs it)." : "Watcher armed.",
				].join("\n"),
				"info",
			);
		},
	});
}
