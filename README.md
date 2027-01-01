# omp-agent-watch

An [Oh My Pi](https://github.com/can1357/oh-my-pi) (`omp`) plugin that wakes the main agent when work needs attention without asking a model to poll:

- **Handover due:** a subagent whose context is still above its recovery threshold (80% of its agent type's compaction threshold, else `handoverAfterShakeTokens`, default **280K tokens**) after an automatic shake. Shaking keeps the agent's rules but can no longer make room; this is the moment to hand the work over to a fresh agent on your terms.
- **Summary happened:** a subagent compacted by a summary method (`remote`, `soft`, `handoff`, `snapcompact`). Its standing rules may be lost; it should re-read its brief and checkpoint, or be rotated.
- **Ceiling:** a subagent, at any depth, whose context is above its ceiling by any route, as a backstop. The ceiling is the agent type's own compaction threshold (`task.agentCompactionThresholdOverrides` in Oh My Pi, as applied when the agent was spawned); a type without one uses `ceilingTokens` (default **420K tokens**).
- **Idle or stalled subtree:** a run that has stopped making requests can need attention even when its prompt cache is warm. A live child is a reason to wait only while the subtree shows evidence of useful work. Inspect the checkpoint and any outstanding jobs before reviving or replacing the agent.
- **Periodic report:** a compact status for each live agent, with its parent, requests since the previous report, latest request time, context and idle duration. An optional local project hook can report work that is ready outside the agent tree, even when there are no live agents.

Each alert is sent once: handover and summary alerts once per event, the ceiling alert once per agent, the idle alert once per idle spell. The main agent spends no requests to check; the notification wakes it, or reaches it at its next step, the same way agent messages do. Every automatic shake is also logged to a JSONL file (see [Shake log](#shake-log)).

## How it works

The plugin is an extension that runs in the main session only. It reads Oh My Pi's process-global agent registry, which lists every subagent at any depth, including those running on worker threads. For each live subagent session it keeps one event subscription (`session.subscribe`) that picks out the automatic compaction events, and every check (each minute at the default thresholds) looks at the latest model requests:

- context = `input + cacheRead + cacheWrite` of the latest request that reported usage;
- a **shake** is an `auto_compaction_end` event with `action: "shake"` that committed (not aborted, not skipped, no `errorMessage`). Its event carries no token counts, so the plugin takes *before* from the last request that reported usage when the event fires and *after* from the first request after it, which is the first to see the shaken history;
- a **summary compaction** is an `auto_compaction_end` event that committed a result under another action (`remote`, `snapcompact`, `handoff`, or `context-full`, reported as `soft`), with the `tokensBefore` it carries;
- idle age uses the latest request or start of the current run if later; it does not count a settled agent as stalled. Cache warming and useful progress are different observations. For interpreting a silent tree or an external-work flag, see [What a silent subtree tells Main](docs/periodic-watch.md).

New alerts are batched into one message to the main agent, sent with `pi.sendMessage(..., { deliverAs: "aside", triggerTurn: true })`: an idle main agent starts a turn, a busy one reads it at its next step boundary, and a running `wait` ends. The message is shown in the transcript, for example:

```text
[agent-watch] 4 subagent alerts:
- Handover due: `ScanStream1.ScanImpl` (parent `ScanStream1`) is at 312K tokens after an automatic shake (it was 389K before), still above the 280K recovery threshold. Have it commit and write its checkpoint now, then continue with a fresh agent; model anthropic/claude-opus-5-5; shaken 2026-11-27 13:03Z.
- Summary compaction: `ScanStream1.ScanDocs` (parent `ScanStream1`) was compacted from 371K tokens by a summary (method remote), not by a shake. Its standing rules may be lost: have it re-read its brief and checkpoint, or rotate it; model anthropic/claude-opus-5-5; compacted 2026-11-27 13:05Z.
- Ceiling: `ScanStream1.ScanOld` (parent `ScanStream1`) is at 431K tokens, above the 420K ceiling; model anthropic/claude-opus-5-5; seen 2026-11-27 13:06Z.
- Idle: `ConnStream11` (parent `Main`) has made no model request for at least 52 min (last own request 2026-11-27 12:11Z; threshold 50 min) and is still running; no verified live work; context 312K tokens; model anthropic/claude-opus-5-5. Check its handover, descendants and owned jobs before waking or retiring it.
```

The transcript is the deduplication record: each alert carries its key in the message's `details`, and the watcher restores previously sent keys from the main session branch. There is no separate report-history file.

In a periodic report, a line such as `Build ← Main: Δ3; last 2026-11-30 15:43Z; idle 4m; ctx 152K; open.` means three completed conversational requests in the observed interval. `Δ?` means incomplete coverage, not zero. All report and alert times are UTC. A known cache-warmer failure while a child or gate is doing real work is a cache warning, not a stall. Fresh flags are reported promptly; unchanged flags are reminded less often.

**Cost at the default 50-minute cadence:** before periodic reports, zero scheduled wakes. With work changing in every window, 16–24 hours of activity means about 19–29 scheduled deliveries (at most 29 per rolling day); a delivery to a busy Main is not an extra idle wake. During an otherwise quiet 8-hour night after real Main work, about 9–10 one-line wakes can keep a 1 h cache reusable. A nightly status change uses that window's report, not a second wake. After about 12 quiet windows (~10 h at defaults), the watcher stops warming until real work resumes. Its own reports and Main's replies to them cannot renew the allowance. Later days without work or flags cost zero scheduled wakes. The cap trades a possible cold morning wake after a longer absence for a bound on overnight spend; it is not a cache guarantee.

## Context policy

The plugin is built for this setup: worker agents are shaken automatically at a threshold (350K tokens, `task.agentCompactionThresholdOverrides`), with `compaction.methodOrder` starting with `shake`. A shake replaces old tool outputs by recoverable `local://` references; it makes no summary, so the agent keeps working with its standing rules intact. That makes three situations worth a notification:

1. **Handover due.** The agent was shaken but is still above its recovery threshold (80% of its compaction threshold, else `handoverAfterShakeTokens`, 280K) at its next request: another shake will not bring it back, and Oh My Pi would next fall through to a summary. Hand the work over now, on your terms (commit, checkpoint with a code map, fresh agent).
2. **Summary happened.** A summary method (`remote`, `soft`, `handoff` or `snapcompact`) compacted the agent, so its standing rules may be lost. It should re-read its brief and checkpoint, or be rotated.
3. **Ceiling.** The context is above the agent's ceiling (its compaction threshold, else `ceilingTokens`, 420K) by any route (a backstop that does not depend on the compaction events).

## Shake log

Every automatic shake of a subagent is appended as one JSON line to `shakes-YYYY-MM-DD.jsonl` under `<omp config dir>/plugins/data/omp-agent-watch/` (`~/.omp/plugins/data/omp-agent-watch/`, or under `$PI_CONFIG_DIR` when set). The filename uses the UTC date of the write:

```json
{"time":"2026-11-28T14:03:11.402Z","agent":"ScanStream1.ScanImpl","parent":"ScanStream1","model":"anthropic/claude-opus-5-5","tokensBefore":351204,"tokensAfter":208977,"freed":142227}
```

`time` is when the shake ended, `tokensBefore` and `tokensAfter` are the context figures described above, and `freed` is their difference. An agent that made no further request is logged with `tokensAfter` and `freed` set to `null` and an `unresolved` reason. The first write each UTC day removes daily files outside the last 30 UTC dates. With no writes the files stay in place but do not grow. **One-time upgrade cleanup:** after migrating the last v0.2.0 session, delete `shakes.jsonl` in this directory (`rm -f -- ~/.omp/plugins/data/omp-agent-watch/shakes.jsonl` at the default location). No current consumer needs it; do not delete the dated shards. A write failure does not stop the alerts.

Quick look at the gain:

```bash
jq -s 'map(select(.freed != null)) | {shakes: length, median_freed: (map(.freed) | sort | .[length/2|floor])}' ~/.omp/plugins/data/omp-agent-watch/shakes-????-??-??.jsonl
```

## Installation

For the periodic watch and project hook, use the reviewed local checkout at user scope:

```bash
omp plugin link .
```

For the earlier alert-only release instead:

```bash
omp plugin install 'github:slvnlrt/omp-agent-watch#v0.2.0'
```

A newly installed extension loads when an `omp` session starts or is resumed; restart running sessions to pick it up. Check that it is active with the `/agent-watch` command, which prints the thresholds in force, where each comes from, and the subagents it sees.

To turn it off without uninstalling: `omp plugin disable omp-agent-watch` (and `enable` to turn it back on). Remove it with `omp plugin uninstall omp-agent-watch`.

## Configuration

| Setting | Default | Meaning | Environment fallback |
| --- | --- | --- | --- |
| `handoverAfterShakeTokens` | `280000` | A subagent whose context, at its first request after an automatic shake, is still **above** this many tokens raises the *Handover due* alert. Match it to Oh My Pi's recovery band (80% of the compaction threshold: 280K for the 350K worker threshold). An agent type with an entry in `task.agentCompactionThresholdOverrides` uses 80% of that entry instead. `0` disables the alert for all. | `OMP_AGENT_WATCH_HANDOVER_AFTER_SHAKE_TOKENS` |
| `ceilingTokens` | `420000` | Context size, in tokens, **above** which a subagent raises the one-time *Ceiling* alert, whatever way it got there. An agent type with an entry in Oh My Pi's `task.agentCompactionThresholdOverrides` uses that threshold instead. `0` disables the alert for all. | `OMP_AGENT_WATCH_CEILING_TOKENS` |
| `idleMinutes` | `50` | Minutes without a request that make an open run eligible for an idle warning. A child doing real work is not itself a stall. `0` disables idle alerts. | `OMP_AGENT_WATCH_IDLE_MINUTES` |
| `reportMinutes` | `50` | Period between report decisions (minutes). Includes bounded one-line warming after real Main work and reminders for outstanding flags. `0` disables periodic reports and the hook, not immediate alerts. | `OMP_AGENT_WATCH_REPORT_MINUTES` |
| `reportHook` | off | Absolute path to a trusted executable; no shell, arguments or project override. Runs only for the matching `reportHookCwd`. | none (user setting only) |
| `reportHookCwd` | unset | Absolute working directory of the session in which that executable is authorized. Set together with `reportHook` in the user plugin settings. | none (user setting only) |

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

For numeric settings, precedence is project override, user setting, environment variable, default. The timer checks settings repeatedly; an invalid numeric value is ignored with a warning.

The *Summary compaction* alert has no switch of its own: it is sent for every summary compaction of a subagent.

### Optional project check

After reviewing the executable and integrating it in a trusted checkout, authorize it **at user scope**, for that project only. For example:

```bash
omp plugin config set omp-agent-watch reportHook /opt/argos/tools/watch_hook.py
omp plugin config set omp-agent-watch reportHookCwd /opt/argos
```

Both settings are read from the user's plugin lockfile, not from `.omp/plugin-overrides.json`. The working directory and executable are a trust boundary: anyone able to replace that executable or its imports can run code with the OMP user's privileges. Keep the executable noninteractive and use stable, concise stdout. The watcher runs it without a shell; `0` reports status, `1` reports a flag, and any other exit, execution error, timeout (30 s) or stdout overflow (16 KiB) means coverage is unknown. The output is project data, not an instruction to take action. Setting `reportMinutes` to `0` disables periodic reports and the hook without disabling immediate alerts.

## Limits

- Only subagents of the `omp` process that runs the plugin are watched, which is every subagent of that main session. Other `omp` processes need the plugin too (it is loaded wherever it is installed).
- An immediate alert is sampled at the next check (nominally within one minute at defaults). Project observations are sampled at the report cadence, not on every GitHub or filesystem change. Sleeping hosts, suspended processes and deferred message delivery can add delay.
- The context figure comes from the latest request; a subagent that compacts below the ceiling still had its one ceiling alert, and is not alerted again for it. Handover and summary alerts are per event, not per agent.
- A shake carries no token counts in its event, so the figures come from the model requests around it: *before* is the last request before the shake, *after* is the first request after it, which also includes what that turn added. A shake whose agent never makes another request (it ended, was killed, or was compacted again first) is logged with `tokensAfter: null` and a reason, and raises no handover alert.
- A shake that could not bring the context under Oh My Pi's recovery band, so that Oh My Pi went on to the next method, is not logged as a shake (its end event reports failure); the method that follows is reported on its own (a summary raises the summary alert).
- Alerts about compactions that happened while the plugin was not running (before the session started or resumed) are not sent.
- If `omp` stops between sending an alert and saving it in the transcript, that alert may be sent again after the restart.
- Subagents that are parked or killed are not watched; they make no requests until revived. A revived subagent starts a new idle spell.
- Worker-thread mirrors do not expose the in-process session's cache-warmer status; the absence of that field is not evidence that a cache refresh failed.
- The compaction events are followed through `session.subscribe`, which Oh My Pi's in-process sessions and worker-thread mirrors expose, but which is not part of its documented extension API; the event shapes (`auto_compaction_end`, its `action`, `result`, `skipped`, `errorMessage`) were read from `omp` 19.2.1 and are covered by unit fixtures, not by a live shake. If a subagent session offers no `subscribe`, its shakes and summaries are not reported (the ceiling and idle alerts still work); `/agent-watch` shows how many event subscriptions are active.
- The entry point uses OMP's exported `AgentRegistry`. Per-project numeric settings use `@oh-my-pi/pi-coding-agent/extensibility/plugins`; hook authorization uses only the user plugin lockfile located through OMP's profile-aware path helper. A moved internal API can reduce coverage. On OMP 19.3.0 a disposable RPC session loaded the plugin and executed a user-authorized hook without a model turn; this is not a guarantee for future host versions.

## Development

Requires Node.js 23.6 or newer (tests run TypeScript directly).

```bash
npm ci
npm test
npm run typecheck
```

The watcher uses structural views of OMP's registry and session events so its timer, policy and notification tests can run without a provider account. `src/index.ts` binds the host; the diagnostic log writes ordinary JSONL files.

## Releases

**Unreleased (local branch):** periodic agent reports, subtree progress checks, optional project hooks and bounded retention for new shake logs. Use the reviewed checkout for these features; the `v0.2.0` release below predates them.

GitHub tags are the distribution channel. **0.2.0**: the fixed 500K context alert is replaced by three alerts that follow the context policy (handover due after a shake, summary compaction, hard ceiling); every automatic shake is logged to a JSONL file. The `contextThresholdTokens` setting is gone; use `ceilingTokens` and `handoverAfterShakeTokens`. **0.1.1**: a run paused on live children or owned jobs is no longer reported as idle (its prompt cache is kept warm by Oh My Pi); a paused run whose warmer stopped still is, with the reason. **0.1.0**: first release (context and idle alerts, `/agent-watch` status command).

## Licence

MIT, see [LICENSE](LICENSE).
