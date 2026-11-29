import { blogPostPlan, blogSiteCopy } from './__tests__/fixtures';
import {
    buildBlogSiteContent,
    buildEntryItem,
    buildSiteAbout,
    buildSiteContent,
    entrySlug,
    clip,
    sectionId,
    selectPlannedEntries,
    taxonomyForEntries,
} from './site-content.normalize';
import { SITE_CONTENT_VERSION, SITE_FEATURE_ICONS } from './site-content.types';

/** Every route the `web` template ships. */
const WEB_TEMPLATE_ROUTES = new Set([
    '/',
    '/#features',
    '/#how-it-works',
    '/blog',
    '/about',
    '/pricing',
    '/contact',
]);

describe('site content normalization', () => {
    describe('buildBlogSiteContent', () => {
        const site = buildBlogSiteContent(blogSiteCopy(), 'Fallback', 2026);

        it('stores the versioned blog contract', () => {
            expect(site).toMatchObject({
                version: SITE_CONTENT_VERSION,
                kind: 'blog',
                name: 'Rooted',
            });
            expect(site.author).toBe('The Rooted team');
        });

        it('links only to routes the web template has', () => {
            const links = [
                ...site.nav,
                site.cta,
                site.hero.primary,
                site.hero.secondary!,
                site.finalCta.primary,
                ...site.pricing.plans.map((p) => p.cta),
                ...site.footer.columns.flatMap((c) => c.links),
            ];
            for (const link of links) {
                expect(WEB_TEMPLATE_ROUTES.has(link.href)).toBe(true);
            }
            expect(site.footer.social).toEqual([]);
        });

        it('maps feature icons onto the ones the template ships, falling back to Sparkles', () => {
            expect(site.features.items.map((i) => i.icon)).toEqual(['Sparkles', 'Sparkles', 'Zap']);
            for (const item of site.features.items) {
                expect(SITE_FEATURE_ICONS).toContain(item.icon);
            }
        });

        it('drops duplicate titles (they are React keys in the template)', () => {
            expect(site.features.items.map((i) => i.title)).toEqual([
                'Containers',
                'Herbs',
                'Fast crops',
            ]);
            expect(site.pricing.plans[1].features).toEqual(['Digest']);
        });

        it('sends free plans to the blog and paid ones to contact', () => {
            expect(site.pricing.plans.map((p) => p.cta.href)).toEqual(['/blog', '/contact']);
            expect(site.pricing.plans[1]).toMatchObject({ period: '/mo', highlighted: true });
        });

        it('falls back to the Work name and a team byline', () => {
            const fallback = buildBlogSiteContent(
                blogSiteCopy({ name: '   ', author: ' ' }),
                'Green Notes',
                2026,
            );
            expect(fallback.name).toBe('Green Notes');
            expect(fallback.author).toBe('The Green Notes team');
            expect(fallback.footer.legal).toBe('© 2026 Green Notes. All rights reserved.');
        });
    });

    describe('buildSiteContent for a landing page', () => {
        const site = buildSiteContent(
            'landing-page',
            blogSiteCopy({ name: 'Acre' }),
            'Fallback',
            2026,
        );

        it('stores a landing-page contract with product navigation and no blog link', () => {
            expect(site).toMatchObject({ kind: 'landing-page', name: 'Acre' });
            expect(site.nav.map((l) => l.href)).toEqual([
                '/#features',
                '/#how-it-works',
                '/pricing',
                '/about',
            ]);
            expect(site.cta).toEqual({ label: 'Get started', href: '/contact' });
            expect(site.hero.secondary).toEqual({
                label: 'See how it works',
                href: '/#how-it-works',
            });
            expect(site.footer.columns.map((c) => c.title)).toEqual(['Product', 'Acre']);
        });

        it('links only to routes the web template has', () => {
            const links = [
                ...site.nav,
                site.cta,
                site.hero.primary,
                site.hero.secondary!,
                site.finalCta.primary,
                ...site.pricing.plans.map((p) => p.cta),
                ...site.footer.columns.flatMap((c) => c.links),
            ];
            for (const link of links) {
                expect(WEB_TEMPLATE_ROUTES.has(link.href)).toBe(true);
                expect(link.href).not.toBe('/blog');
            }
        });

        it('sends every plan to contact', () => {
            expect(site.pricing.plans.map((p) => p.cta)).toEqual([
                { label: 'Get started', href: '/contact' },
                { label: 'Contact us', href: '/contact' },
            ]);
        });
    });

    describe('entrySlug', () => {
        it('slugifies Latin titles and trims leading and trailing separators', () => {
            expect(entrySlug('Soil basics: pots & beds')).toBe('soil-basics-pots-beds');
            expect(entrySlug('🚀 Launch day recap')).toBe('launch-day-recap');
            expect(entrySlug('Café au lait')).toBe('cafe-au-lait');
        });

        it('falls back to a stable hash for titles slugify cannot keep', () => {
            const russian = entrySlug('Как начать бегать');
            expect(russian).toMatch(/^post-[0-9a-f]{8}$/);
            expect(entrySlug('Как начать бегать')).toBe(russian);
            expect(entrySlug('Ελληνική κουζίνα')).not.toBe(russian);
            expect(entrySlug('初心者のための家庭菜園')).toMatch(/^post-[0-9a-f]{8}$/);
        });
    });

    describe('sectionId (knowledge-base categories)', () => {
        it('keeps the slug of a Latin section name', () => {
            expect(sectionId('Getting started')).toBe('getting-started');
            expect(sectionId('How-to guides')).toBe('how-to-guides');
        });

        it('gives sections in other scripts distinct, stable ids', () => {
            const start = sectionId('Начало работы');
            const reference = sectionId('Справочник');
            expect(start).toMatch(/^section-[0-9a-f]{8}$/);
            expect(reference).toMatch(/^section-[0-9a-f]{8}$/);
            expect(start).not.toBe(reference);
            expect(sectionId('入门指南')).not.toBe(sectionId('参考'));
            // Stable across runs, and case-insensitive like the template's grouping.
            expect(sectionId('  начало работы ')).toBe(start);
        });

        it('is used only where it is passed: blog and website keep slugifyText', () => {
            const [entry] = selectPlannedEntries(
                {
                    entries: [
                        { title: 'Как начать', description: 'd', category: 'Начало', tags: [] },
                    ],
                },
                new Set(),
                1,
            );
            expect(buildEntryItem(entry, 'Body.', 0, '/pages').category).toBe('');
            expect(buildEntryItem(entry, 'Body.', 0, '/pages', sectionId).category).toBe(
                sectionId('Начало'),
            );
            expect(taxonomyForEntries([entry], sectionId).categories).toEqual([
                { id: sectionId('Начало'), name: 'Начало' },
            ]);
        });
    });

    describe('About page copy', () => {
        it('keeps the paragraphs and unique value cards the template shows', () => {
            expect(buildBlogSiteContent(blogSiteCopy(), 'Rooted', 2026).about).toEqual({
                eyebrow: 'Why Rooted',
                title: 'Gardening for people without gardens',
                body: ['Most advice assumes a backyard.', 'This blog starts from a balcony.'],
                values: [
                    { title: 'Tested', description: 'Every tip was tried in a pot first.' },
                    { title: 'Plain', description: 'No jargon.' },
                ],
            });
        });

        it('is left out when the model wrote none, or no paragraph survives', () => {
            expect(buildSiteAbout(undefined)).toBeUndefined();
            expect(buildSiteAbout({ title: 'About', body: ['  ', ''] })).toBeUndefined();
            const site = buildBlogSiteContent(blogSiteCopy({ about: undefined }), 'Rooted', 2026);
            expect(site).not.toHaveProperty('about');
        });

        it('splits a body sent as one string into paragraphs', () => {
            expect(buildSiteAbout({ title: 'About', body: 'First.\n\n  \nSecond.' })).toEqual({
                title: 'About',
                body: ['First.', 'Second.'],
            });
        });

        it('caps paragraphs and value cards, and drops cards missing a half', () => {
            const about = buildSiteAbout({
                title: '',
                body: ['1', '2', '3', '4', '5'],
                values: [
                    { title: 'A', description: 'a' },
                    { title: 'B', description: '' },
                    { title: 'C', description: 'c' },
                    { title: 'D', description: 'd' },
                    { title: 'E', description: 'e' },
                ],
            });
            expect(about).toEqual({
                title: '',
                body: ['1', '2', '3', '4'],
                values: [
                    { title: 'A', description: 'a' },
                    { title: 'C', description: 'c' },
                    { title: 'D', description: 'd' },
                ],
            });
        });
    });

    describe('buildSiteContent for a website', () => {
        const site = buildSiteContent('website', blogSiteCopy({ name: 'Mend' }), 'Fallback', 2026);

        it('links to services, pricing, about and contact only', () => {
            expect(site).toMatchObject({ kind: 'website', name: 'Mend' });
            const links = [
                ...site.nav,
                site.cta,
                site.hero.primary,
                site.hero.secondary!,
                site.finalCta.primary,
                ...site.pricing.plans.map((p) => p.cta),
                ...site.footer.columns.flatMap((c) => c.links),
            ];
            for (const link of links) {
                expect(WEB_TEMPLATE_ROUTES.has(link.href)).toBe(true);
                expect(link.href).not.toBe('/blog');
            }
            expect(site.pricing.plans.every((p) => p.cta.href === '/contact')).toBe(true);
        });
    });

    describe('buildSiteContent for a knowledge base', () => {
        const { testimonials: _t, plans: _p, ...kbCopy } = blogSiteCopy({ name: 'Kiln Notes' });
        const site = buildSiteContent('knowledge-base', kbCopy, 'Fallback', 2026);

        it('links to the articles index, topics, about and contact only', () => {
            expect(site).toMatchObject({ kind: 'knowledge-base', name: 'Kiln Notes' });
            const links = [
                ...site.nav,
                site.cta,
                site.hero.primary,
                site.hero.secondary!,
                site.finalCta.primary,
                ...site.footer.columns.flatMap((c) => c.links),
            ];
            for (const link of links) {
                expect([...WEB_TEMPLATE_ROUTES, '/pages']).toContain(link.href);
                expect(link.href).not.toBe('/blog');
                expect(link.href).not.toBe('/pricing');
            }
            expect(site.nav[0]).toEqual({ label: 'Articles', href: '/pages' });
            expect(site.cta).toEqual({ label: 'Browse articles', href: '/pages' });
        });

        it('writes no plans and no testimonials, so the template hides both sections', () => {
            expect(site.pricing).toEqual({ eyebrow: '', title: '', subtitle: '', plans: [] });
            expect(site.testimonials).toEqual({ eyebrow: '', title: '', items: [] });
            expect(site.features.items.length).toBeGreaterThan(0);
            expect(site.faq.items.length).toBeGreaterThan(0);
        });

        it('drops plans and testimonials a model sent anyway', () => {
            const withExtras = buildSiteContent(
                'knowledge-base',
                blogSiteCopy({ name: 'Kiln Notes' }),
                'Fallback',
                2026,
            );
            expect(withExtras.pricing.plans).toEqual([]);
            expect(withExtras.testimonials.items).toEqual([]);
            expect(withExtras).toEqual(site);
        });

        it('leaves the other kinds their plans and testimonials', () => {
            for (const kind of ['blog', 'website', 'landing-page'] as const) {
                const other = buildSiteContent(kind, blogSiteCopy(), 'Fallback', 2026);
                expect(other.pricing.plans.length).toBeGreaterThan(0);
                expect(other.testimonials.items.length).toBeGreaterThan(0);
            }
        });
    });

    it('publishes a website page under /pages', () => {
        const [page] = selectPlannedEntries(blogPostPlan(['Sports injuries']), new Set(), 1);
        expect(buildEntryItem(page, 'Body.', 0, '/pages').source_url).toBe(
            '/pages/sports-injuries',
        );
    });

    it('clips at a word boundary', () => {
        expect(clip('one two three four', 10)).toBe('one two…');
        expect(clip('  short  ', 10)).toBe('short');
        expect(clip(undefined, 10)).toBe('');
    });

    describe('selectPlannedEntries', () => {
        it('drops posts that repeat an existing or another planned slug, and caps the count', () => {
            const plan = blogPostPlan([
                'Soil basics',
                'Soil Basics!',
                'Herb walls',
                'Old post',
                'Fourth',
                'Fifth',
            ]);
            const picked = selectPlannedEntries(plan, new Set(['old-post']), 3);
            expect(picked.map((p) => p.title)).toEqual(['Soil basics', 'Herb walls', 'Fourth']);
        });
    });

    describe('buildEntryItem', () => {
        const [post] = selectPlannedEntries(blogPostPlan(['Soil Basics for Pots']), new Set(), 1);

        it('stores category and tags as slug ids, like the item pipeline', () => {
            const item = buildEntryItem(post, 'Body text.', 4);
            expect(item).toMatchObject({
                name: 'Soil Basics for Pots',
                slug: 'soil-basics-for-pots',
                source_url: '/blog/soil-basics-for-pots',
                category: 'containers',
                tags: ['balcony', 'beginners'],
                order: 4,
                markdown: 'Body text.',
            });
        });

        it('removes a leading H1 that repeats the title', () => {
            expect(buildEntryItem(post, '# Soil basics for pots\n\nBody.', 0).markdown).toBe(
                'Body.',
            );
            expect(buildEntryItem(post, '# Another heading\n\nBody.', 0).markdown).toBe(
                '# Another heading\n\nBody.',
            );
        });
    });

    it('builds categories and tags with ids and display names', () => {
        const posts = selectPlannedEntries(blogPostPlan(['A', 'B', 'C']), new Set(), 3);
        expect(taxonomyForEntries(posts)).toEqual({
            categories: [
                { id: 'containers', name: 'Containers' },
                { id: 'herbs', name: 'Herbs' },
            ],
            tags: [
                { id: 'balcony', name: 'Balcony' },
                { id: 'beginners', name: 'Beginners' },
            ],
        });
    });
});
