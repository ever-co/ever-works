import type { ExistingItems, GenerationRequest, WorkReference } from '@ever-works/plugin';
import type { AiFacadeService } from '../../facades/ai.facade';
import { createGenerationCancelledError } from '../../utils/generation-cancellation.utils';
import { blogPostPlan, blogSiteCopy } from './__tests__/fixtures';
import {
    BLOG_FIRST_RUN_POSTS,
    BLOG_UPDATE_RUN_POSTS,
    SiteContentGeneratorService,
    WEBSITE_FIRST_RUN_PAGES,
    WEBSITE_UPDATE_RUN_PAGES,
} from './site-content-generator.service';
import { entryBodySchema, entryPlanSchema, siteCopySchema } from './site-content.schemas';
import { SITE_CONTENT_OUTPUT_KEY, type SiteContent } from './site-content.types';

const work: WorkReference = {
    id: 'work-1',
    name: 'Rooted',
    slug: 'rooted',
    description: 'A gardening blog',
    user: { id: 'user-1' },
};
const request: GenerationRequest = {
    name: 'Rooted',
    prompt: 'A blog about growing vegetables on a balcony',
    generationMethod: 'create-update',
    config: {},
} as GenerationRequest;
const empty: ExistingItems = { items: [], categories: [], tags: [], collections: [], brands: [] };

const TITLES = [
    'Soil basics',
    'Herb walls',
    'Watering',
    'Tomatoes in pots',
    'Winter greens',
    'Extra',
];

/**
 * A model double that answers by schema, the way `askJson` is called: the
 * LLM is never reached.
 */
function aiDouble(options: { failBodyFor?: string[]; planTitles?: string[] } = {}) {
    const askJson = jest.fn(async (prompt: string, schema: unknown) => {
        if (schema === siteCopySchema) return { result: blogSiteCopy() };
        if (schema === entryPlanSchema)
            return { result: blogPostPlan(options.planTitles ?? TITLES) };
        if (schema === entryBodySchema) {
            const title = /(?:Post|Page) title: (.+)/.exec(prompt)?.[1] ?? '';
            if (options.failBodyFor?.includes(title)) throw new Error('provider timeout');
            return { result: { markdown: `Opening about ${title}.\n\n## Part one\n\nText.` } };
        }
        throw new Error('unexpected schema');
    });
    return { askJson } as unknown as AiFacadeService & { askJson: jest.Mock };
}

