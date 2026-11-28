# Keeping a paused subagent's prompt cache warm: feasibility

Date: 2026-11-28. OMP 19.2.1 (`/root/.local/bin/omp`, sha256 `e8b937f9bf023baa…`). Model checked: `anthropic/claude-opus-5-5`, Anthropic OAuth, `providers.cacheRetention: long` (`~/.omp/agent/config.yml:3`), all other warming settings at their defaults (`providers.cacheWarming: idle`, `providers.cacheWarmingStrategy: auto`).

## Summary

1. A **paused** orchestrator (turn ended, children or background jobs still running) is already kept warm by OMP 19.2.1 itself, with no extension. Its run stays open, so the warmer stays in its `streaming` phase and refreshes the 1 h entry every 54 min. Session logs show it working: `AgentP1Stream` woke after 111 min on a hit (`cacheRead` 156 411, `cacheWrite` 2 933) after two `cache-warm` refreshes.
2. A **settled** agent (no running child, job or queued delivery; the run went `idle`) is not warmed at all. For a task subagent the warmer stops with "agent run settled" before any timer or decision exists. The same holds for the main agent: the `idle` mode stops at once for 1 h entries.
3. `cache_warming_decision` does **not** fire for a settled agent. It fires only when a refresh timer expires, and no timer exists in either case. So forcing `warm` from an extension cannot reach a settled agent. It also cannot force `warm` when the warmer reports no `method`.
4. No documented hook or setting lifts the task-subagent cap: it is hard-coded to `"streaming"` in the task executor.
5. A workaround exists inside the extension API: `ctx.setInterval` plus `ctx.runEphemeralTurn` in the subagent's own session. It is unverified (needs a short spike) and sits outside the warmer's accounting.
6. Warming is cheap relative to a cold wake. At 150K a refresh costs about $0.03 and a cold wake costs about $1.17 more than a hit. The break-even is about 39 refreshes (about 35 h), independent of context size.
7. Recommendation: do nothing for paused orchestrators; fix the idle alert in `omp-agent-watch` so it stops crying wolf on them; file the upstream request in section 7 for settled agents.

## 1. Sources and how to cite them

The installed OMP is a Bun-compiled binary. Its TypeScript is embedded as bundled chunks (`/$bunfs/root/chunks/...`), not present on disk. Line numbers below refer to this reproducible extraction:

```bash
strings -n 6 /root/.local/bin/omp > /tmp/omp-strings.txt   # 1 510 181 lines for 19.2.1
```

Source module names come from the `// packages/...` header comments embedded in each chunk. Line numbers are for that extraction, not for the upstream repository, so they shift between releases. Bundled identifiers are minified (`b$e` is the warmer class, `Ut` is the wake-source scan); I give the role next to each.

Documentation cited by `omp://` path and line.

## 2. Facts: how warming works

### 2.1 Settings and documented behaviour

| Fact | Source |
| --- | --- |
| `providers.cacheWarming` default `idle`. "task subagents never warm past `streaming`". `idle` refreshes "until 30 minutes after the last real request, so it covers only cache lifetimes shorter than that window (…not 1h entries such as OAuth subscriber sessions)". | `omp://settings.md:1099` |
| Strategy `auto`/`keepalive`/`compact`; compaction bridging only for prompts at or above `providers.cacheWarmingCompactTokens` (150 000) or the percent threshold (60 %). | `omp://settings.md:1100-1102` |
| `cache_warming_decision` event: payload `method`, `warmCost`, `missCost`, `compactCost`, `spentCost`, `continuationProbability`, `action`. "Return `{ action }` to override… an override the warmer cannot carry out (`"warm"` without a `method`, …) leaves the decision standing." "The main agent loop warms in any mode and task subagents up to `streaming`." | `omp://extensions.md:652` |
| RPC `set_cache_warming` sets `providers.cacheWarming` for the session only. Events `cache_warming_start`/`cache_warming_end` exist. | `omp://rpc.md:204-217`, `1012-1065` |
| Idle maintenance (recap, idle compaction) starts only if the owner calls `session.enableIdleMaintenance`; "the interactive TUI does, SDK, RPC and print sessions do not". Idle compaction waits until nothing can wake the session. | `omp://sdk.md:281-283` |
| Changelog 19.0.0: SDK `createAgentSession.cacheWarming` is a mode cap; "the lower of this value and `providers.cacheWarming` applies". "task subagents now keep prompt caches warm during long tool calls when streaming warming is enabled". | embedded changelog, extraction lines 1499461, 1499483 |

