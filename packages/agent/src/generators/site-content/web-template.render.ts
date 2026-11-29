import type { SiteContent } from './site-content.types';

/**
 * Rendering stored site content into the files the general `web` template
 * (`ever-works/web-template`) reads. That template takes all its copy from
 * one TypeScript file and its posts from Markdown files with front matter;
 * it reads nothing from the data repository.
 */

/** The template's single copy file. */
export const WEB_TEMPLATE_SITE_CONFIG_PATH = 'apps/web/lib/site.config.ts';
/** The template's post folder (`apps/web/lib/blog.ts` `BLOG_DIR`). */
export const WEB_TEMPLATE_BLOG_DIR = 'apps/web/content/blog';
/**
 * Where a website's pages go. The template has no page route yet (it ships
 * fixed About / Pricing / Contact pages), so this folder is the contract for
 * one: Markdown with `title` / `description` front matter, one file per page,
 * published at `/pages/<slug>` (the items' `source_url`).
 */
export const WEB_TEMPLATE_PAGES_DIR = 'apps/web/content/pages';
/** Build-time fallback when the deploy sets no `SITE_URL`. */
export const WEB_TEMPLATE_FALLBACK_URL = 'https://example.com';

const SITE_CONFIG_DECLARATION = /export\s+const\s+siteConfig\s*:\s*SiteConfig\s*=\s*\{/;
const URL_TOKEN = '__EVER_WORKS_SITE_URL__';
const SAFE_POST_SLUG = /^[a-z0-9][a-z0-9_-]*$/;

/** Optional `SiteConfig` keys the website's copy of the template declares. */
export interface WebTemplateFeatures {
    /** `SiteConfig.about` (web-template #8). */
    about?: boolean;
}

/**
 * Which optional `SiteConfig` keys this `site.config.ts` declares. A website
 * repository follows its template's branch, so an older copy of the template
 * may not have them yet, and writing a key its `SiteConfig` lacks would be a
 * type error in the site's build.
 */
export function detectWebTemplateFeatures(source: string): WebTemplateFeatures {
    const body = /export\s+interface\s+SiteConfig\s*\{([\s\S]*?)\n\}/.exec(source)?.[1] ?? '';
    // Only the interface's own members (its shallowest indentation): a nested
    // `footer: { about: … }` must not count as a top-level `about`.
    const members = body.split('\n').filter((line) => line.trim() !== '');
    const indent = Math.min(...members.map((line) => line.length - line.trimStart().length));
    const topLevel = members.filter((line) => line.length - line.trimStart().length === indent);
    return { about: topLevel.some((line) => /^\s*about\??\s*:/.test(line)) };
}

/**
 * Exactly the `SiteConfig` keys, in the template's order. The object literal
 * is typed as `SiteConfig`, so an extra key (our `version`, `kind`,
 * `author`) would be a type error in the generated site; optional keys are
 * written only when the template declares them ({@link detectWebTemplateFeatures}).
 */
function toSiteConfig(site: SiteContent, features: WebTemplateFeatures): Record<string, unknown> {
    const config: Record<string, unknown> = {
        name: site.name,
        domain: site.domain,
        url: URL_TOKEN,
        tagline: site.tagline,
        description: site.description,
        nav: site.nav,
        cta: site.cta,
        hero: site.hero,
        logos: site.logos,
        features: site.features,
        steps: site.steps,
        pricing: site.pricing,
        testimonials: site.testimonials,
        faq: site.faq,
        finalCta: site.finalCta,
    };
    if (features.about && site.about) {
        config.about = site.about;
    }
    config.footer = site.footer;
    return config;
}

/**
 * The `siteConfig` object literal. Every value goes through
 * `JSON.stringify`, so generated text can never break out of its string;
 * only `url` is code, and it is fixed here.
 */
export function renderSiteConfigLiteral(
    site: SiteContent,
    features: WebTemplateFeatures = {},
): string {
    const json = JSON.stringify(toSiteConfig(site, features), null, 2);
    const url = `process.env.SITE_URL || ${JSON.stringify(WEB_TEMPLATE_FALLBACK_URL)}`;
    // Match the key too, so a generated value equal to the token is left alone.
    const urlEntry = `"url": ${JSON.stringify(URL_TOKEN)}`;
    return `export const siteConfig: SiteConfig = ${json.replace(urlEntry, () => `"url": ${url}`)};`;
}

/**
 * The template's `site.config.ts` with its `siteConfig` literal replaced and
 * everything before it (the `SiteConfig` interfaces) kept as the template
 * ships it. Throws when the file does not have the expected shape (the
 * literal declared once and closing the file), rather than guessing.
 */
export function renderSiteConfigSource(source: string, site: SiteContent): string {
    const match = SITE_CONFIG_DECLARATION.exec(source);
    if (!match) {
        throw new Error(
            `${WEB_TEMPLATE_SITE_CONFIG_PATH} has no "export const siteConfig: SiteConfig = {" declaration`,
        );
    }
    const end = source.lastIndexOf('};');
    if (end < match.index || source.slice(end + 2).trim() !== '') {
        throw new Error(
            `${WEB_TEMPLATE_SITE_CONFIG_PATH} does not end with the siteConfig literal`,
        );
    }
    const features = detectWebTemplateFeatures(source.slice(0, match.index));
    return `${source.slice(0, match.index)}${renderSiteConfigLiteral(site, features)}\n`;
}

export interface RenderablePost {
    slug: string;
    title: string;
    description: string;
    /** `YYYY-MM-DD`. */
    date: string;
    author: string;
    markdown: string;
    /** The item's position (a website's planned page order). */
    order?: number;
}

/** True when `slug` is safe as a file name in the post folder. */
export function isSafePostSlug(slug: string): boolean {
    return SAFE_POST_SLUG.test(slug);
}

/**
 * A post file as the template's `lib/blog.ts` reads it (gray-matter front
 * matter + Markdown body). Values are JSON-quoted, which is valid YAML and
 * keeps the date a string, so the template's string sort orders posts by
 * date instead of by a parsed Date's weekday name.
 */
export function renderPostFile(post: RenderablePost): string {
    const frontMatter = [
        `title: ${JSON.stringify(post.title)}`,
        `description: ${JSON.stringify(post.description)}`,
        `date: ${JSON.stringify(post.date)}`,
        `author: ${JSON.stringify(post.author)}`,
    ].join('\n');
    return `---\n${frontMatter}\n---\n\n${post.markdown.trim()}\n`;
}

/**
 * A page file for {@link WEB_TEMPLATE_PAGES_DIR}: like a post, without date
 * and byline, plus the numeric `order` the template's pages route sorts by
 * (lower first; `apps/web/lib/pages.ts`, web-template #11). Without it the
 * template orders pages by title.
 */
export function renderPageFile(
    page: Pick<RenderablePost, 'title' | 'description' | 'markdown' | 'order'>,
): string {
    const frontMatter = [
        `title: ${JSON.stringify(page.title)}`,
        `description: ${JSON.stringify(page.description)}`,
    ];
    if (typeof page.order === 'number' && Number.isFinite(page.order)) {
        frontMatter.push(`order: ${page.order}`);
    }
    return `---\n${frontMatter.join('\n')}\n---\n\n${page.markdown.trim()}\n`;
}

/** `YYYY-MM-DD` from a stored `updated_at` (`yyyy-MM-dd HH:mm`), else from `fallback`. */
export function postDate(updatedAt: unknown, fallback: Date): string {
    if (typeof updatedAt === 'string' && /^\d{4}-\d{2}-\d{2}/.test(updatedAt)) {
        return updatedAt.slice(0, 10);
    }
    return fallback.toISOString().slice(0, 10);
}
