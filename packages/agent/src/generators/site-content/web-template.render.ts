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

/**
 * Exactly the `SiteConfig` keys, in the template's order. The object literal
 * is typed as `SiteConfig`, so an extra key (our `version`, `kind`,
 * `author`) would be a type error in the generated site.
 */
function toSiteConfig(site: SiteContent): Record<string, unknown> {
    return {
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
        footer: site.footer,
    };
}

/**
 * The `siteConfig` object literal. Every value goes through
 * `JSON.stringify`, so generated text can never break out of its string;
 * only `url` is code, and it is fixed here.
 */
export function renderSiteConfigLiteral(site: SiteContent): string {
    const json = JSON.stringify(toSiteConfig(site), null, 2);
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
    return `${source.slice(0, match.index)}${renderSiteConfigLiteral(site)}\n`;
}

export interface RenderablePost {
    slug: string;
    title: string;
    description: string;
    /** `YYYY-MM-DD`. */
    date: string;
    author: string;
    markdown: string;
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

/** A page file for {@link WEB_TEMPLATE_PAGES_DIR}: like a post, without date and byline. */
export function renderPageFile(
    page: Pick<RenderablePost, 'title' | 'description' | 'markdown'>,
): string {
    const frontMatter = [
        `title: ${JSON.stringify(page.title)}`,
        `description: ${JSON.stringify(page.description)}`,
    ].join('\n');
    return `---\n${frontMatter}\n---\n\n${page.markdown.trim()}\n`;
}

/** `YYYY-MM-DD` from a stored `updated_at` (`yyyy-MM-dd HH:mm`), else from `fallback`. */
export function postDate(updatedAt: unknown, fallback: Date): string {
    if (typeof updatedAt === 'string' && /^\d{4}-\d{2}-\d{2}/.test(updatedAt)) {
        return updatedAt.slice(0, 10);
    }
    return fallback.toISOString().slice(0, 10);
}
