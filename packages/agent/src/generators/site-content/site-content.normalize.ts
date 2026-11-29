import { createHash } from 'node:crypto';
import type { Category, ItemData, Tag } from '@ever-works/contracts';
import { slugifyText } from '../../utils/text.utils';
import type { EntryPlan, SiteCopy, SiteCopyInput } from './site-content.schemas';
import type { SiteContentProfile } from './generation-profile';
import {
    SITE_CONTENT_VERSION,
    SITE_FEATURE_ICONS,
    type SiteAbout,
    type SiteContent,
    type SiteLink,
    type SitePricingPlan,
} from './site-content.types';

/**
 * Deterministic shaping of LLM output into the stored contract.
 *
 * The model writes copy; everything structural (links, nav, footer) is
 * decided here, so every link points at a route the `web` template has
 * (`/`, `/#features`, `/#how-it-works`, `/blog`, `/pages`, `/about`,
 * `/pricing`, `/contact`), and list sizes stay what its sections are laid
 * out for.
 */

const LIMITS = {
    name: 60,
    short: 80,
    title: 120,
    line: 200,
    paragraph: 400,
} as const;

/** Trim, collapse whitespace and cut at a word boundary under `max` characters. */
export function clip(value: string | undefined | null, max: number): string {
    const text = String(value ?? '')
        .replace(/\s+/g, ' ')
        .trim();
    if (text.length <= max) return text;
    const cut = text.slice(0, max - 1);
    const lastSpace = cut.lastIndexOf(' ');
    return `${(lastSpace > max / 2 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

/** Keep the first entry per key (case-insensitive) and at most `max` entries. */
function uniqueBy<T>(items: readonly T[], key: (item: T) => string, max: number): T[] {
    const seen = new Set<string>();
    const out: T[] = [];
    for (const item of items) {
        const k = key(item).toLowerCase();
        if (!k || seen.has(k)) continue;
        seen.add(k);
        out.push(item);
        if (out.length >= max) break;
    }
    return out;
}

function featureIcon(icon: string | null | undefined): string {
    const match = SITE_FEATURE_ICONS.find(
        (name) => name.toLowerCase() === icon?.trim().toLowerCase(),
    );
    return match ?? 'Sparkles';
}

const ABOUT_LINK: SiteLink = { label: 'About', href: '/about' };
const CONTACT_LINK: SiteLink = { label: 'Contact', href: '/contact' };
const FEATURES_LINK: SiteLink = { label: 'Features', href: '/#features' };
const PRICING_LINK: SiteLink = { label: 'Pricing', href: '/pricing' };
const BLOG_LINK: SiteLink = { label: 'Blog', href: '/blog' };
const TOPICS_LINK: SiteLink = { label: 'Topics', href: '/#features' };
const START_READING: SiteLink = { label: 'Start reading', href: '/blog' };
/** The `web` template's index of pages by section (`/pages`, web-template #14). */
export const PAGES_INDEX_HREF = '/pages';
const ARTICLES_LINK: SiteLink = { label: 'Articles', href: PAGES_INDEX_HREF };
const BROWSE_ARTICLES: SiteLink = { label: 'Browse articles', href: PAGES_INDEX_HREF };
const GET_STARTED: SiteLink = { label: 'Get started', href: '/contact' };

/** The structural part of a content kind's site: where every button and menu goes. */
interface SiteLayout {
    nav: SiteLink[];
    cta: SiteLink;
    heroPrimary: SiteLink;
    heroSecondary: SiteLink;
    finalCta: SiteLink;
    footer: (name: string) => { title: string; links: SiteLink[] }[];
    planCta: (price: string) => SiteLink;
    defaultName: string;
    /** Home sections this kind never shows; written empty, so the template hides them. */
    omit?: readonly ('pricing' | 'testimonials')[];
}

const isFree = (price: string) => /^\s*free\s*$/i.test(price);

const SITE_LAYOUTS: Record<SiteContentProfile, SiteLayout> = {
    blog: {
        nav: [BLOG_LINK, TOPICS_LINK, ABOUT_LINK],
        cta: START_READING,
        heroPrimary: { label: 'Read the latest posts', href: '/blog' },
        heroSecondary: { label: 'What we cover', href: '/#features' },
        finalCta: START_READING,
        footer: (name) => [
            { title: 'Read', links: [BLOG_LINK, TOPICS_LINK] },
            { title: name, links: [ABOUT_LINK, CONTACT_LINK] },
        ],
        planCta: (price) =>
            isFree(price) ? START_READING : { label: 'Get in touch', href: '/contact' },
        defaultName: 'Blog',
    },
    'landing-page': {
        nav: [
            FEATURES_LINK,
            { label: 'How it works', href: '/#how-it-works' },
            PRICING_LINK,
            ABOUT_LINK,
        ],
        cta: GET_STARTED,
        heroPrimary: GET_STARTED,
        heroSecondary: { label: 'See how it works', href: '/#how-it-works' },
        finalCta: GET_STARTED,
        footer: (name) => [
            { title: 'Product', links: [FEATURES_LINK, PRICING_LINK] },
            { title: name, links: [ABOUT_LINK, CONTACT_LINK] },
        ],
        planCta: (price) =>
            isFree(price) ? GET_STARTED : { label: 'Contact us', href: '/contact' },
        defaultName: 'Home',
    },
    website: {
        nav: [{ label: 'Services', href: '/#features' }, PRICING_LINK, ABOUT_LINK, CONTACT_LINK],
        cta: { label: 'Get in touch', href: '/contact' },
        heroPrimary: { label: 'Get in touch', href: '/contact' },
        heroSecondary: { label: 'Our services', href: '/#features' },
        finalCta: { label: 'Get in touch', href: '/contact' },
        footer: (name) => [
            { title: 'Services', links: [{ label: 'Services', href: '/#features' }, PRICING_LINK] },
            { title: name, links: [ABOUT_LINK, CONTACT_LINK] },
        ],
        planCta: () => ({ label: 'Get in touch', href: '/contact' }),
        defaultName: 'Website',
    },
    'knowledge-base': {
        nav: [ARTICLES_LINK, TOPICS_LINK, ABOUT_LINK, CONTACT_LINK],
        cta: BROWSE_ARTICLES,
        heroPrimary: BROWSE_ARTICLES,
        heroSecondary: { label: 'What it covers', href: '/#features' },
        finalCta: BROWSE_ARTICLES,
        footer: (name) => [
            { title: 'Help', links: [ARTICLES_LINK, TOPICS_LINK] },
            { title: name, links: [ABOUT_LINK, CONTACT_LINK] },
        ],
        planCta: () => CONTACT_LINK,
        defaultName: 'Knowledge base',
        omit: ['pricing', 'testimonials'],
    },
};

/**
 * The stored {@link SiteContent} for a content kind: the model's copy,
 * clipped and de-duplicated, inside the kind's fixed {@link SiteLayout}.
 *
 * @param fallbackName - used when the model returns no usable name (the Work's name).
 * @param year - copyright year, injectable for tests.
 */
export function buildSiteContent(
    kind: SiteContentProfile,
    copy: SiteCopyInput,
    fallbackName: string,
    year: number = new Date().getFullYear(),
): SiteContent {
    const layout = SITE_LAYOUTS[kind];
    const name =
        clip(copy.name, LIMITS.name) || clip(fallbackName, LIMITS.name) || layout.defaultName;

    const omitted = new Set(layout.omit ?? []);
    const planCopy = omitted.has('pricing') ? null : copy.plans;
    const testimonialCopy = omitted.has('testimonials') ? null : copy.testimonials;

    const plans: SitePricingPlan[] = uniqueBy(planCopy?.items ?? [], (p) => p.name, 3).map(
        (plan) => {
            const price = clip(plan.price, 24) || 'Free';
            const result: SitePricingPlan = {
                name: clip(plan.name, LIMITS.short),
                price,
                description: clip(plan.description, LIMITS.line),
                features: uniqueBy(
                    plan.features.map((f) => clip(f, LIMITS.short)),
                    (f) => f,
                    6,
                ),
                cta: layout.planCta(price),
            };
            const period = clip(plan.period, 16);
            if (period) result.period = period;
            if (plan.highlighted) result.highlighted = true;
            return result;
        },
    );

    const hero: SiteContent['hero'] = {
        title: clip(copy.hero.title, LIMITS.short),
        highlight: clip(copy.hero.highlight, LIMITS.short),
        subtitle: clip(copy.hero.subtitle, LIMITS.paragraph),
        primary: layout.heroPrimary,
        secondary: layout.heroSecondary,
    };
    const badge = clip(copy.hero.badge, 48);
    if (badge) hero.badge = badge;

    return {
        version: SITE_CONTENT_VERSION,
        kind,
        name,
        domain: '',
        tagline: clip(copy.tagline, LIMITS.title),
        description: clip(copy.description, LIMITS.paragraph),
        author: clip(copy.author, LIMITS.short) || `The ${name} team`,
        nav: layout.nav,
        cta: layout.cta,
        hero,
        logos: [],
        features: {
            eyebrow: clip(copy.features.eyebrow, 40),
            title: clip(copy.features.title, LIMITS.title),
            subtitle: clip(copy.features.subtitle, LIMITS.line),
            items: uniqueBy(copy.features.items, (t) => t.title, 6).map((feature) => ({
                icon: featureIcon(feature.icon),
                title: clip(feature.title, LIMITS.short),
                description: clip(feature.description, LIMITS.line),
            })),
        },
        steps: {
            eyebrow: clip(copy.steps.eyebrow, 40),
            title: clip(copy.steps.title, LIMITS.title),
            subtitle: clip(copy.steps.subtitle, LIMITS.line),
            items: uniqueBy(copy.steps.items, (s) => s.title, 3).map((step) => ({
                title: clip(step.title, LIMITS.short),
                description: clip(step.description, LIMITS.line),
            })),
        },
        pricing: {
            eyebrow: clip(planCopy?.eyebrow, 40),
            title: clip(planCopy?.title, LIMITS.title),
            subtitle: clip(planCopy?.subtitle, LIMITS.line),
            plans,
        },
        testimonials: {
            eyebrow: clip(testimonialCopy?.eyebrow, 40),
            title: clip(testimonialCopy?.title, LIMITS.title),
            items: uniqueBy(testimonialCopy?.items ?? [], (t) => t.quote, 3).map((t) => ({
                quote: clip(t.quote, LIMITS.paragraph),
                author: clip(t.author, LIMITS.short),
                role: clip(t.role, LIMITS.short),
            })),
        },
        faq: {
            title: clip(copy.faq.title, LIMITS.title),
            items: uniqueBy(copy.faq.items, (f) => f.question, 6).map((f) => ({
                question: clip(f.question, LIMITS.line),
                answer: clip(f.answer, 600),
            })),
        },
        finalCta: {
            title: clip(copy.finalCta.title, LIMITS.title),
            subtitle: clip(copy.finalCta.subtitle, LIMITS.line),
            primary: layout.finalCta,
        },
        ...withAbout(copy.about),
        footer: {
            columns: layout.footer(name),
            social: [],
            legal: `© ${year} ${name}. All rights reserved.`,
        },
    };
}

/**
 * The About page copy, or undefined when the model wrote none worth showing
 * (no paragraph left after cleaning): the template then keeps its own story.
 * At most 4 paragraphs and 3 value cards, unique by title.
 */
export function buildSiteAbout(about: SiteCopyInput['about']): SiteAbout | undefined {
    if (!about) return undefined;
    // One string is split into paragraphs at blank lines.
    const paragraphs =
        typeof about.body === 'string' ? about.body.split(/\n\s*\n/) : (about.body ?? []);
    const body = paragraphs
        .map((paragraph) => clip(paragraph, 700))
        .filter(Boolean)
        .slice(0, 4);
    if (body.length === 0) return undefined;
    const result: SiteAbout = { title: clip(about.title, LIMITS.title), body };
    const eyebrow = clip(about.eyebrow, 40);
    if (eyebrow) result.eyebrow = eyebrow;
    const values = uniqueBy(
        (about.values ?? [])
            .map((value) => ({
                title: clip(value.title, LIMITS.short),
                description: clip(value.description, LIMITS.line),
            }))
            .filter((value) => value.title && value.description),
        (value) => value.title,
        3,
    );
    if (values.length > 0) result.values = values;
    return result;
}

/** `{ about }` when the copy has an About page worth showing, else nothing (no `about: undefined` key). */
function withAbout(about: SiteCopyInput['about']): { about?: SiteAbout } {
    const built = buildSiteAbout(about);
    const result: { about?: SiteAbout } = {};
    if (built) result.about = built;
    return result;
}

/** The stored {@link SiteContent} for a blog. */
export function buildBlogSiteContent(
    copy: SiteCopy,
    fallbackName: string,
    year: number = new Date().getFullYear(),
): SiteContent {
    return buildSiteContent('blog', copy, fallbackName, year);
}

/**
 * The slug of a post (or page): `slugifyText` of its title, trimmed of the
 * dashes and underscores it can start or end with, so it is a usable file
 * name (`isSafePostSlug`). `slugifyText` drops every non-ASCII character, so
 * a title in Cyrillic, Greek, CJK, … would collapse to `-` or nothing; such
 * a title gets `post-<8 hex of its hash>`, stable for the same title.
 */
export function entrySlug(title: string): string {
    const slug = slugifyText(title)
        .replace(/^[-_]+|[-_]+$/g, '')
        .replace(/[-_]{2,}/g, '-');
    if (/^[a-z0-9][a-z0-9_-]*$/.test(slug)) return slug;
    const hash = createHash('sha256').update(title.trim().normalize('NFC')).digest('hex');
    return `post-${hash.slice(0, 8)}`;
}

/**
 * The category id of a knowledge-base section. Like {@link entrySlug}, a
 * name that `slugifyText` cannot keep (Cyrillic, CJK, Arabic, …) would
 * collapse to `-` or nothing, merging every section of a knowledge base
 * written in that script; such a name gets `section-<8 hex>` of its
 * lower-cased text, stable across runs. Latin names keep their slug.
 */
export function sectionId(name: string): string {
    const slug = slugifyText(name)
        .replace(/^[-_]+|[-_]+$/g, '')
        .replace(/[-_]{2,}/g, '-');
    if (/^[a-z0-9][a-z0-9_-]*$/.test(slug)) return slug;
    const hash = createHash('sha256')
        .update(name.trim().normalize('NFC').toLowerCase())
        .digest('hex');
    return `section-${hash.slice(0, 8)}`;
}

/** How a category name becomes its id: `slugifyText` (blog, website) or {@link sectionId}. */
export type CategoryIdOf = (name: string) => string;

export interface PlannedEntry {
    title: string;
    description: string;
    category: string;
    tags: string[];
}

/**
 * The planned posts, cleaned: clipped, unique by title and by slug, none
 * matching an existing post's slug, at most `max`.
 */
export function selectPlannedEntries(
    plan: EntryPlan,
    existingSlugs: ReadonlySet<string>,
    max: number,
): PlannedEntry[] {
    const cleaned = plan.entries
        .map((post) => ({
            title: clip(post.title, LIMITS.title),
            description: clip(post.description, LIMITS.line),
            category: clip(post.category, 48) || 'General',
            tags: uniqueBy(
                (post.tags ?? []).map((t) => clip(t, 32)).filter(Boolean),
                (t) => slugifyText(t),
                4,
            ),
        }))
        .filter((post) => post.title && !existingSlugs.has(entrySlug(post.title)));
    return uniqueBy(cleaned, (post) => entrySlug(post.title), max);
}

/**
 * A written post as a Work item (a blog's items are its posts). Category and
 * tags are stored as slug ids, as the item pipeline stores them
 * (`category-processing.step.ts`), with the names in {@link taxonomyForEntries}.
 */
export function buildEntryItem(
    post: PlannedEntry,
    markdown: string,
    order: number,
    routePrefix = '/blog',
    categoryId: CategoryIdOf = slugifyText,
): ItemData {
    const slug = entrySlug(post.title);
    return {
        name: post.title,
        description: post.description,
        slug,
        // A post has no external source; its canonical place is its own page.
        source_url: `${routePrefix}/${slug}`,
        category: categoryId(post.category),
        tags: post.tags.map((tag) => slugifyText(tag)),
        order,
        markdown: stripLeadingTitle(markdown.trim(), post.title),
    };
}

/** Drop a leading "# Title" the model added despite being told not to. */
function stripLeadingTitle(markdown: string, title: string): string {
    const match = /^#\s+(.+)\n+/.exec(markdown);
    if (match && slugifyText(match[1]) === slugifyText(title)) {
        return markdown.slice(match[0].length).trimStart();
    }
    return markdown;
}

/** Categories and tags (slug id + display name) for the planned posts. */
export function taxonomyForEntries(
    posts: readonly PlannedEntry[],
    categoryId: CategoryIdOf = slugifyText,
): {
    categories: Category[];
    tags: Tag[];
} {
    const categories = uniqueBy(
        posts.map((p) => p.category),
        (name) => categoryId(name),
        Number.MAX_SAFE_INTEGER,
    ).map((name) => ({ id: categoryId(name), name }));
    const tags = uniqueBy(
        posts.flatMap((p) => p.tags),
        (name) => slugifyText(name),
        Number.MAX_SAFE_INTEGER,
    ).map((name) => ({ id: slugifyText(name), name }));
    return { categories, tags };
}
