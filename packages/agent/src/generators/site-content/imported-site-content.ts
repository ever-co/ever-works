import type { ItemData } from '@ever-works/contracts';
import type { DataRepository } from '../data-generator/data-repository';
import { SITE_CONTENT_FILE } from '../data-generator/data-repository';
import { isSiteContentProfile, resolveGenerationProfile } from './generation-profile';
import { buildSiteContent } from './site-content.normalize';
import { siteCopySchema, type SiteCopyInput } from './site-content.schemas';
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

/**
 * A stored copy read back as the generator's copy input. Testimonials and
 * plans may be absent or empty (a knowledge base has neither); every other
 * section must be there, as a generated copy has it.
 */
const importedCopySchema = siteCopySchema.extend({
    testimonials: siteCopySchema.shape.testimonials.nullish().catch(null),
    plans: siteCopySchema.shape.plans.nullish().catch(null),
});

/**
 * The copy of another data repository's `site.yml`, rebuilt for a Work of
 * this profile exactly as a generated copy is (`buildSiteContent`): the
 * text is kept (clipped), while every link, the navigation, the footer and
 * the feature icons come from the Work kind's own layout. So a copy written
 * for another kind gets this kind's links, and no link or icon of an
 * untrusted source reaches the website. `null` when it is not a whole copy.
 */
export function rebuildImportedSiteContent(
    site: SiteContent,
    profile: Parameters<typeof buildSiteContent>[0],
    fallbackName: string,
): SiteContent | null {
    const stored = site as unknown as Record<string, unknown>;
    const pricing =
        stored.pricing && typeof stored.pricing === 'object'
            ? (stored.pricing as Record<string, unknown>)
            : null;
    const parsed = importedCopySchema.safeParse({
        ...stored,
        // Stored as `pricing.plans`; the copy input calls the section `plans`.
        plans: pricing
            ? {
                  eyebrow: pricing.eyebrow,
                  title: pricing.title,
                  subtitle: pricing.subtitle,
                  items: pricing.plans,
              }
            : null,
    });
    if (!parsed.success) {
        return null;
    }
    return buildSiteContent(profile, parsed.data as SiteCopyInput, fallbackName);
}

/** What a `data_repo` import or sync copies from its source data repository. */
export interface ImportedDataRepositoryContent {
    /** The source's items (a blog's posts, a website's pages, a directory's items). */
    items: ItemData[];
    /** The source's `site.yml` rebuilt for the Work, for a content-kind Work; null for every other Work. */
    siteContent: SiteContent | null;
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
 * copies the source's `site.yml`, rebuilt for its kind
 * ({@link rebuildImportedSiteContent}), so its website shows its own name and
 * copy on its first run instead of the template's sample. Its items may be
 * none (a landing page has no `data/` folder at all). A `site.yml` that does
 * not parse, is of another version or is not a whole copy is left behind with
 * a warning: copied, it would count as the Work's copy and no run would
 * replace it; left behind, the Work's next run writes a fresh one.
 */
export async function readImportedDataRepositoryContent(
    source: DataRepository,
    work: { kind?: string | null; name: string },
    logger: WarnLogger,
): Promise<ImportedDataRepositoryContent> {
    const profile = resolveGenerationProfile(work.kind);
    if (!isSiteContentProfile(profile)) {
        return { items: (await source.getItems()) as ItemData[], siteContent: null };
    }

    const items = (await source.getItems().catch((error: NodeJS.ErrnoException) => {
        if (error?.code === 'ENOENT') return [];
        throw error;
    })) as ItemData[];

    const leftBehind = (reason: string): ImportedDataRepositoryContent => {
        logger.warn(
            `${SITE_CONTENT_FILE} of the source repository ${reason}, so it is not copied; ` +
                `the Work's next run writes a fresh copy.`,
        );
        return { items, siteContent: null };
    };

    let site: unknown;
    try {
        site = await source.getSiteContent();
    } catch (error) {
        return leftBehind(
            `cannot be read (${error instanceof Error ? error.message : String(error)})`,
        );
    }
    if (site === null || site === undefined) {
        return { items, siteContent: null };
    }
    if (!isRenderableSiteContent(site)) {
        return leftBehind(`is not a version ${SITE_CONTENT_VERSION} site copy with a name`);
    }
    const rebuilt = rebuildImportedSiteContent(site, profile, work.name);
    if (!rebuilt) {
        return leftBehind('is not a whole site copy (a home-page section is missing or malformed)');
    }
    return { items, siteContent: rebuilt };
}
