import { createHash } from 'crypto';

/**
 * Cache keys shared by {@link SiteRebuildService} and {@link SiteImageWaitService}.
 *
 * Every key names the Work by a hash of its id, never the id itself: the Work
 * cache invalidation (`deleteUnscopedEntriesLike(workId)`, after every
 * generation) deletes every `cache_entries` row whose key CONTAINS the id.
 */
export const workCacheKeyPart = (workId: string): string =>
    createHash('sha256').update(workId).digest('hex').slice(0, 32);

/**
 * One rebuild request per data commit: the last data commit a rebuild was
 * requested for (or that a managed site was redeployed with). Lost to the
 * invalidation, a landing page (whose sync re-announces its HEAD) was rebuilt
 * again after the next generation.
 */
export const siteRebuildLastRequestedKey = (workId: string): string =>
    `site-rebuild:data-sha:${workCacheKeyPart(workId)}`;

/**
 * The same entry as written before it was keyed by the hash (the raw Work id).
 * Only read, and moved to {@link siteRebuildLastRequestedKey} when found, so an
 * upgrade does not rebuild every live site once.
 */
export const legacySiteRebuildLastRequestedKey = (workId: string): string =>
    `site-rebuild:data-sha:${workId}`;

/** The live deployment whose unknown target was last logged (one log line per deployment). */
export const siteRebuildTargetUnknownLoggedKey = (workId: string): string =>
    `site-rebuild:target-unknown:${workCacheKeyPart(workId)}`;

/**
 * Long on purpose: an entry that expires makes the next sync of an unchanged
 * data repository (a landing page's sync never records its HEAD) redeploy it.
 */
export const SITE_REBUILD_LAST_REQUESTED_TTL_MS = 365 * 24 * 60 * 60 * 1000;

/** Kill switch: `SITE_REBUILD_ON_DATA_CHANGE=false` turns automatic rebuilds (and the managed sites' image waits) off. */
export const SITE_REBUILD_ENV = 'SITE_REBUILD_ON_DATA_CHANGE';

/** `SITE_REBUILD_ON_DATA_CHANGE` is on unless it is `false` (the default is on). */
export const isSiteRebuildOnDataChangeEnabled = (): boolean =>
    (process.env[SITE_REBUILD_ENV] || '').trim().toLowerCase() !== 'false';

/**
 * One redeploy request per website commit: the last website commit (left on
 * the production branch by a template sync) a managed site's redeploy was
 * asked for.
 */
export const siteRebuildLastWebsiteShaKey = (workId: string): string =>
    `site-rebuild:website-sha:${workCacheKeyPart(workId)}`;
