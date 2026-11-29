import type { IResearchProviderPlugin } from '@ever-works/plugin';

export default class ExternalSeoPlugin implements IResearchProviderPlugin {
	readonly id = 'external-seo';
	readonly name = 'External SEO Research';
	readonly version = '1.0.0';
	readonly category = 'data-source';
	readonly capabilities = ['search-research'] as const;
	readonly settingsSchema = { type: 'object', properties: {} } as const;
	readonly researchTools = [
		'list_projects',
		'research_keywords',
		'get_suggested_keywords',
		'get_domain_keyword_suggestions',
		'get_serp_results',
		'get_domain_overview',
		'get_backlinks_overview',
		'get_backlinks_profile',
		'list_saved_keywords',
		'get_rank_tracker',
		'get_rank_history',
		'estimate_rank_tracker_cost',
		'run_rank_tracker',
		'explore_prompt',
		'research_ai_visibility_prompts',
		'get_ai_visibility_tracker',
		'estimate_ai_visibility_cost',
		'run_ai_visibility_check',
		'get_ai_visibility_run',
		'get_ai_visibility_results',
		'get_ai_visibility_answer',
		'get_ai_visibility_sources',
		'get_keyword_metrics',
		'get_ranked_keywords',
		'find_serp_competitors',
		'run_site_audit',
		'get_audit_status',
		'get_audit_issues',
		'get_audit_pages',
		'get_audit_lighthouse',
		'get_search_console_performance',
		'inspect_urls',
		'get_search_opportunities',
		'get_google_analytics_organic_landing_pages',
		'get_google_analytics_page_performance',
		'get_google_analytics_key_events',
		'get_google_analytics_organic_overview'
	] as const;

	async onLoad(): Promise<void> {}
	async onUnload(): Promise<void> {}
}
