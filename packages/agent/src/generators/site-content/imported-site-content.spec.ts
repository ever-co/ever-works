import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import * as yaml from 'yaml';
import { DataRepository } from '../data-generator/data-repository';
import { blogSiteCopy } from './__tests__/fixtures';
import { readImportedDataRepositoryContent } from './imported-site-content';
import { buildSiteContent } from './site-content.normalize';
import { SITE_FEATURE_ICONS, type SiteContent } from './site-content.types';

describe('readImportedDataRepositoryContent', () => {
    let dir: string;
    let logger: { warn: jest.Mock };

    beforeEach(async () => {
        dir = await mkdtemp(path.join(tmpdir(), 'imported-site-content-'));
        logger = { warn: jest.fn() };
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    const writeSiteYml = (content: unknown) =>
        writeFile(
            path.join(dir, 'site.yml'),
            typeof content === 'string' ? content : yaml.stringify(content),
        );
    const writeItem = async (slug: string) => {
        await mkdir(path.join(dir, 'data', slug), { recursive: true });
        await writeFile(
            path.join(dir, 'data', slug, `${slug}.yml`),
            yaml.stringify({
                name: 'First post',
                description: 'A post.',
                source_url: `/blog/${slug}`,
            }),
        );
    };
    const read = async (kind: string) =>
        readImportedDataRepositoryContent(
            await DataRepository.create(dir),
            { kind, name: 'Kiln' },
            logger,
        );
    const allStrings = (value: unknown): string[] =>
        typeof value === 'string'
            ? [value]
            : value && typeof value === 'object'
              ? Object.values(value).flatMap(allStrings)
              : [];

    it('rebuilds a copy for the Work kind: its text is kept, its links, icons and nav are the kind layout', async () => {
        const blog = buildSiteContent('blog', blogSiteCopy({ name: 'Kiln & Co' }), 'Kiln & Co');
        // An untrusted source: a script link, an icon the template does not ship, a domain.
        const hostile = {
            ...blog,
            domain: 'evil.example',
            hero: { ...blog.hero, primary: { label: 'Go', href: 'javascript:alert(1)' } },
            nav: [{ label: 'Out', href: 'https://evil.example' }],
            features: {
                ...blog.features,
                items: blog.features.items.map((item) => ({ ...item, icon: 'Skull' })),
            },
        };
        await writeSiteYml(hostile);

        const { siteContent, items } = await read('landing-page');

        expect(items).toEqual([]);
        const landing = buildSiteContent(
            'landing-page',
            blogSiteCopy({ name: 'Kiln & Co' }),
            'Kiln & Co',
        );
        expect(siteContent).toMatchObject({
            version: 1,
            kind: 'landing-page',
            name: 'Kiln & Co',
            domain: '',
            tagline: blog.tagline,
            nav: landing.nav,
            cta: landing.cta,
            footer: landing.footer,
        });
        expect(siteContent!.hero).toEqual(landing.hero);
        for (const item of siteContent!.features.items) {
            expect(SITE_FEATURE_ICONS).toContain(item.icon);
        }
        const strings = allStrings(siteContent);
        expect(strings.some((value) => /javascript:|evil\.example/.test(value))).toBe(false);
        expect(logger.warn).not.toHaveBeenCalled();
    });

    it('gives back a generated copy of the same kind as it was', async () => {
        const kb = buildSiteContent('knowledge-base', blogSiteCopy({ name: 'Kiln' }), 'Kiln');
        await writeSiteYml(kb);
        await writeItem('first-post');

        const { siteContent, items } = await read('knowledge-base');

        expect(siteContent).toEqual(kb);
        // A knowledge base has neither testimonials nor plans; still a whole copy.
        expect(siteContent).toMatchObject({ pricing: { plans: [] }, testimonials: { items: [] } });
        expect(items.map((item) => item.slug)).toEqual(['first-post']);
    });

    it.each([
        ['does not parse', 'name: [unclosed', /cannot be read/],
        ['is of another version', { version: 2, name: 'Kiln' }, /not a version 1 site copy/],
        ['is a partial copy', { version: 1, kind: 'blog', name: 'Kiln' }, /not a whole site copy/],
    ])('leaves a copy that %s behind, with a warning', async (_label, content, reason) => {
        await writeSiteYml(content);

        const { siteContent } = await read('blog');

        expect(siteContent).toBeNull();
        expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(reason));
    });

    it('answers no copy and no items for an empty content-kind source, without a warning', async () => {
        await expect(read('website')).resolves.toEqual({ items: [], siteContent: null });
        expect(logger.warn).not.toHaveBeenCalled();
    });

    it.each(['directory', 'awesome-repo', 'store'])(
        '%s: copies items only, never reads site.yml, and still fails without a data folder',
        async (kind) => {
            const site: SiteContent = buildSiteContent('blog', blogSiteCopy(), 'Kiln');
            await writeSiteYml(site);

            await expect(read(kind)).rejects.toMatchObject({ code: 'ENOENT' });

            await writeItem('first-post');
            const content = await read(kind);
            expect(content.siteContent).toBeNull();
            expect(content.items).toHaveLength(1);
        },
    );
});
