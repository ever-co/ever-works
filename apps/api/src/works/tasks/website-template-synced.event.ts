/**
 * The hourly website template sync ({@link WebsiteTemplateSchedulerService})
 * replaced a Work's website repository with a newer template, and read the
 * head of the branch its production site is built from before and after.
 *
 * Emitted only when `SITE_REDEPLOY_AFTER_TEMPLATE_SYNC=true`, for consumers
 * that must act once the website changed: a managed (digest-pinned) site
 * runs the image of its last deploy until it is redeployed
 * (`SiteRebuildService`).
 */
export class WebsiteTemplateSyncedEvent {
    static readonly EVENT_NAME = 'work.website-template.synced';

    constructor(
        readonly workId: string,
        /** The website branch the production site is built from (`template.branch`). */
        readonly branch: string,
        /** Its head before the sync; `null` when it could not be read. */
        readonly headBefore: string | null,
        /** Its head after the sync (and after a content kind's renderer). */
        readonly headAfter: string,
    ) {}
}
