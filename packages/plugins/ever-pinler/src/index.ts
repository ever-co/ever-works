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
		'estimate_research',
		'run_research',
		'get_run',
		'create_brief',
		'list_briefs',
		'get_dashboard',
		'compare_answer_cohorts',
		'list_watchlist',
		'prepare_keyword_rank_watch',
		'save_keyword_rank_watch',
		'list_actions',
		'list_audit_history',
		'get_audit_campaign',
		'compare_audit_findings',
		'list_alert_sinks',
		'list_alert_rules',
		'list_research_alerts',
		'list_agency_reports',
		'get_agency_coverage',
		'list_reports',
		'get_report',
		'list_saved_views',
		'get_saved_view',
		'create_saved_view',
		'update_saved_view',
		'list_research_packs',
		'preview_research_pack',
		'apply_research_pack',
		'compare_runs',
		'get_usage'
	] as const;

	async onLoad(): Promise<void> {}
	async onUnload(): Promise<void> {}
}
