/**
 * omp-agent-watch: Oh My Pi extension entry point.
 *
 * Runs only in the main session. Every check reads the process-global agent
 * registry, which lists every subagent at any depth (worker-thread subagents
 * through their main-thread mirrors), follows each subagent's compaction events,
 * and sends one batched notification to the main agent when something needs attention.
 */
import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent";
import { createAgentWatch, PLUGIN_NAME, type RegistryLike, type WatchApi } from "./watch.ts";

/** `<omp config dir>/plugins/data/omp-agent-watch`: the plugin's data directory (`~/.omp` unless PI_CONFIG_DIR says otherwise). */
const dataDir = join(resolve(homedir(), process.env.PI_CONFIG_DIR || ".omp"), "plugins", "data", PLUGIN_NAME);
const shakeLogPath = join(dataDir, "shakes.jsonl");

export default function agentWatch(pi: WatchApi): void {
	createAgentWatch(pi, {
		registry: () => AgentRegistry.global() as unknown as RegistryLike,
		// Dynamic, not static: this subpath is outside OMP's documented root API, and a static import of a moved
		// internal path stops the whole extension from loading. Here a failure only falls back to env and defaults.
		loadSettings: async cwd => {
			const plugins = await import("@oh-my-pi/pi-coding-agent/extensibility/plugins");
			return plugins.getPluginSettings(PLUGIN_NAME, cwd);
		},
		env: process.env,
		shakeLogPath,
		logShake: async record => {
			await mkdir(dataDir, { recursive: true });
			await appendFile(shakeLogPath, `${JSON.stringify(record)}\n`);
		},
	});
}
