import { normalizeWorkKind } from '@ever-works/contracts';

/**
 * What a generation run produces for a Work, decided by its kind.
 *
 *   - `directory` — the item pipeline (`standard-pipeline` or whichever
 *     pipeline plugin the request names): researched items with categories,
 *     tags and collections, rendered by a directory template. This is what
 *     every kind ran before kind-aware generation, and it stays the answer for
 *     `directory`, `awesome-repo`, the legacy `default` and any kind this build
 *     does not know.
 *   - `blog` — a blog: the site's copy plus written posts. Posts are stored as
 *     the Work's items (the capability registry already calls a blog's items
 *     "posts"), so the Posts tab, counts and update PRs work unchanged.
 *   - `landing-page` — a one-page site: every home-page section's copy, and
 *     no items (`landing` is the same kind).
 *   - `website` — a business site: the home-page copy plus written pages,
 *     stored as the Work's items (the registry calls a website's items
 *     "pages").
 *   - `knowledge-base` — a help centre: the home-page copy plus how-to and
 *     reference articles, each in one section (its category), stored as the
 *     Work's items (the registry calls them "articles") and published as
 *     the `web` template's pages, grouped by section.
 *   - `store` — a product catalog. It runs the item pipeline like
 *     `directory` and is published by the directory template; only the
 *     brief differs (each item is a product, its price as text; see
 *     `data-generator/store-catalog.ts`). It is not a site-content profile.
 *
 * Each content profile is added here only together with its generator, so a
 * kind is never switched to a profile that cannot run.
 */
export type GenerationProfile =
    | 'directory'
    | 'store'
    | 'blog'
    | 'landing-page'
    | 'website'
    | 'knowledge-base';

/** The profiles that do not run the item pipeline. */
export type SiteContentProfile = Exclude<GenerationProfile, 'directory' | 'store'>;

const KIND_GENERATION_PROFILE: Readonly<Partial<Record<string, GenerationProfile>>> = {
    store: 'store',
    blog: 'blog',
    'landing-page': 'landing-page',
    website: 'website',
    'knowledge-base': 'knowledge-base',
};

const SITE_CONTENT_PROFILES: ReadonlySet<GenerationProfile> = new Set<SiteContentProfile>([
    'blog',
    'landing-page',
    'website',
    'knowledge-base',
]);

/**
 * The generation profile for a Work kind. Accepts any string (the column is
 * an open union) and never throws: unknown kinds get `directory`.
 */
export function resolveGenerationProfile(kind?: string | null): GenerationProfile {
    return KIND_GENERATION_PROFILE[normalizeWorkKind(kind)] ?? 'directory';
}

/** True when a Work of this kind generates site content instead of directory items. */
export function isSiteContentProfile(profile: GenerationProfile): profile is SiteContentProfile {
    return SITE_CONTENT_PROFILES.has(profile);
}
