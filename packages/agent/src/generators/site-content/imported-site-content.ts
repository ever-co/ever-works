import type { ItemData } from '@ever-works/contracts';
import type { DataRepository } from '../data-generator/data-repository';
import { SITE_CONTENT_FILE } from '../data-generator/data-repository';
import { isSiteContentProfile, resolveGenerationProfile } from './generation-profile';
import { SITE_CONTENT_VERSION, type SiteContent } from './site-content.types';

/**
 * A stored site copy the `web` template renderer accepts: an object of the
 * current version with a name. Anything else is treated as no copy at all.
 */
export function isRenderableSiteContent(value: unknown): value is SiteContent {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const site = value as Partial<SiteContent>;
    return site.version === SITE_CONTENT_VERSION && typeof site.name === 'string';
}

/** What a `data_repo` import or sync copies from its source data repository. */
export interface ImportedDataRepositoryContent {
    /** The source's items (a blog's posts, a website's pages, a directory's items). */
    items: ItemData[];
    /** The source's `site.yml`, for a content-kind Work; null for every other Work. */
    siteContent: Record<string, unknown> | null;
}

interface WarnLogger {
    warn(message: string): void;
}

/**
 * Read what a `data_repo` import (or a sync from its source) copies into a
 * Work of this kind.
 *
 * A directory, awesome-repo or store Work copies the items only, as before:
 * a source without a `data/` folder still fails the read.
 *
 * A content-kind Work (blog, website, landing page, knowledge base) also
 * copies the source's `site.yml`, so its website shows its own name and copy
 * on its first run instead of the template's sample. Its items may be none
 * (a landing page has no `data/` folder at all). A `site.yml` that does not
 * parse, or is not a site copy the renderer accepts, is left behind with a
 * warning: copied, it would count as the Work's copy and no run would replace
 * it; left behind, the Work's next run writes a fresh one.
 */
export async function readImportedDataRepositoryContent(
    source: DataRepository,
    workKind: string | null | undefined,
    logger: WarnLogger,
): Promise<ImportedDataRepositoryContent> {
    if (!isSiteContentProfile(resolveGenerationProfile(workKind))) {
        return { items: (await source.getItems()) as ItemData[], siteContent: null };
    }

    const items = (await source.getItems().catch((error: NodeJS.ErrnoException) => {
        if (error?.code === 'ENOENT') return [];
        throw error;
    })) as ItemData[];

    let site: unknown;
    try {
        site = await source.getSiteContent();
    } catch (error) {
        logger.warn(
            `${SITE_CONTENT_FILE} of the source repository cannot be read, so it is not copied; ` +
                `the Work's next run writes a fresh copy: ${
                    error instanceof Error ? error.message : String(error)
                }`,
        );
        return { items, siteContent: null };
    }
    if (site === null || site === undefined) {
        return { items, siteContent: null };
    }
    if (!isRenderableSiteContent(site)) {
        logger.warn(
            `${SITE_CONTENT_FILE} of the source repository is not a version ${SITE_CONTENT_VERSION} ` +
                `site copy with a name, so it is not copied; the Work's next run writes a fresh copy.`,
        );
        return { items, siteContent: null };
    }
    return { items, siteContent: site as unknown as Record<string, unknown> };
}
