import type { SiteContentProfile } from './generation-profile';

/**
 * The site copy a content-kind Work generates, as stored in its data
 * repository (`site.yml`).
 *
 * The data repository is the source of truth: the website repository is
 * overwritten from its template on every template sync, so anything written
 * only there is lost. The shape mirrors the `SiteConfig` of the general
 * `web` template (`ever-works/web-template`, `apps/web/lib/site.config.ts`)
 * minus `url`, which that template reads from `SITE_URL` at build time.
 */
export const SITE_CONTENT_VERSION = 1;

export interface SiteLink {
    label: string;
    href: string;
}

export interface SiteFeature {
    /** One of {@link SITE_FEATURE_ICONS}: the icons the `web` template ships. */
    icon: string;
    title: string;
    description: string;
}

export interface SiteStep {
    title: string;
    description: string;
}

export interface SitePricingPlan {
    name: string;
    price: string;
    period?: string;
    description: string;
    features: string[];
    cta: SiteLink;
    highlighted?: boolean;
}

export interface SiteTestimonial {
    quote: string;
    author: string;
    role: string;
}

export interface SiteFaq {
    question: string;
    answer: string;
}

/**
 * The About page copy (`/about`), in the shape of the `web` template's
 * `AboutPage` (`SiteConfig.about`, ever-works/web-template #8).
 */
export interface SiteAbout {
    eyebrow?: string;
    title: string;
    /** One entry per paragraph. */
    body: string[];
    values?: { title: string; description: string }[];
}

export interface SiteContent {
    version: number;
    /** The profile that generated it. */
    kind: SiteContentProfile;
    name: string;
    domain: string;
    tagline: string;
    description: string;
    /** Byline for generated posts. */
    author: string;
    nav: SiteLink[];
    cta: SiteLink;
    hero: {
        badge?: string;
        title: string;
        highlight: string;
        subtitle: string;
        primary: SiteLink;
        secondary?: SiteLink;
    };
    logos: string[];
    features: { eyebrow: string; title: string; subtitle: string; items: SiteFeature[] };
    steps: { eyebrow: string; title: string; subtitle: string; items: SiteStep[] };
    pricing: { eyebrow: string; title: string; subtitle: string; plans: SitePricingPlan[] };
    testimonials: { eyebrow: string; title: string; items: SiteTestimonial[] };
    faq: { title: string; items: SiteFaq[] };
    finalCta: { title: string; subtitle: string; primary: SiteLink };
    /**
     * Absent in copy generated before the About page was generated, and
     * whenever the model wrote none: the template then shows its own story.
     */
    about?: SiteAbout;
    footer: { columns: { title: string; links: SiteLink[] }[]; social: SiteLink[]; legal: string };
}

/** The feature icons the `web` template maps by name (`components/sections/features.tsx`). */
export const SITE_FEATURE_ICONS = [
    'Zap',
    'ShieldCheck',
    'Sparkles',
    'BarChart3',
    'Puzzle',
    'Headphones',
] as const;

/** `PipelineOutputs.extra` key that carries the generated {@link SiteContent}. */
export const SITE_CONTENT_OUTPUT_KEY = 'siteContent';