### 2.2 Source: warmer (`packages/coding-agent/src/session/cache-warmer.ts`, header at extraction line 732162)

| Fact | Where |
| --- | --- |
| Constants: idle window `C = 30 * 60000`; minimum benefit `u = 0.05` USD; idle continuation probability `P = 0.15`; extension decision timeout `k = 2000` ms; bridge lead `v = 60000`. | 732167-732173 |
| Refresh delay is 90 % of the tier lifetime minus 10 s: `g$e(ms) = floor(min(ms*0.9, ms-1e4))`. For the 1 h tier: 3 240 s = **54 min**. | 732179-732184 |
| The mode actually used is `min(providers.cacheWarming, cap)`, with the order `off < streaming < idle`. | `nht`, 732164-732166; call site 843373 (`getMode: () => nht(h4.get(c), Qm)`) |
| The cap `Qm` is `e.cacheWarming ?? "idle"` (`packages/coding-agent/src/sdk.ts`, `createAgentSession`). The task executor (`packages/coding-agent/src/task/executor.ts`) passes the literal `cacheWarming: "streaming"` when it creates a subagent session. There is no setting behind it. | 843369, 835670 |
| `onAgentSettled()`: in `streaming` mode it calls `#t("agent run settled")`, which clears the timer and aborts the controller. In `idle` mode it sets `phase = "idle"` and runs `#g`. | 732411-732421 |
| `#g(e)` (idle-window check) returns a stop reason when `startedAt + 30 min` has passed or when `nextWarmAt > startedAt + 30 min`. For the 1 h tier `nextWarmAt` is now + 54 min, so it always stops with "cache entry outlives the 30-minute idle window". | 732444-732451 |
| `#o(e)` (scheduling): in the idle phase a stop reason from `#g` ends warming and **no timer is set**; otherwise it sets `e.timer = setTimeout(#W, nextWarmAt - now)`. | 732465-732487 |
| `#W(e)` is the only caller of the extension hook (`#x`). It runs when a timer expires. | 732521-732536, 732489 |
| `#x`: the extension override is dropped if `o === "warm" && e.method === undefined`, if `o === "compact"` and compaction is not available now, or if the handler takes longer than 2 s. A thrown error keeps the warmer's own action. | 732489-732519 (`warm` guard at 732512) |
| `#v(e)` (refresh method): `undefined` when the request is not replayable, otherwise `prewarm` (Anthropic first-party, `max_tokens: 0`) or `replay` (1-token replay). `replayable` comes from `IZt`: for `anthropic-messages` it is false when reasoning is on and the model is not adaptive-thinking. | 732714-732719, `IZt` 732217 |
| `#h(e, t)` economics: `warmCost` = cache read of the prompt (plus billed output for a replay); `missCost = max(0, cacheWrite(tier) - cacheRead)`; `continuationProbability` is 1 while streaming and 0.15 while idle; `expectedSavings = p * missCost - warmCost`. | 732749-732775 |
| `#O` (decision): in `streaming`, `warm` while `spentCost + warmCost <= min(missCost, compactCost)`; `compact` only if compaction is cheaper by $0.05 and the compaction conditions hold; otherwise `stop`. In `idle`, `warm` only if a method exists and `expectedSavings >= $0.05`. | 732778-732799 |
| A refresh that misses the cache or fails ends warming until the next real request. A `prewarm` rejected with HTTP 400 falls back to `replay` for the session. | `#A` 732571-732629 |

### 2.3 Source: when does a subagent "settle"? (`packages/coding-agent/src/session/agent-session.ts`)

