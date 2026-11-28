# omp-agent-watch

An [Oh My Pi](https://github.com/can1357/oh-my-pi) (`omp`) plugin that tells the main agent, without it having to ask, when one of its subagents needs attention:

- **Handover due:** a subagent whose context is still above `handoverAfterShakeTokens` (default **280K tokens**) after an automatic shake. Shaking keeps the agent's rules but can no longer make room; this is the moment to hand the work over to a fresh agent on your terms.
- **Summary happened:** a subagent compacted by a summary method (`remote`, `soft`, `handoff`, `snapcompact`). Its standing rules may be lost; it should re-read its brief and checkpoint, or be rotated.
- **Ceiling:** a subagent, at any depth, whose context is above `ceilingTokens` (default **420K tokens**) by any route, as a backstop.
- **Idle:** a subagent whose run is open but which has made no model request for a set time (default **50 minutes**) while nothing is keeping it going: no live child, no owned background job, no queued delivery, no running tool. Such an agent will not resume by itself, and waking it later, after the provider prompt cache has expired (Anthropic's long cache lasts about one hour after the last request), re-reads its whole context uncached. A run that is **paused** with live children or owned jobs is not idle: Oh My Pi's own cache warmer refreshes its prompt cache about every 54 minutes (Oh My Pi 19.x, Anthropic 1 h entries), so a wake after several hours still hits the cache. The one exception is reported: a paused run whose warmer is known to have stopped (a refresh missed the cache, warming is off for the model, the spend cap was reached) is alerted as idle, with the reason.

Each alert is sent once: handover and summary alerts once per event, the ceiling alert once per agent, the idle alert once per idle spell. The main agent spends no requests to check; the notification wakes it, or reaches it at its next step, the same way agent messages do. Every automatic shake is also logged to a JSONL file (see [Shake log](#shake-log)).

## How it works

The plugin is an extension that runs in the main session only. It reads Oh My Pi's process-global agent registry, which lists every subagent at any depth, including those running on worker threads. For each live subagent session it keeps one event subscription (`session.subscribe`) that picks out the automatic compaction events, and every check (each minute at the default thresholds) looks at the latest model requests:

- context = `input + cacheRead + cacheWrite` of the latest request that reported usage;
- a **shake** is an `auto_compaction_end` event with `action: "shake"` that committed (not aborted, not skipped, no `errorMessage`). Its event carries no token counts, so the plugin takes *before* from the last request that reported usage when the event fires and *after* from the first request after it, which is the first to see the shaken history;
- a **summary compaction** is an `auto_compaction_end` event that committed a result under another action (`remote`, `snapcompact`, `handoff`, or `context-full`, reported as `soft`), with the `tokensBefore` it carries;
- idle time = now minus the start of the latest request (or of the current run, if the agent was revived since), counted only while the agent's run is still open (`running` in the registry), no response is streaming, and the session reports no pending wake (`hasPendingWake`: a live child, an owned job, a queued delivery or a running tool). When the session also exposes `cacheWarmingStatus` (in-process sessions; worker-thread mirrors do not), a paused run whose warmer is `inactive` for a reason other than bridging the wait by compaction counts as idle again. A subagent that delivered its result is not idle; it is finished.

New alerts are batched into one message to the main agent, sent with `pi.sendMessage(..., { deliverAs: "aside", triggerTurn: true })`: an idle main agent starts a turn, a busy one reads it at its next step boundary, and a running `wait` ends. The message is shown in the transcript, for example:

```text
[agent-watch] 4 subagent alerts:
- Handover due: `ScanStream1.ScanImpl` (parent `ScanStream1`) is at 312K tokens after an automatic shake (it was 389K before), still above the 280K recovery threshold. Have it commit and write its checkpoint now, then continue with a fresh agent; model anthropic/claude-opus-5-5; shaken 2026-11-27 14:03 UTC+01:00.
- Summary compaction: `ScanStream1.ScanDocs` (parent `ScanStream1`) was compacted from 371K tokens by a summary (method remote), not by a shake. Its standing rules may be lost: have it re-read its brief and checkpoint, or rotate it; model anthropic/claude-opus-5-5; compacted 2026-11-27 14:05 UTC+01:00.
- Ceiling: `ScanStream1.ScanOld` (parent `ScanStream1`) is at 431K tokens, above the 420K ceiling; model anthropic/claude-opus-5-5; seen 2026-11-27 14:06 UTC+01:00.
- Idle: `ConnStream11` (parent `Main`) has made no model request for 52 min (last request 2026-11-27 13:11 UTC+01:00; threshold 50 min) and is still running; context 312K tokens; model anthropic/claude-opus-5-5.
```

The notifications themselves are the deduplication record: each carries its alert keys in its `details`, and the plugin rebuilds the set of sent alerts from the main session's transcript when the session starts or is resumed. The only other thing written to disk is the shake log (below).

## Context policy

The plugin is built for this setup: worker agents are shaken automatically at a threshold (350K tokens, `task.agentCompactionThresholdOverrides`), with `compaction.methodOrder` starting with `shake`. A shake replaces old tool outputs by recoverable `local://` references; it makes no summary, so the agent keeps working with its standing rules intact. That makes three situations worth a notification:

1. **Handover due.** The agent was shaken but is still above `handoverAfterShakeTokens` (280K) at its next request: another shake will not bring it back, and Oh My Pi would next fall through to a summary. Hand the work over now, on your terms (commit, checkpoint with a code map, fresh agent).
2. **Summary happened.** A summary method (`remote`, `soft`, `handoff` or `snapcompact`) compacted the agent, so its standing rules may be lost. It should re-read its brief and checkpoint, or be rotated.
3. **Ceiling.** The context is above `ceilingTokens` (420K) by any route (a backstop that does not depend on the compaction events).

Idle alerts are unchanged.

## Shake log

Every automatic shake of a subagent is appended as one JSON line to `<omp config dir>/plugins/data/omp-agent-watch/shakes.jsonl` (`~/.omp/plugins/data/omp-agent-watch/shakes.jsonl`, or under `$PI_CONFIG_DIR` when set), so that the real gain of shaking can be measured:

```json
{"time":"2026-11-28T14:03:11.402Z","agent":"ScanStream1.ScanImpl","parent":"ScanStream1","model":"anthropic/claude-opus-5-5","tokensBefore":351204,"tokensAfter":208977,"freed":142227}
```

`time` is when the shake ended, `tokensBefore` and `tokensAfter` are the context figures described above, `freed` is their difference. A shake whose agent made no further request is logged with `tokensAfter` and `freed` set to `null` and an `unresolved` reason. The file is never rotated or pruned by the plugin (one short line per shake); delete or move it whenever you like. A write failure is reported once in the session and does not stop the alerts.

Quick look at the gain:

```bash
jq -s 'map(select(.freed != null)) | {shakes: length, median_freed: (map(.freed) | sort | .[length/2|floor])}' ~/.omp/plugins/data/omp-agent-watch/shakes.jsonl
```

## Installation

Install the tagged release at user scope (available in every project):

```bash
omp plugin install 'github:slvnlrt/omp-agent-watch#v0.2.0'
```

From a local checkout:

```bash
omp plugin link .
```

A newly installed extension loads when an `omp` session starts or is resumed; restart running sessions to pick it up. Check that it is active with the `/agent-watch` command, which prints the thresholds in force, where each comes from, and the subagents it sees.

To turn it off without uninstalling: `omp plugin disable omp-agent-watch` (and `enable` to turn it back on). Remove it with `omp plugin uninstall omp-agent-watch`.

## Configuration

| Setting | Default | Meaning | Environment fallback |
| --- | --- | --- | --- |
| `handoverAfterShakeTokens` | `280000` | A subagent whose context, at its first request after an automatic shake, is still **above** this many tokens raises the *Handover due* alert. Match it to Oh My Pi's recovery band (80% of the compaction threshold: 280K for the 350K worker threshold). `0` disables it. | `OMP_AGENT_WATCH_HANDOVER_AFTER_SHAKE_TOKENS` |
| `ceilingTokens` | `420000` | Context size, in tokens, **above** which a subagent raises the one-time *Ceiling* alert, whatever way it got there. `0` disables it. | `OMP_AGENT_WATCH_CEILING_TOKENS` |
| `idleMinutes` | `50` | Minutes without a model request, while the subagent's run is open and nothing live keeps it going (see above), that trigger an idle alert. `0` disables idle alerts. | `OMP_AGENT_WATCH_IDLE_MINUTES` |

```bash
omp plugin config set omp-agent-watch handoverAfterShakeTokens 260000
omp plugin config set omp-agent-watch ceilingTokens 400000
omp plugin config set omp-agent-watch idleMinutes 45
omp plugin config list omp-agent-watch
```

A project can override them in `<project>/.omp/plugin-overrides.json`:

```json
{ "settings": { "omp-agent-watch": { "idleMinutes": 30 } } }
```

Precedence: project override, then the user setting, then the environment variable, then the default. Settings are re-read at every check, so a change applies within a minute without a restart. The check interval is a quarter of `idleMinutes`, between 5 and 60 seconds, fixed when the session starts. An invalid value is ignored with a warning in the session.

The *Summary compaction* alert has no switch of its own: it is sent for every summary compaction of a subagent.

## Limits

- Only subagents of the `omp` process that runs the plugin are watched, which is every subagent of that main session. Other `omp` processes need the plugin too (it is loaded wherever it is installed).
- An alert can be late by up to one check interval (one minute at the default thresholds).
- The context figure comes from the latest request; a subagent that compacts below the ceiling still had its one ceiling alert, and is not alerted again for it. Handover and summary alerts are per event, not per agent.
- A shake carries no token counts in its event, so the figures come from the model requests around it: *before* is the last request before the shake, *after* is the first request after it, which also includes what that turn added. A shake whose agent never makes another request (it ended, was killed, or was compacted again first) is logged with `tokensAfter: null` and a reason, and raises no handover alert.
- A shake that could not bring the context under Oh My Pi's recovery band, so that Oh My Pi went on to the next method, is not logged as a shake (its end event reports failure); the method that follows is reported on its own (a summary raises the summary alert).
- Alerts about compactions that happened while the plugin was not running (before the session started or resumed) are not sent.
- If `omp` stops between sending an alert and saving it in the transcript, that alert may be sent again after the restart.
- Subagents that are parked or killed are not watched; they make no requests until revived. A revived subagent starts a new idle spell.
- A paused run on a worker-thread subagent exposes no warmer status, so it is treated as warmed while it has a pending wake. If its warmer stopped, no idle alert is sent for it until it settles or wakes.
- The compaction events are followed through `session.subscribe`, which Oh My Pi's in-process sessions and worker-thread mirrors expose, but which is not part of its documented extension API; the event shapes (`auto_compaction_end`, its `action`, `result`, `skipped`, `errorMessage`) were read from `omp` 19.2.1 and are covered by unit fixtures, not by a live shake. If a subagent session offers no `subscribe`, its shakes and summaries are not reported (the ceiling and idle alerts still work); `/agent-watch` shows how many event subscriptions are active.
- The plugin uses the agent registry exported by the `@oh-my-pi/pi-coding-agent` package root and reads plugin settings through `@oh-my-pi/pi-coding-agent/extensibility/plugins`. If a future `omp` moves the latter, the plugin warns once and runs on environment values and defaults. Tested with `omp` 19.2.1.

## Development

Requires Node.js 23.6 or newer (tests run TypeScript directly).

```bash
npm ci
npm test
npm run typecheck
```

`src/watch.ts` holds all the logic and has no runtime import from the host, so the tests drive it with plain fakes (including session event fixtures); `src/index.ts` wires it to the host and writes the shake log. `types/omp-host.d.ts` declares the two host imports for the type checker only.

## Releases

GitHub tags are the distribution channel. **0.2.0**: the fixed 500K context alert is replaced by three alerts that follow the context policy (handover due after a shake, summary compaction, hard ceiling); every automatic shake is logged to a JSONL file. The `contextThresholdTokens` setting is gone; use `ceilingTokens` and `handoverAfterShakeTokens`. **0.1.1**: a run paused on live children or owned jobs is no longer reported as idle (its prompt cache is kept warm by Oh My Pi); a paused run whose warmer stopped still is, with the reason. **0.1.0**: first release (context and idle alerts, `/agent-watch` status command).

## Licence

MIT, see [LICENSE](LICENSE).
