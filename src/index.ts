/**
 * omp-agent-watch: Oh My Pi extension entry point.
 *
 * Runs only in the main session. Every check reads the process-global agent
 * registry, which lists every subagent at any depth (worker-thread subagents
 * through their main-thread mirrors), and sends one batched notification to
 * the main agent when something crosses a threshold.
 */
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent";
import { createAgentWatch, PLUGIN_NAME, type RegistryLike, type WatchApi } from "./watch.ts";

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
	});
}