| Fact | Where |
| --- | --- |
| The warmer's `onAgentSettled` is wired to the run-state listener and fires only on the transition to `"idle"`. | 824464-824468 |
| The run state goes `running` in `#xi()` and `idle` only in `#go()`. | 826879-826883, 826946-826953 |
| `#Ia()` (end-of-run check): if the last assistant message has no tool call and stalled waiters exist, it pauses; if `#Ut()` (wake sources) is non-empty it calls `#ps(..., true)` = `agent_pause` with `awaitingAsyncWork: true` and **does not** call `#go()`. Only when no wake source remains does it settle. | 826913-826945 |
| `#Ut()` wake sources: running background jobs owned by the agent (delivery not suppressed), pending job deliveries, running child subagents (`parentId === this`, `kind === "sub"`, not blocked-on by `awaits`), and deliverable queued messages (yield queue, IRC wakeable, deferred). | 825401-825430 |

So a *paused* orchestrator stays in run state `running` and the warmer keeps its `streaming` timer, which the existing delay logic reschedules after each hit (`#A`, end: `this.#o(e)` on a hit). A *settled* one goes `idle` and the warmer stops.

### 2.4 Source: the extension hook (`packages/coding-agent/src/extensibility/extensions/runner.ts`)

| Fact | Where |
| --- | --- |
| `emitCacheWarmingDecision(e)` iterates the extensions' `cache_warming_decision` handlers; the last handler returning an `action` wins. | 707427-707444 |
| The warmer's `decide` callback is `wt.emitCacheWarmingDecision`, built in `createAgentSession`, so it exists in every session that has a warmer (main and subagents). | 843374 |
| The event payload has no `phase` field (it carries `method`, `warmCost`, `missCost`, `compactCost`, `spentCost`, `continuationProbability`, `action`). | 732525-732535 |
| `ctx.runEphemeralTurn` (the `/btw` side-turn pipeline) and `ctx.setInterval`/`setTimeout` are available to extensions; managed timers are cleared at `session_shutdown`. | `runner.ts` 707978-707996, 707157; `omp://extensions.md:467-491, 519-540` |
| Extension factories are rebound to every subagent session (`ctx.agent.kind === "sub"`). | `omp://extensions.md:462` area (`agent` field description) |

## 3. Does a warming decision fire for a settled subagent?

**No.** Walk through both modes at the moment the agent settles:

- Task subagent (cap `streaming`): `onAgentSettled()` stops warming directly (732413-732416). No timer, no `#W`, no `emitCacheWarmingDecision`.
- Main agent in `idle` mode with 1 h entries: `#g` reports "cache entry outlives the 30-minute idle window" because `delayMs` (54 min) is at least `C` (30 min). `#t(reason)` ends warming. Again no timer and no decision.
- The hook can only fire while the agent is still `running` (streaming phase) or, in `idle` mode, for a tier whose refresh lands inside the 30-minute window, which means the 5 min tier.

For a paused orchestrator the hook **does** fire, once per refresh (about every 54 min). It adds nothing, because the warmer already chose `warm` there (see section 4). The only useful override would be `stop`, `compact` suppression, or forcing `warm` past the spend cap (about 35 h at the first refresh price; see section 5).

An extension cannot override the mode cap, so it cannot turn a task subagent from `streaming` to `idle`.

## 4. Evidence from session logs (this host, 2026-11-26 to 2026-11-28)

Session files: `~/.omp/agent/sessions/--opt-argos--/2026-10-23T12-11-11-…/`. A `model_usage` record with `purpose: "cache-warm"` is a refresh.

Paused orchestrator on 19.2.1, `AgentP1Stream.jsonl` (lines 239-248):

| Time (UTC) | Record | Usage |
| --- | --- | --- |
| 13:03:26 | last real request before the pause | context about 156K |
| 13:57:19 | `cache-warm` (prewarm, `stopReason: length`, output 0) | `cacheRead` 156 411, cost $0.0313, `hit: true` |
| 14:51:20 | `cache-warm` | `cacheRead` 156 411, cost $0.0313, `hit: true` |
| 14:54:36 | wake by a child result (111 min after the last request) | `cacheRead` 156 411, `cacheWrite` 2 933, total cost $0.062 |

For comparison, a cold re-write of a comparable context in the same file (line 150, a different cause): `cacheWrite` 124 566, cost $0.9965.

Across all subagent files from the last 10 days: 13 refreshes, 12 hits and one miss (6 hits on 19.2.1, 6 hits and 1 miss on 19.0.0).

