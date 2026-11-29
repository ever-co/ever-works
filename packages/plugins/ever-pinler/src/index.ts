import type { IResearchProviderPlugin } from '@ever-works/plugin';

export default class EverPinlerPlugin implements IResearchProviderPlugin {
	readonly id = 'ever-pinler';
	readonly name = 'Ever Pinler';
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
		'create_brief',
		'list_briefs',
		'get_dashboard',
		'compare_answer_cohorts',
		'list_watchlist',
		'list_actions',
		'compare_runs',
		'get_usage'
	] as const;

	async onLoad(): Promise<void> {}
	async onUnload(): Promise<void> {}
}
