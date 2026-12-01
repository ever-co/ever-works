/**
 * Cache keys shared by {@link SiteRebuildService} and {@link SiteImageWaitService}.
 *
 * One rebuild request per data commit: the last data commit a rebuild was
 * requested for (or that a managed site was redeployed with).
 */
export const siteRebuildLastRequestedKey = (workId: string): string =>
    `site-rebuild:data-sha:${workId}`;

/**
 * Long on purpose: an entry that expires makes the next sync of an unchanged
 * data repository (a landing page's sync never records its HEAD) redeploy it.
 */
export const SITE_REBUILD_LAST_REQUESTED_TTL_MS = 365 * 24 * 60 * 60 * 1000;

/** Kill switch: `SITE_REBUILD_ON_DATA_CHANGE=false` turns automatic rebuilds (and the managed sites' image waits) off. */
export const SITE_REBUILD_ENV = 'SITE_REBUILD_ON_DATA_CHANGE';