Wake gaps of at least 59 min between consecutive assistant messages, Anthropic subagents, context at least 80K (per file; `warms_in_gap` counts refreshes in the gap):

| Agent | Gap | Context | `cacheRead` / `cacheWrite` | Refreshes in gap | Reading |
| --- | --- | --- | --- | --- | --- |
| `AgentP1Stream` (orchestrator) | 111 min | 159K | 156 411 / 2 933 | 2 | hot |
| `ConnStream7`, `ConnStream9`, `ConnStream10`, `ConnStream11`, `ScanStream1` (orchestrators) | 59-77 min | 106K-300K | read about equals context | 1 each | hot |
| `ConnStream11.LabFix25` (worker) | 113 min | 108K | 7 754 / 99 807 | 0 | cold: settled worker woken by a message |
| `AuditStream4.LDepWorker`, `AuditStream4.LDepReview` (workers) | 55-60 min | 145K-228K | read about 5K / write about 140-222K | 0 | cold: settled workers |
| `CIShepherd-5`, `CIShepherd-7`, `GraphBaseNote` | 53-76 min | 87K-146K | mostly cold | 0 | cold (settled) |
| Main session (`2026-10-23…jsonl`) | 60-669 min | 90K-570K | mostly `cacheRead` 0 | 0 | cold: settled main agent, idle mode cannot cover 1 h entries |

Reading: every paused orchestrator that had at least one refresh in its gap woke hot. The cold wakes are settled agents and the main agent, which is what sections 2 and 3 predict.

Unexplained: `R1Stream5` (2026-11-25, 51 min, 406K, `cacheRead` 0) woke cold before the first 54-minute refresh could fire. The run predates 19.2.1 and the message timestamps measure response end, not request start, so the cause is unconfirmed (possible context change or a request that started earlier). Not used in the conclusions.

## 5. Economics (Opus 5.5, catalog prices)

Catalog entry (`~/.omp/agent/models.db`, `model_cache`, provider `anthropic`, id `claude-opus-5-5`): input $4/M, output $20/M, `cacheRead` $0.20/M, `cacheWrite` $5/M, `promptCache` short 300 s, long 3 600 s, context window 1 000 000. A 1 h write is billed at 2x input = **$8/M** (confirmed by the logged cost: 124 566 tokens cost $0.9965). The warmer's `missCost` uses the tier price (`x()` at 732250). All figures below are API-equivalent dollars; a subscription session is quota-metered rather than dollar-metered [INFERENCE: weighting by tokens likely follows the same ratios].

Per event, context $P$ tokens:

| | 150K | 400K |
| --- | --- | --- |
| Refresh (prewarm = cache read) $0.2\,P$/M | $0.030 | $0.080 |
| Cold wake: 1 h re-write $8\,P$/M | $1.20 | $3.20 |
| Cold wake extra over a hit ($7.8\,P$/M) = `missCost` | $1.17 | $3.12 |
| Ratio cold extra : refresh | 39 : 1 | 39 : 1 |

Refresh interval is 54 min, so a wait of $W$ hours needs $\lfloor 60W/54\rfloor$ refreshes:

| Wait | Refreshes | Warm cost at 150K | Warm cost at 400K | Cold extra at 150K / 400K |
| --- | --- | --- | --- | --- |
| 1.5 h | 1 | $0.03 | $0.08 | $1.17 / $3.12 |
| 2 h | 2 | $0.06 | $0.16 | $1.17 / $3.12 |
| 4 h | 4 | $0.12 | $0.32 | $1.17 / $3.12 |
| 8 h | 8 | $0.24 | $0.64 | $1.17 / $3.12 |
| 24 h | 26 | $0.78 | $2.08 | $1.17 / $3.12 |
| 35 h (break-even) | 39 | $1.17 | $3.12 | $1.17 / $3.12 |

Observations:

