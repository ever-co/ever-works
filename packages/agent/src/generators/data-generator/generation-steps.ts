/**
 * What the website step's gate reads from a successful data step
 * (`DataGeneratorService.initialize`): structural, so a caller can pass the
 * result as it is.
 */
export interface WebsiteStepInput {
    /** The data repository held items before this run. */
    hasExistingItems?: boolean;
    /** A content kind's site copy (`site.yml`) was written this run. */
    siteContentWritten?: boolean;
    stats?: { newItemsCount?: number } | null;
}

/**
 * Whether a generation run goes on to the website step after its data step:
 * when the data repository has items to publish (it had some before the run,
 * or the run added some), or when a content kind wrote its site copy. A
 * landing page writes copy and no items, so its copy, not an item count, is
 * what calls for the website.
 *
 * The one rule for both orchestrators: `WorkGenerationService` (in process)
 * and the Trigger.dev generation worker.
 */
export function shouldRunWebsiteStep(result: WebsiteStepInput): boolean {
    return (
        result.hasExistingItems === true ||
        (result.stats?.newItemsCount ?? 0) > 0 ||
        result.siteContentWritten === true
    );
}
