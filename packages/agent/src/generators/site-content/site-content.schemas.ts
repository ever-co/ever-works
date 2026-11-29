import { z } from 'zod';

/**
 * Structured-output schemas for the content-kind LLM calls.
 *
 * They are deliberately lenient (no length caps, small minimums): a model
 * that writes one feature too many or a long subtitle must not fail a whole
 * generation. `site-content.normalize.ts` clips and fills afterwards.
 */

const text = () => z.string().trim().min(1);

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
    author: z.string().trim().optional(),
    hero: z.object({
        badge: z.string().trim().optional(),
        title: text(),
        highlight: text(),
        subtitle: text(),
    }),
    features: section(
        z.object({ icon: z.string().trim().optional(), title: text(), description: text() }),
    ),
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
            period: z.string().trim().optional(),
            description: text(),
            features: z.array(text()).min(1),
            highlighted: z.boolean().optional(),
        }),
    ),
    faq: z.object({
        title: text(),
        items: z.array(z.object({ question: text(), answer: text() })).min(1),
    }),
    finalCta: z.object({ title: text(), subtitle: text() }),
    // Optional: a model that leaves it out must not fail the run; the
    // template then shows its built-in About story.
    about: z
        .object({
            eyebrow: z.string().trim().optional(),
            title: z.string().trim().default(''),
            body: z.array(z.string()).default([]),
            values: z
                .array(z.object({ title: z.string().trim(), description: z.string().trim() }))
                .optional(),
        })
        .optional(),
});

export type SiteCopy = z.infer<typeof siteCopySchema>;

/** The editorial plan: which posts (blog) or pages (website) to write. */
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

/** One written post or page. */
export const entryBodySchema = z.object({
    markdown: text(),
});

export type EntryBody = z.infer<typeof entryBodySchema>;