- Break-even is $\text{missCost}/\text{warmCost} = 7.8/0.2 = 39$ refreshes, about 35 h, independent of context size. It is also the harness's own spend cap for a streaming-phase warmer: `spentCost + warmCost <= missCost` (732778-732799).
- For an agent that will be woken at an unknown time, warming one window (54 min) pays if the probability of a wake in that window exceeds $0.2/7.8 = 2.6\,\%$.
- A paused orchestrator has a wake probability near 1 (each running child will report), so warming is strictly cheaper than one cold wake for any realistic child duration (under 35 h).
- Wakes happen several times per orchestrator lifetime, and a wake after a hit also re-arms the 1 h clock. Savings multiply with the number of long pauses.
- Extension keepalive through `runEphemeralTurn` would cost about the same as a prewarm, plus a small write for the added side-turn tail and at least one output token ($20/M): roughly $0.001-0.005 on top of $0.03 at 150K [INFERENCE; to be measured in the spike].

## 6. Options

| # | Option | Reaches | Verdict |
| --- | --- | --- | --- |
| A | Do nothing: rely on the harness streaming warmer. | Paused orchestrators with a running child, job or queued delivery. | **Already works** (section 4). No change needed. |
| B | Extension returning `warm` from `cache_warming_decision`. | Only agents that are still `running` and have a refresh timer. | Not useful: the warmer already warms them. Can add `stop`, or defeat bridge compaction (see note below). Cannot reach settled agents (section 3). Cannot override the mode cap. |
| C | Set `providers.cacheWarmingStrategy: keepalive`. | Paused orchestrators at or above 150K tokens. | Optional guard. With `auto` the warmer may bridge by compaction when it is at least $0.05 cheaper than letting the entry expire and `compaction.methodOrder` has `remote` or `handoff` first. No compaction was seen in the logs, so this is a latent risk, not an observed one. `keepalive` never compacts. |
| D | In-subagent extension: `ctx.setInterval` at about 54 min that calls `ctx.runEphemeralTurn({ promptText, maxTokens: small })`, reset on every real request, stopped at `session_shutdown` and after a spend cap. | Settled subagents and the main agent. | **Possible, unverified.** Needs a spike (below). Side effects: not recorded as `purpose: "cache-warm"`, not in `cache_warming_start/end` events, bypasses the warmer's spend accounting, adds an uncached tail each time. The docs say omitting `tools: false` preserves the tool catalog for cache reuse. |
| E | Keep the run open artificially, for example with a background job, so the warmer stays in `streaming`. | Settled subagents. | Rejected: it makes a finished agent look alive to its parent (`#Ut()` counts owned running jobs and children), breaks wait and result semantics, and relies on undocumented behaviour. |
| F | `compaction.idleEnabled` (idle compaction just before the 1 h entry would expire). | Main (TUI) session only; subagents never call `enableIdleMaintenance`. | Reduces what a cold wake re-reads, not warming. Lossy summary; default off; thresholds `compaction.idleThresholdTokens` 200K. Not a substitute for warming. |
| G | Operational rule: do not wake a settled large-context agent after about 1 h; spawn a fresh agent with a short brief (already in the `agent-handover` and `agent-wake-once` memories). | Settled agents. | Free and already the policy. |

Note on B and bridge compaction: in the streaming phase at or above `providers.cacheWarmingCompactTokens` the warmer may choose `compact` over `warm`. An extension could veto this by returning `warm`, but `#x` drops `warm` when `method` is undefined and ignores the veto if the harness cannot refresh safely. Option C is the plain way to ban compaction.

### Spike for option D (not run; no code changes were allowed)

1. In a throwaway session with an Opus 5.5 conversation of at least 20K tokens (cheap), wait for the real request to finish. Call `ctx.runEphemeralTurn({ promptText: ".", tools: undefined, maxTokens: 1 })` from a `setTimeout` at 5 s and read `onUsage`: expected `cacheRead` close to the context size and `cacheWrite` of a few tokens. If `cacheRead` is 0, the side-turn prefix differs from the real one and option D is dead.
2. Check that Opus 5.5 accepts `maxTokens: 1` through this path (the docs say a requested cap disables optional budget thinking and that models requiring budget thinking reject it).
3. Verify TTL extension: real request at T0, side turn at T0+54 min, real request at T0+75 min must read the cache (a hit proves the side turn refreshed the 1 h entry). This costs about 80 min of wall time and a few cents.
4. Verify that a settled (not disposed) subagent keeps its extension timers: `clearManagedTimers` runs at `session_shutdown` (707157); whether subagent sessions are disposed after they yield is [INFERENCE: not confirmed here]. Evidence for persistence: settled workers are woken by later messages in the logs.

