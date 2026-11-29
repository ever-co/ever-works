/** Built-in provider IDs also fit the MCP connection's 16-character source column. */
export const RESEARCH_PROVIDER_IDS = ['ever-pinler', 'external-seo'] as const;
export type ResearchProviderId = (typeof RESEARCH_PROVIDER_IDS)[number];

export function isResearchProviderId(value: unknown): value is ResearchProviderId {
	return RESEARCH_PROVIDER_IDS.some((id) => id === value);
}
