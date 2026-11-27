// Type-check-only declarations of the host values this plugin imports. At run time Oh My Pi resolves these
// specifiers to its own bundled copy; the plugin reads them through the structural types in src/watch.ts.
declare module "@oh-my-pi/pi-coding-agent" {
	export const AgentRegistry: { global(): unknown };
}

declare module "@oh-my-pi/pi-coding-agent/extensibility/plugins" {
	export function getPluginSettings(pluginName: string, cwd: string): Promise<Record<string, unknown>>;
}
