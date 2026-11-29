import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, symlink } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import * as yaml from 'yaml';
import type { GitFacadeService } from '../../facades/git.facade';
import type { Work } from '../../entities/work.entity';
import type { User } from '../../entities/user.entity';
import type { WebsiteTemplateResolverService } from '../website-generator/website-template-resolver.service';
import { getWebsiteTemplateConfig } from '../website-generator/config/website-template.config';
import { blogSiteCopy } from './__tests__/fixtures';
import { buildBlogSiteContent, buildSiteContent } from './site-content.normalize';
import {
    SiteContentWebsiteRendererService,
    isWebTemplate,
} from './site-content-website-renderer.service';
import {
    WEB_TEMPLATE_BLOG_DIR,
    WEB_TEMPLATE_PAGES_DIR,
    WEB_TEMPLATE_SITE_CONFIG_PATH,
} from './web-template.render';

const TEMPLATE_SITE_CONFIG = readFileSync(
    path.join(__dirname, '__fixtures__', 'web-template.site.config.ts.txt'),
    'utf-8',
);

function workOf(kind: string): Work {
    return {
        id: 'work-1',
        slug: 'rooted',
        kind,
        gitProvider: 'github',
        user: { id: 'owner-1' },
        getRepoOwner: () => 'acme-org',
        getDataRepo: () => 'rooted-data',
        getWebsiteRepo: () => 'rooted-website',
        resolveCommitter: () => ({ name: 'Bot', email: 'bot@example.com' }),
    } as unknown as Work;
}