describe('SiteContentGeneratorService (blog)', () => {
    it('writes the site copy and the first posts of a new blog, with no LLM reached', async () => {
        const ai = aiDouble();
        const onProgress = jest.fn();
        const onLogEntry = jest.fn();
        const service = new SiteContentGeneratorService(ai);

        const result = await service.generate('blog', work, request, empty, {
            onProgress,
            onLogEntry,
        });

        expect(result.success).toBe(true);
        expect(result.outputs.items).toHaveLength(BLOG_FIRST_RUN_POSTS);
        expect(result.outputs.items[0]).toMatchObject({
            name: 'Soil basics',
            slug: 'soil-basics',
            category: 'containers',
            tags: ['balcony', 'beginners'],
            markdown: expect.stringContaining('## Part one'),
        });
        expect(result.outputs.categories.map((c) => c.id)).toEqual(['containers', 'herbs']);
        const site = result.outputs.extra?.[SITE_CONTENT_OUTPUT_KEY] as SiteContent;
        expect(site).toMatchObject({ kind: 'blog', name: 'Rooted', author: 'The Rooted team' });
        // 1 site copy + 1 plan + one call per post.
        expect(ai.askJson).toHaveBeenCalledTimes(2 + BLOG_FIRST_RUN_POSTS);
        expect(ai.askJson.mock.calls[0][3]).toEqual({ userId: 'user-1', workId: 'work-1' });
        expect(onProgress).toHaveBeenLastCalledWith(
            expect.objectContaining({ totalSteps: 2 + BLOG_FIRST_RUN_POSTS }),
        );
        expect(onLogEntry).toHaveBeenCalledWith(
            expect.objectContaining({
                event: 'step_completed',
                source: 'pipeline',
                stepName: 'Site copy',
            }),
        );
    });

    it('routes to the model the request names', async () => {
        const ai = aiDouble();
        await new SiteContentGeneratorService(ai).generate(
            'blog',
            work,
            { ...request, aiModel: 'model-x' },
            empty,
        );
        expect(ai.askJson.mock.calls[0][2]).toEqual({
            routing: { modelOverride: 'model-x', complexity: 'medium' },
        });
    });

    it('adds posts on an update run and leaves the stored site copy alone', async () => {
        const ai = aiDouble();
        const existing: ExistingItems = {
            ...empty,
            items: [
                {
                    name: 'Soil basics',
                    slug: 'soil-basics',
                    description: '',
                    source_url: '',
                    category: 'x',
                    tags: [],
                },
            ],
        };

        const result = await new SiteContentGeneratorService(ai).generate(
            'blog',
            work,
            request,
            existing,
        );

        expect(result.success).toBe(true);
        expect(result.outputs.extra).toBeUndefined();
        expect(ai.askJson.mock.calls.map((call) => call[1])).not.toContain(siteCopySchema);
        const planPrompt = ai.askJson.mock.calls.find(
            (call) => call[1] === entryPlanSchema,
        )![0] as string;
        expect(planPrompt).toContain('- Soil basics');
        // The planned duplicate of an existing post is dropped.
        expect(result.outputs.items.map((i) => i.slug)).toEqual([
            'herb-walls',
            'watering',
            'tomatoes-in-pots',
        ]);
        expect(result.outputs.items).toHaveLength(BLOG_UPDATE_RUN_POSTS);
        expect(result.outputs.items[0].order).toBe(1);
    });

    it('writes the copy on an update run when the blog has posts but no site.yml yet', async () => {
        const ai = aiDouble();
        const existing: ExistingItems = {
            ...empty,
            items: [
                {
                    name: 'Older entry',
                    slug: 'older-entry',
                    description: '',
                    source_url: '',
                    category: 'x',
                    tags: [],
                },
            ],
        };

        const result = await new SiteContentGeneratorService(ai).generate(
            'blog',
            work,
            request,
            existing,
            {
                hasSiteContent: false,
            },
        );

        expect(result.outputs.extra?.[SITE_CONTENT_OUTPUT_KEY]).toMatchObject({ kind: 'blog' });
        expect(result.outputs.items).toHaveLength(BLOG_UPDATE_RUN_POSTS);
    });

    it('gives non-Latin titles distinct, usable slugs', async () => {
        const titles = [
            'Как начать бегать',
            'Ελληνική κουζίνα',
            '初心者のための家庭菜園',
            '🚀 Launch day recap',
        ];
        const result = await new SiteContentGeneratorService(
            aiDouble({ planTitles: titles }),
        ).generate('blog', work, request, empty);

        const slugs = result.outputs.items.map((i) => i.slug);
        expect(slugs).toHaveLength(4);
        expect(new Set(slugs).size).toBe(4);
        for (const slug of slugs) expect(slug).toMatch(/^[a-z0-9][a-z0-9_-]*$/);
        expect(slugs[3]).toBe('launch-day-recap');
    });

    it('keeps the run when one post fails, and says which', async () => {
        const result = await new SiteContentGeneratorService(
            aiDouble({ failBodyFor: ['Watering'] }),
        ).generate('blog', work, request, empty);
        expect(result.success).toBe(true);
        expect(result.outputs.items.map((i) => i.name)).not.toContain('Watering');
        expect(result.warnings).toEqual([
            expect.stringContaining('Post "Watering" was not written: provider timeout'),
        ]);
    });

    it('fails the run when no post could be written', async () => {
        const result = await new SiteContentGeneratorService(
            aiDouble({ planTitles: ['Only one'], failBodyFor: ['Only one'] }),
        ).generate('blog', work, request, empty);
        expect(result.success).toBe(false);
        expect(String(result.error)).toContain('Post "Only one" was not written');
    });
});

