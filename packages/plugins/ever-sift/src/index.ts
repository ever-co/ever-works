import type { IResearchProviderPlugin } from '@ever-works/plugin';

export default class EverSiftPlugin implements IResearchProviderPlugin {
	readonly id = 'ever-sift';
	readonly name = 'Ever Sift';
	readonly version = '1.0.0';
	readonly category = 'data-source';
	readonly capabilities = ['search-research'] as const;
	readonly settingsSchema = { type: 'object', properties: {} } as const;
	readonly researchTools = [
		'list_projects',
		'list_providers',
		'list_runs',
		'run_research',
		'get_run',
		'create_brief'
	] as const;

	async onLoad(): Promise<void> {}
	async onUnload(): Promise<void> {}
}
