# omp-agent-watch

An [Oh My Pi](https://github.com/can1357/oh-my-pi) (`omp`) plugin that tells the main agent, without it having to ask, when one of its subagents needs attention:

- **Context:** a subagent, at any depth, whose context passes a threshold (default **500K tokens**). Models degrade and get expensive on very large contexts; this is the moment to hand the work over to a fresh agent.
- **Idle:** a subagent whose run is open but which has made no model request for a set time (default **50 minutes**) while nothing is keeping it going: no live child, no owned background job, no queued delivery, no running tool. Such an agent will not resume by itself, and waking it later, after the provider prompt cache has expired (Anthropic's long cache lasts about one hour after the last request), re-reads its whole context uncached. A run that is **paused** with live children or owned jobs is not idle: Oh My Pi's own cache warmer refreshes its prompt cache about every 54 minutes (Oh My Pi 19.x, Anthropic 1 h entries), so a wake after several hours still hits the cache. The one exception is reported: a paused run whose warmer is known to have stopped (a refresh missed the cache, warming is off for the model, the spend cap was reached) is alerted as idle, with the reason.

Each alert is sent once: once per agent for the context threshold, once per idle spell for idleness. The main agent spends no requests to check; the notification wakes it, or reaches it at its next step, the same way agent messages do.

## How it works

The plugin is an extension that runs in the main session only. Every check (each minute at the default thresholds) reads Oh My Pi's process-global agent registry, which lists every subagent at any depth, including those running on worker threads, and for each live subagent looks at its latest model request:

- context = `input + cacheRead + cacheWrite` of the latest request that reported usage;
- idle time = now minus the start of the latest request (or of the current run, if the agent was revived since), counted only while the agent's run is still open (`running` in the registry), no response is streaming, and the session reports no pending wake (`hasPendingWake`: a live child, an owned job, a queued delivery or a running tool). When the session also exposes `cacheWarmingStatus` (in-process sessions; worker-thread mirrors do not), a paused run whose warmer is `inactive` for a reason other than bridging the wait by compaction counts as idle again. A subagent that delivered its result is not idle; it is finished.

New alerts are batched into one message to the main agent, sent with `pi.sendMessage(..., { deliverAs: "aside", triggerTurn: true })`: an idle main agent starts a turn, a busy one reads it at its next step boundary, and a running `wait` ends. The message is shown in the transcript, for example:

```text
[agent-watch] 2 subagent alerts:
- Context: `ScanStream1.ScanImpl` (parent `ScanStream1`) is at 512K tokens, past the 500K threshold; model anthropic/claude-opus-5-5; seen 2026-11-27 14:03 UTC+01:00.
- Idle: `ConnStream11` (parent `Main`) has made no model request for 52 min (last request 2026-11-27 13:11 UTC+01:00; threshold 50 min) and is still running; context 312K tokens; model anthropic/claude-opus-5-5.
```

The notifications themselves are the deduplication record: each carries its alert keys in its `details`, and the plugin rebuilds the set of sent alerts from the main session's transcript when the session starts or is resumed. Nothing else is written to disk; the record lives and dies with the session file.

## Installation

Install the tagged release at user scope (available in every project):

```bash
omp plugin install 'github:slvnlrt/omp-agent-watch#v0.1.1'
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
| `contextThresholdTokens` | `500000` | Context size, in tokens, that triggers the one-time context alert for a subagent. `0` disables context alerts. | `OMP_AGENT_WATCH_CONTEXT_TOKENS` |
| `idleMinutes` | `50` | Minutes without a model request, while the subagent's run is open and nothing live keeps it going (see above), that trigger an idle alert. `0` disables idle alerts. | `OMP_AGENT_WATCH_IDLE_MINUTES` |

```bash
omp plugin config set omp-agent-watch contextThresholdTokens 400000
omp plugin config set omp-agent-watch idleMinutes 45
omp plugin config list omp-agent-watch
```

A project can override them in `<project>/.omp/plugin-overrides.json`:

```json
{ "settings": { "omp-agent-watch": { "idleMinutes": 30 } } }
```

Precedence: project override, then the user setting, then the environment variable, then the default. Settings are re-read at every check, so a change applies within a minute without a restart. The check interval is a quarter of `idleMinutes`, between 5 and 60 seconds, fixed when the session starts. An invalid value is ignored with a warning in the session.

## Limits

- Only subagents of the `omp` process that runs the plugin are watched, which is every subagent of that main session. Other `omp` processes need the plugin too (it is loaded wherever it is installed).
- An alert can be late by up to one check interval (one minute at the default thresholds).
- The context figure comes from the latest request; a subagent that compacts below the threshold still had its one alert, and is not alerted again.
- If `omp` stops between sending an alert and saving it in the transcript, that alert may be sent again after the restart.
- Subagents that are parked or killed are not watched; they make no requests until revived. A revived subagent starts a new idle spell.
- A paused run on a worker-thread subagent exposes no warmer status, so it is treated as warmed while it has a pending wake. If its warmer stopped, no idle alert is sent for it until it settles or wakes.
- The plugin uses the agent registry exported by the `@oh-my-pi/pi-coding-agent` package root and reads plugin settings through `@oh-my-pi/pi-coding-agent/extensibility/plugins`. If a future `omp` moves the latter, the plugin warns once and runs on environment values and defaults. Tested with `omp` 19.2.1.

## Development

Requires Node.js 23.6 or newer (tests run TypeScript directly).

```bash
npm ci
npm test
npm run typecheck
```

`src/watch.ts` holds all the logic and has no runtime import from the host, so the tests drive it with plain fakes; `src/index.ts` wires it to the host. `types/omp-host.d.ts` declares the two host imports for the type checker only.

## Releases

GitHub tags are the distribution channel. **0.1.1**: a run paused on live children or owned jobs is no longer reported as idle (its prompt cache is kept warm by Oh My Pi); a paused run whose warmer stopped still is, with the reason. **0.1.0**: first release (context and idle alerts, `/agent-watch` status command).

## Licence

MIT, see [LICENSE](LICENSE).