describe('SiteContentWebsiteRendererService', () => {
    let root: string;
    let dataDir: string;
    let websiteDir: string;
    let gitFacade: Record<string, jest.Mock>;
    let resolver: { resolveForWork: jest.Mock };
    const user = { id: 'user-1' } as User;

    beforeEach(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'site-content-render-'));
        dataDir = path.join(root, 'data');
        websiteDir = path.join(root, 'website');

        // The data repository a blog generation leaves behind.
        await mkdir(path.join(dataDir, 'data', 'soil-basics'), { recursive: true });
        await writeFile(
            path.join(dataDir, 'site.yml'),
            yaml.stringify(buildBlogSiteContent(blogSiteCopy(), 'Rooted', 2026)),
        );
        await writeFile(
            path.join(dataDir, 'data', 'soil-basics', 'soil-basics.yml'),
            yaml.stringify({
                name: 'Soil basics',
                description: 'What goes in a pot.',
                category: 'containers',
                tags: ['balcony'],
                source_url: '/blog/soil-basics',
                updated_at: '2026-11-28 10:00',
            }),
        );
        await writeFile(
            path.join(dataDir, 'data', 'soil-basics', 'soil-basics.md'),
            'Opening.\n\n## Mix\n',
        );

        // The website repository right after a template sync.
        await mkdir(path.join(websiteDir, path.dirname(WEB_TEMPLATE_SITE_CONFIG_PATH)), {
            recursive: true,
        });
        await mkdir(path.join(websiteDir, WEB_TEMPLATE_BLOG_DIR), { recursive: true });
        await writeFile(path.join(websiteDir, WEB_TEMPLATE_SITE_CONFIG_PATH), TEMPLATE_SITE_CONFIG);
        await writeFile(
            path.join(websiteDir, WEB_TEMPLATE_BLOG_DIR, 'introducing-acme.md'),
            '---\ntitle: Acme\n---\n',
        );
        await writeFile(path.join(websiteDir, WEB_TEMPLATE_BLOG_DIR, 'notes.txt'), 'not a post');

        gitFacade = {
            cloneOrPull: jest.fn(async ({ repo }: { repo: string }) =>
                repo === 'rooted-data' ? dataDir : websiteDir,
            ),
            getStatus: jest.fn().mockResolvedValue([{ path: WEB_TEMPLATE_SITE_CONFIG_PATH }]),
            addAll: jest.fn().mockResolvedValue(undefined),
            commit: jest.fn().mockResolvedValue('abc123'),
            push: jest.fn().mockResolvedValue(undefined),
            removeLocalDir: jest.fn().mockResolvedValue(undefined),
        };
        resolver = { resolveForWork: jest.fn().mockResolvedValue(getWebsiteTemplateConfig('web')) };
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    const renderer = () =>
        new SiteContentWebsiteRendererService(
            gitFacade as unknown as GitFacadeService,
            resolver as unknown as WebsiteTemplateResolverService,
        );

    it('renders a blog into the web template and pushes it', async () => {
        const result = await renderer().render(workOf('blog'), user);

        expect(result).toEqual({ rendered: true, filesChanged: 1, commitSha: 'abc123' });
        const siteConfig = await readFile(
            path.join(websiteDir, WEB_TEMPLATE_SITE_CONFIG_PATH),
            'utf-8',
        );
        expect(siteConfig).toContain('"name": "Rooted"');
        expect(siteConfig).not.toContain('Acme');

        const blogFiles = await readdir(path.join(websiteDir, WEB_TEMPLATE_BLOG_DIR));
        expect(blogFiles.sort()).toEqual(['notes.txt', 'soil-basics.md']);
        const post = await readFile(
            path.join(websiteDir, WEB_TEMPLATE_BLOG_DIR, 'soil-basics.md'),
            'utf-8',
        );
        expect(post).toBe(
            '---\ntitle: "Soil basics"\ndescription: "What goes in a pot."\ndate: "2026-11-28"\n' +
                'author: "The Rooted team"\n---\n\nOpening.\n\n## Mix\n',
        );

        expect(gitFacade.cloneOrPull).toHaveBeenCalledWith(
            expect.objectContaining({ owner: 'acme-org', repo: 'rooted-data' }),
            { userId: 'owner-1', providerId: 'github', workId: 'work-1' },
        );
        // A fresh working copy of its own, on the template's branch, removed afterwards.
        expect(gitFacade.cloneOrPull).toHaveBeenCalledWith(
            expect.objectContaining({
                owner: 'acme-org',
                repo: 'rooted-website',
                branch: 'main',
                checkoutKey: 'work:work-1:site-content-render',
            }),
            expect.any(Object),
        );
        expect(gitFacade.removeLocalDir).toHaveBeenCalledTimes(2);
        expect(gitFacade.removeLocalDir).toHaveBeenLastCalledWith(
            'github',
            'acme-org',
            'rooted-website',
            'work:work-1:site-content-render',
        );
        expect(gitFacade.commit).toHaveBeenCalledWith(
            'github',
            websiteDir,
            'content: render the generated blog from the data repository',
            { name: 'Bot', email: 'bot@example.com' },
        );
        expect(gitFacade.push).toHaveBeenCalledWith({ dir: websiteDir }, expect.any(Object));
    });

    it('does not publish, or even parse, items a landing page kept from before', async () => {
        await writeFile(
            path.join(dataDir, 'site.yml'),
            yaml.stringify(
                buildSiteContent('landing-page', blogSiteCopy({ name: 'Acre' }), 'Acre', 2026),
            ),
        );
        // A leftover directory item that no longer parses.
        await writeFile(
            path.join(dataDir, 'data', 'soil-basics', 'soil-basics.yml'),
            'name: [unclosed\n',
        );

        await expect(renderer().render(workOf('landing-page'), user)).resolves.toMatchObject({
            rendered: true,
        });
        expect(await readdir(path.join(websiteDir, WEB_TEMPLATE_BLOG_DIR))).toEqual(['notes.txt']);
    });

    it('renders a landing page: its copy, and none of the template sample posts', async () => {
        await writeFile(
            path.join(dataDir, 'site.yml'),
            yaml.stringify(
                buildSiteContent('landing-page', blogSiteCopy({ name: 'Acre' }), 'Acre', 2026),
            ),
        );
        await rm(path.join(dataDir, 'data'), { recursive: true });

        const result = await renderer().render(workOf('landing-page'), user);

        expect(result).toMatchObject({ rendered: true });
        const siteConfig = await readFile(
            path.join(websiteDir, WEB_TEMPLATE_SITE_CONFIG_PATH),
            'utf-8',
        );
        expect(siteConfig).toContain('"name": "Acre"');
        expect(siteConfig).toContain('"href": "/#how-it-works"');
        expect(siteConfig).not.toContain('Acme');
        expect(await readdir(path.join(websiteDir, WEB_TEMPLATE_BLOG_DIR))).toEqual(['notes.txt']);
        expect(gitFacade.commit).toHaveBeenCalledWith(
            'github',
            websiteDir,
            'content: render the generated landing-page from the data repository',
            expect.any(Object),
        );
    });

    it('fails, before cloning the website, when a post no longer parses', async () => {
        await writeFile(
            path.join(dataDir, 'data', 'soil-basics', 'soil-basics.yml'),
            'name: [unclosed\n',
        );

        await expect(renderer().render(workOf('blog'), user)).rejects.toThrow();
        // Only the data repository was read; the website was not touched.
        expect(gitFacade.cloneOrPull).toHaveBeenCalledTimes(1);
        expect(gitFacade.push).not.toHaveBeenCalled();
    });

    it('prepare reads without touching the website, and says why it skips', async () => {
        const plan = await renderer().prepare(workOf('blog'), user);
        expect(plan).toMatchObject({ profile: 'blog', template: { id: 'web', branch: 'main' } });
        expect(gitFacade.cloneOrPull).toHaveBeenCalledTimes(1);
        await expect(renderer().prepare(workOf('directory'), user)).resolves.toEqual({
            skipped: 'directory-kind',
        });
    });

    it('renders a website: its copy, its pages in the pages folder, and no sample posts', async () => {
        await writeFile(
            path.join(dataDir, 'site.yml'),
            yaml.stringify(
                buildSiteContent('website', blogSiteCopy({ name: 'Mend' }), 'Mend', 2026),
            ),
        );

        const result = await renderer().render(workOf('website'), user);

        expect(result).toMatchObject({ rendered: true });
        const siteConfig = await readFile(
            path.join(websiteDir, WEB_TEMPLATE_SITE_CONFIG_PATH),
            'utf-8',
        );
        expect(siteConfig).toContain('"name": "Mend"');
        expect(await readdir(path.join(websiteDir, WEB_TEMPLATE_BLOG_DIR))).toEqual(['notes.txt']);
        expect(
            await readFile(
                path.join(websiteDir, WEB_TEMPLATE_PAGES_DIR, 'soil-basics.md'),
                'utf-8',
            ),
        ).toBe(
            '---\ntitle: "Soil basics"\ndescription: "What goes in a pot."\n---\n\nOpening.\n\n## Mix\n',
        );
    });

    it('writes each website page with its planned order', async () => {
        await writeFile(
            path.join(dataDir, 'site.yml'),
            yaml.stringify(
                buildSiteContent('website', blogSiteCopy({ name: 'Mend' }), 'Mend', 2026),
            ),
        );
        await writeFile(
            path.join(dataDir, 'data', 'soil-basics', 'soil-basics.yml'),
            yaml.stringify({
                name: 'Soil basics',
                description: 'What goes in a pot.',
                category: 'services',
                tags: [],
                source_url: '/pages/soil-basics',
                order: 3,
                updated_at: '2026-11-28 10:00',
            }),
        );

        await renderer().render(workOf('website'), user);

        expect(
            await readFile(
                path.join(websiteDir, WEB_TEMPLATE_PAGES_DIR, 'soil-basics.md'),
                'utf-8',
            ),
        ).toContain('\norder: 3\n---');
    });

    describe('a knowledge base', () => {
        beforeEach(async () => {
            const { testimonials: _t, plans: _p, ...copy } = blogSiteCopy({ name: 'Kiln Notes' });
            await writeFile(
                path.join(dataDir, 'site.yml'),
                yaml.stringify(buildSiteContent('knowledge-base', copy, 'Kiln Notes', 2026)),
            );
            await writeFile(
                path.join(dataDir, 'categories.yml'),
                yaml.stringify([{ id: 'getting-started', name: 'Getting started' }]),
            );
            await writeFile(
                path.join(dataDir, 'data', 'soil-basics', 'soil-basics.yml'),
                yaml.stringify({
                    name: 'Soil basics',
                    description: 'What goes in a pot.',
                    category: 'getting-started',
                    tags: [],
                    source_url: '/pages/soil-basics',
                    order: 0,
                    updated_at: '2026-11-28 10:00',
                }),
            );
            await mkdir(path.join(dataDir, 'data', 'kiln-cones'), { recursive: true });
            await writeFile(
                path.join(dataDir, 'data', 'kiln-cones', 'kiln-cones.yml'),
                yaml.stringify({
                    name: 'Kiln cones',
                    description: 'What the numbers mean.',
                    category: ['reference'],
                    tags: [],
                    source_url: '/pages/kiln-cones',
                    order: 1,
                    updated_at: '2026-11-28 10:00',
                }),
            );
            await writeFile(path.join(dataDir, 'data', 'kiln-cones', 'kiln-cones.md'), 'Cones.\n');
        });

        it('writes its articles as pages with their section, and no sample posts', async () => {
            const indexFile = path.join(websiteDir, 'apps', 'web', 'app', 'pages', 'page.tsx');
            await mkdir(path.dirname(indexFile), { recursive: true });
            await writeFile(indexFile, 'export default function Index() {}\n');

            const result = await renderer().render(workOf('knowledge-base'), user);

            expect(result).toMatchObject({ rendered: true });
            expect(await readdir(path.join(websiteDir, WEB_TEMPLATE_BLOG_DIR))).toEqual([
                'notes.txt',
            ]);
            expect(
                await readFile(
                    path.join(websiteDir, WEB_TEMPLATE_PAGES_DIR, 'soil-basics.md'),
                    'utf-8',
                ),
            ).toBe(
                '---\ntitle: "Soil basics"\ndescription: "What goes in a pot."\n' +
                    'section: "Getting started"\norder: 0\n---\n\nOpening.\n\n## Mix\n',
            );
            // A category the data repository does not list keeps its stored id.
            expect(
                await readFile(
                    path.join(websiteDir, WEB_TEMPLATE_PAGES_DIR, 'kiln-cones.md'),
                    'utf-8',
                ),
            ).toContain('\nsection: "reference"\norder: 1\n');
            const siteConfig = await readFile(
                path.join(websiteDir, WEB_TEMPLATE_SITE_CONFIG_PATH),
                'utf-8',
            );
            expect(siteConfig).toContain('"name": "Kiln Notes"');
            expect(siteConfig).toContain('"href": "/pages"');
        });

        it('points its /pages links at the home page on a template without the index', async () => {
            await renderer().render(workOf('knowledge-base'), user);
            const siteConfig = await readFile(
                path.join(websiteDir, WEB_TEMPLATE_SITE_CONFIG_PATH),
                'utf-8',
            );
            expect(siteConfig).not.toContain('"/pages"');
            expect(siteConfig).toContain('"href": "/#features"');
        });

        it('renders when categories.yml is empty, keeping the stored ids as sections', async () => {
            await writeFile(path.join(dataDir, 'categories.yml'), '');

            await expect(renderer().render(workOf('knowledge-base'), user)).resolves.toMatchObject({
                rendered: true,
            });
            expect(
                await readFile(
                    path.join(websiteDir, WEB_TEMPLATE_PAGES_DIR, 'soil-basics.md'),
                    'utf-8',
                ),
            ).toContain('\nsection: "getting-started"\n');
        });

        it('keeps writing a website page without a section', async () => {
            await writeFile(
                path.join(dataDir, 'site.yml'),
                yaml.stringify(
                    buildSiteContent('website', blogSiteCopy({ name: 'Mend' }), 'Mend', 2026),
                ),
            );
            await renderer().render(workOf('website'), user);
            expect(
                await readFile(
                    path.join(websiteDir, WEB_TEMPLATE_PAGES_DIR, 'soil-basics.md'),
                    'utf-8',
                ),
            ).not.toContain('section:');
        });
    });

    it('does not commit when the website already has the content', async () => {
        gitFacade.getStatus.mockResolvedValue([]);
        await expect(renderer().render(workOf('blog'), user)).resolves.toEqual({
            rendered: true,
            filesChanged: 0,
            commitSha: null,
        });
        expect(gitFacade.commit).not.toHaveBeenCalled();
        expect(gitFacade.push).not.toHaveBeenCalled();
    });

    it.each(['directory', 'default', 'awesome-repo', 'store', undefined])(
        'is a no-op for a %p Work',
        async (kind) => {
            await expect(renderer().render(workOf(kind as string), user)).resolves.toEqual({
                rendered: false,
                reason: 'directory-kind',
            });
            expect(resolver.resolveForWork).not.toHaveBeenCalled();
            expect(gitFacade.cloneOrPull).not.toHaveBeenCalled();
        },
    );

    it('leaves a template with no renderer alone (a blog pinned to classic)', async () => {
        resolver.resolveForWork.mockResolvedValue(getWebsiteTemplateConfig('classic'));
        await expect(renderer().render(workOf('blog'), user)).resolves.toEqual({
            rendered: false,
            reason: 'template-not-supported',
        });
        expect(gitFacade.cloneOrPull).not.toHaveBeenCalled();
    });

    it('recognises a catalog copy of the web template by its repository', () => {
        expect(isWebTemplate({ id: 'my-fork', repo: 'web-template' })).toBe(true);
        expect(isWebTemplate({ id: 'web', repo: 'anything' })).toBe(true);
        expect(isWebTemplate({ id: 'classic', repo: 'directory-web-template' })).toBe(false);
    });

    it('does nothing when the data repository has no content yet', async () => {
        await rm(path.join(dataDir, 'site.yml'));
        await rm(path.join(dataDir, 'data'), { recursive: true });
        await expect(renderer().render(workOf('blog'), user)).resolves.toEqual({
            rendered: false,
            reason: 'no-content',
        });
        expect(gitFacade.cloneOrPull).toHaveBeenCalledTimes(1);
    });

    it('refuses to write through a committed link that leaves the website repository', async () => {
        const outside = path.join(root, 'outside');
        await mkdir(outside, { recursive: true });
        await rm(path.join(websiteDir, WEB_TEMPLATE_BLOG_DIR), { recursive: true });
        try {
            await symlink(outside, path.join(websiteDir, WEB_TEMPLATE_BLOG_DIR), 'junction');
        } catch {
            // Creating links can be refused on some Windows setups; nothing to test then.
            return;
        }
        await expect(renderer().render(workOf('blog'), user)).rejects.toThrow(
            /outside the website repository/,
        );
        expect(await readdir(outside)).toEqual([]);
        expect(gitFacade.push).not.toHaveBeenCalled();
    });
});