## 7. Upstream feature request (draft)

**Title:** Let task subagents and idle sessions keep 1 h prompt-cache entries warm until their next wake.

**Problem.** Orchestrator subagents often wait 1-4 h for their children. While paused (children running) OMP already refreshes their entry every 54 min, which works well. Once the run settles, warming stops: task subagents are hard-capped to `streaming` (the cap is a literal in the task executor), and the `idle` mode cannot cover entries whose refresh delay (54 min) exceeds its fixed 30-minute window, so Anthropic OAuth 1 h entries are never warmed while idle. A settled 150K-400K context agent then pays about $1.2-$3.2 to re-write its prompt when it is woken at 1-3 h, against about $0.03-$0.08 per refresh. The `cache_warming_decision` hook cannot repair this because it never fires on those stop paths, and it cannot lift a mode cap.

**Proposal (minimal, two settings and one hook change).**

1. `task.cacheWarming` (`off`/`streaming`/`idle`, default `streaming`): the cap passed to subagent sessions instead of the literal `"streaming"`.
2. `providers.cacheWarmingIdleMinutes` (default 30): replace the fixed 30-minute idle window. Allow a value of `auto` that sets the window to the cheaper of the tier lifetime times N refreshes and the spend cap the warmer already computes (`spentCost + warmCost <= missCost`, about 39 refreshes at the 1 h tier price). Document the cost per hour.
3. Fire `cache_warming_decision` before the two silent stop paths ("agent run settled", "idle window"), add `phase` ("streaming" or "idle") to the event payload, and honour an override of `stop` with `warm` there by scheduling the next timer. This lets an extension implement a per-agent policy, for example warm orchestrators and not leaf workers.

**Why not a plain "always warm".** The cap and the cost estimate exist already; the request only exposes the two constants that make 1 h entries unreachable, and lets a policy extension decide per agent.

**Acceptance.** With `task.cacheWarming: idle` and `providers.cacheWarmingIdleMinutes: auto`, a settled Opus subagent at 150K produces `cache_warming_start/end` pairs with `phase: "idle"` every 54 min, each a hit, and a message after 2 h reads the cache. Total spend per agent stays under the logged `missCost`.

## 8. Recommendation

Status 2026-11-28: recommendation 2 is implemented in 0.1.1. The idle alert now ignores a run with a pending wake (`session.hasPendingWake`, available on in-process sessions and worker-thread mirrors) unless `session.cacheWarmingStatus` (in-process only) shows the warmer stopped, in which case the alert carries the reason. README line 6 is rewritten accordingly.

1. **Paused orchestrators: no action needed.** The harness refreshes them every 54 min inside a cap of about 35 h. The logs show hot wakes at 59-111 min. Do not build an extension for this case.
2. **Stop the idle alert from crying wolf on them.** `omp-agent-watch` alerts at 50 min of no model request for any open-run agent, and says a wake after that is uncached. For a paused orchestrator the refresh lands at 54 min, so the alert is premature and the claim in `README.md` line 6 (a paused run re-reads uncached) is wrong on 19.2.1. Suggested change: for in-process subagents read `session.cacheWarmingStatus` (getter at 827029) and `session.promptCacheEntry` (827031, `touchedAt`, `tier`, `ttlMs`) and alert only when no refresh is scheduled and the entry will expire, or the last refresh missed. Whether the registry mirror for worker-thread subagents exposes those getters is [INFERENCE: not checked].
3. **Settled agents and Main:** keep the operational rule (do not revive a settled large-context agent after about 1 h; hand over to a fresh one). That is the cheapest policy, because a settled agent that is never woken costs nothing today.
4. **File the upstream request in section 7.** It is the only change that makes settled agents warmable with a supported, accounted path (events, cost, `cache-warm` records).
5. **Optional, if settled workers must stay warm now:** run the spike in section 6 (about 80 min, a few cents). If the side turn hits the cache and refreshes the TTL, write a small in-subagent extension with a hard spend cap and a per-agent allow list. Until then, do not ship it.
6. **Optional guard for orchestrators at or above 150K:** set `providers.cacheWarmingStrategy: keepalive` if unattended compaction of an orchestrator's context is unwelcome.
