import type { IPlugin } from '../plugin.interface.js';

/** An MCP research provider exposes the intersection of its declared tools and live server discovery. */
export interface IResearchProviderPlugin extends IPlugin {
	readonly researchTools: readonly string[];
}

export function isResearchProviderPlugin(plugin: IPlugin): plugin is IResearchProviderPlugin {
	return (
		plugin.capabilities.includes('search-research') &&
		'researchTools' in plugin &&
		Array.isArray(plugin.researchTools)
	);
}
