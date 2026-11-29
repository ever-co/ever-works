import { z } from 'zod';

/**
 * Structured-output schemas for the content-kind LLM calls.
 *
 * They are deliberately lenient (no length caps, small minimums): a model
 * that writes one feature too many or a long subtitle must not fail a whole
 * generation. `site-content.normalize.ts` clips and fills afterwards.
 */

const text = () => z.string().trim().min(1);
/** An optional string a model may also send as `null`. */
const optionalText = () => z.string().trim().nullish();

const section = <T extends z.ZodTypeAny>(item: T) =>
    z.object({
        eyebrow: text(),
        title: text(),
        subtitle: text(),
        items: z.array(item).min(1),
    });

/**
 * The copy of a content-kind site: identity and the home-page sections of
 * the `web` template. `author` is the post byline (blogs only).
 */
export const siteCopySchema = z.object({
    name: text(),
    tagline: text(),
    description: text(),
    author: optionalText(),
    hero: z.object({
        badge: optionalText(),
        title: text(),
        highlight: text(),
        subtitle: text(),
    }),
    features: section(z.object({ icon: optionalText(), title: text(), description: text() })),
    steps: section(z.object({ title: text(), description: text() })),
    testimonials: z.object({
        eyebrow: text(),
        title: text(),
        items: z.array(z.object({ quote: text(), author: text(), role: text() })).min(1),
    }),
    plans: section(
        z.object({
            name: text(),
            price: text(),
            period: optionalText(),
            description: text(),
            features: z.array(text()).min(1),
            highlighted: z.boolean().nullish(),
        }),
    ),
    faq: z.object({
        title: text(),
        items: z.array(z.object({ question: text(), answer: text() })).min(1),
    }),
    finalCta: z.object({ title: text(), subtitle: text() }),
    // Optional and forgiving: an About page the model leaves out, sends as
    // `null` or shapes wrongly must not fail the whole copy (the template then
    // shows its built-in About story). `body` may come as one string.
    about: z
        .object({
            eyebrow: optionalText(),
            title: z.string().trim().nullish(),
            body: z.union([z.array(z.string()), z.string()]).nullish(),
            values: z
                .array(z.object({ title: z.string().trim(), description: z.string().trim() }))
                .nullish(),
        })
        .nullish()
        .catch(undefined),
});

export type SiteCopy = z.infer<typeof siteCopySchema>;

/**
 * A knowledge base's copy: the same home page without testimonials and
 * plans (a help centre quotes nobody and sells nothing). The prompt does not
 * ask for them, so they are optional here, and the knowledge-base layout
 * drops them even when a model sends them anyway.
 */
export const knowledgeBaseCopySchema = siteCopySchema.extend({
    testimonials: siteCopySchema.shape.testimonials.nullish().catch(undefined),
    plans: siteCopySchema.shape.plans.nullish().catch(undefined),
});

export type KnowledgeBaseCopy = z.infer<typeof knowledgeBaseCopySchema>;

/** Copy as `buildSiteContent` reads it: testimonials and plans may be absent. */
export type SiteCopyInput = Omit<SiteCopy, 'testimonials' | 'plans'> & {
    testimonials?: SiteCopy['testimonials'] | null;
    plans?: SiteCopy['plans'] | null;
};

/** The editorial plan: which posts (blog), pages (website) or articles (knowledge base) to write. */
export const entryPlanSchema = z.object({
    entries: z
        .array(
            z.object({
                title: text(),
                description: text(),
                category: text(),
                tags: z.array(text()).default([]),
            }),
        )
        .min(1),
});

export type EntryPlan = z.infer<typeof entryPlanSchema>;

/** One written post, page or article. */
export const entryBodySchema = z.object({
    markdown: text(),
});

export type EntryBody = z.infer<typeof entryBodySchema>;