describe('SiteContentGeneratorService (landing page)', () => {
    it('writes every section of the landing page in one call, with no items', async () => {
        const ai = aiDouble();
        const onLogEntry = jest.fn();
        const result = await new SiteContentGeneratorService(ai).generate(
            'landing-page',
            work,
            { ...request, prompt: 'A scheduling tool for small clinics' },
            empty,
            { onLogEntry },
        );

        expect(result.success).toBe(true);
        expect(result.outputs.items).toEqual([]);
        expect(ai.askJson).toHaveBeenCalledTimes(1);
        expect(ai.askJson.mock.calls[0][1]).toBe(siteCopySchema);
        expect(ai.askJson.mock.calls[0][0]).toContain('A scheduling tool for small clinics');
        expect(ai.askJson.mock.calls[0][2]).toEqual({ routing: { complexity: 'complex' } });
        const site = result.outputs.extra?.[SITE_CONTENT_OUTPUT_KEY] as SiteContent;
        expect(site).toMatchObject({ kind: 'landing-page', name: 'Rooted' });
        expect(site.about).toMatchObject({ title: 'Gardening for people without gardens' });
        expect(onLogEntry).toHaveBeenCalledWith(
            expect.objectContaining({ event: 'step_completed', stepName: 'Landing page copy' }),
        );
    });

    it('keeps the copy when the model sends nulls or a misshapen About page', async () => {
        const copy = {
            ...blogSiteCopy(),
            author: null,
            hero: { ...blogSiteCopy().hero, badge: null },
            about: { eyebrow: null, values: null, body: 42 },
        };
        const ai = {
            askJson: jest.fn(
                async (_prompt: string, schema: { parse: (v: unknown) => unknown }) => ({
                    // As the facade does: the model's JSON goes through the schema.
                    result: schema.parse(copy),
                }),
            ),
        } as unknown as AiFacadeService;

        const result = await new SiteContentGeneratorService(ai).generate(
            'landing-page',
            work,
            request,
            empty,
        );

        expect(result.success).toBe(true);
        const site = result.outputs.extra?.[SITE_CONTENT_OUTPUT_KEY] as SiteContent;
        expect(site.about).toBeUndefined();
        expect(site.hero.badge).toBeUndefined();
        expect(site.author).toBe('The Rooted team');
    });

    it('rewrites the copy on an update run too (a landing page has nothing else)', async () => {
        const ai = aiDouble();
        const existing = { ...empty, items: [] };
        const result = await new SiteContentGeneratorService(ai).generate(
            'landing-page',
            work,
            request,
            existing,
        );
        expect(result.outputs.extra?.[SITE_CONTENT_OUTPUT_KEY]).toBeDefined();
    });

    it('fails the run with the model error', async () => {
        const ai = {
            askJson: jest.fn().mockRejectedValue(new Error('Insufficient credits')),
        } as unknown as AiFacadeService;
        const result = await new SiteContentGeneratorService(ai).generate(
            'landing-page',
            work,
            request,
            empty,
        );
        expect(result).toMatchObject({ success: false, failedStep: 'site-copy' });
        expect((result.error as Error).message).toBe('Insufficient credits');
    });

    it('fails the run with the model error when the site copy cannot be written', async () => {
        const ai = {
            askJson: jest.fn().mockRejectedValue(new Error('Insufficient credits')),
        } as unknown as AiFacadeService;
        const result = await new SiteContentGeneratorService(ai).generate(
            'blog',
            work,
            request,
            empty,
        );
        expect(result).toMatchObject({ success: false, failedStep: 'site-copy' });
        expect((result.error as Error).message).toBe('Insufficient credits');
    });

    it('stops on cancellation instead of reporting a failed run', async () => {
        const controller = new AbortController();
        const ai = {
            askJson: jest.fn(async () => {
                controller.abort();
                throw createGenerationCancelledError();
            }),
        } as unknown as AiFacadeService;
        await expect(
            new SiteContentGeneratorService(ai).generate('blog', work, request, empty, {
                signal: controller.signal,
            }),
        ).rejects.toThrow();
    });
});

describe('SiteContentGeneratorService (website)', () => {
    it('writes the home-page copy and the first pages, published under /pages', async () => {
        const ai = aiDouble();
        const result = await new SiteContentGeneratorService(ai).generate(
            'website',
            work,
            { ...request, prompt: 'A physiotherapy practice in Lisbon' },
            empty,
        );

        expect(result.success).toBe(true);
        expect(result.outputs.items).toHaveLength(WEBSITE_FIRST_RUN_PAGES);
        expect(result.outputs.items[0]).toMatchObject({
            slug: 'soil-basics',
            source_url: '/pages/soil-basics',
            markdown: expect.stringContaining('## Part one'),
        });
        const site = result.outputs.extra?.[SITE_CONTENT_OUTPUT_KEY] as SiteContent;
        expect(site).toMatchObject({ kind: 'website', name: 'Rooted' });
        expect(site.nav.map((l) => l.href)).toEqual([
            '/#features',
            '/pricing',
            '/about',
            '/contact',
        ]);
        const prompts = ai.askJson.mock.calls.map((call) => call[0] as string);
        expect(prompts[0]).toContain('business website');
        expect(prompts[1]).toContain(`Plan ${WEBSITE_FIRST_RUN_PAGES} new pages`);
        expect(prompts[2]).toMatch(/^You are writing one page of a business website\./);
        expect(ai.askJson).toHaveBeenCalledTimes(2 + WEBSITE_FIRST_RUN_PAGES);
    });

    it('adds pages on an update run, names a failed page, and keeps the stored copy', async () => {
        const existing: ExistingItems = {
            ...empty,
            items: [
                {
                    name: 'Soil basics',
                    slug: 'soil-basics',
                    description: '',
                    source_url: '/pages/soil-basics',
                    category: 'services',
                    tags: [],
                },
            ],
        };
        const result = await new SiteContentGeneratorService(
            aiDouble({ failBodyFor: ['Watering'] }),
        ).generate('website', work, request, existing);

        expect(result.success).toBe(true);
        expect(result.outputs.extra).toBeUndefined();
        expect(result.outputs.items.map((i) => i.slug)).toEqual(['herb-walls']);
        expect(WEBSITE_UPDATE_RUN_PAGES).toBe(2);
        expect(result.warnings).toEqual([
            expect.stringContaining('Page "Watering" was not written'),
        ]);
    });
});
