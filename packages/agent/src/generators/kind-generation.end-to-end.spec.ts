// The import executor's other steps (markdown, website, source analysis) are
// doubles here; their modules load ESM-only dependencies Jest does not transform.
jest.mock('./markdown-generator/markdown-generator.service', () => ({
    MarkdownGeneratorService: class MarkdownGeneratorService {},
}));
jest.mock('./website-generator/website-generator.service', () => ({
    WebsiteGeneratorService: class WebsiteGeneratorService {},
}));
jest.mock('../import/source-repo-analyzer.service', () => ({
    SourceRepoAnalyzerService: class SourceRepoAnalyzerService {},
}));

import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import * as yaml from 'yaml';
import { Test, TestingModule } from '@nestjs/testing';
import {
    USER_SELECTABLE_WORK_KINDS,
    WORK_KIND_CAPABILITIES,
    normalizeWorkKind,
} from '@ever-works/contracts';
import type { PipelineResult } from '@ever-works/plugin';
import { AiFacadeService } from '../facades/ai.facade';
import { GitFacadeService } from '../facades/git.facade';
import type { Work } from '../entities/work.entity';
import type { User } from '../entities/user.entity';
import { GenerationMethod } from '../items-generator/dto';
import { PipelineOrchestratorService } from '../pipeline';
import { WorkOperationsService } from '../work-operations';
import { CategoryIconService } from '../services/category-icon';
import { WorksConfigService } from '../works-config/services/works-config.service';
import { WorksConfigWriterService } from '../works-config/services/works-config-writer.service';
import { DataGeneratorService } from './data-generator/data-generator.service';
import { ImportExecutorService } from '../import/import-executor.service';
import type { MarkdownGeneratorService } from './markdown-generator/markdown-generator.service';
import type { WebsiteGeneratorService } from './website-generator/website-generator.service';
import type { SourceRepoAnalyzerService } from '../import/source-repo-analyzer.service';
import { STORE_CATALOG_BRIEF } from './data-generator/store-catalog';
import { WebsiteTemplateResolverService } from './website-generator/website-template-resolver.service';
import type { TemplateRepository } from '../database/repositories/template.repository';
import type { UserTemplatePreferenceRepository } from '../database/repositories/user-template-preference.repository';
import { blogPostPlan, blogSiteCopy } from './site-content/__tests__/fixtures';
import {
    BLOG_FIRST_RUN_POSTS,
    BLOG_UPDATE_RUN_POSTS,
    KNOWLEDGE_BASE_FIRST_RUN_ARTICLES,
    KNOWLEDGE_BASE_UPDATE_RUN_ARTICLES,
    SiteContentGeneratorService,
    WEBSITE_FIRST_RUN_PAGES,
    WEBSITE_UPDATE_RUN_PAGES,
} from './site-content/site-content-generator.service';
import { SiteContentWebsiteRendererService } from './site-content/site-content-website-renderer.service';
import type { SiteContent } from './site-content/site-content.types';
import {
    entryBodySchema,
    entryPlanSchema,
    knowledgeBaseCopySchema,
    siteCopySchema,
} from './site-content/site-content.schemas';
import {
    WEB_TEMPLATE_BLOG_DIR,
    WEB_TEMPLATE_PAGES_DIR,
    WEB_TEMPLATE_SITE_CONFIG_PATH,
} from './site-content/web-template.render';

/**
 * Generation that follows the chosen chip, end to end, one test per website
 * kind that has its own generation:
 *
 *   chip -> Work kind          (the web side: `apps/web` `kind-routing.unit.spec.ts`
 *                               pins every chip row onto these kind strings)
 *   -> default website template (`WebsiteTemplateResolverService.resolveForWork`,
 *                               no explicit template and no saved default)
 *   -> generation              (`DataGeneratorService.initialize`, the first run of a
 *                               new Work: the real site-content generator, the real
 *                               data repository on disk and the real `works.yml` writer;
 *                               only the model, the item pipeline and git are doubles)
 *   -> output shape            (what lands in the data repository, and what the
 *                               website step renders into a `web` template repository)
 *
 * The expectations are literal on purpose: routing a kind to another
 * generator, template or output shape must fail here. They are also checked
 * against the capability registry in `@ever-works/contracts`, the vocabulary
 * the web app labels the Work's items with (Posts, Pages, Articles, Products).
 */

// Each case writes and reads two real repositories on disk (well under a second
// alone); the headroom is for a loaded CI runner, where the shared 30s default
// was seen to expire once with the whole generators group running in parallel.
jest.setTimeout(90_000);

const TEMPLATE_SITE_CONFIG = readFileSync(
    path.join(__dirname, 'site-content', '__fixtures__', 'web-template-develop.site.config.ts.txt'),
    'utf-8',
);

/** The keys every `site.yml` carries (the `web` template's `SiteConfig` minus `url`, plus the platform's own). */
const SITE_YML_KEYS = [
    'about',
    'author',
    'cta',
    'description',
    'domain',
    'faq',
    'features',
    'finalCta',
    'footer',
    'hero',
    'kind',
    'logos',
    'name',
    'nav',
    'pricing',
    'steps',
    'tagline',
    'testimonials',
    'version',
];

/** Directory-shaped items the item-pipeline double answers with. */
const PIPELINE_ITEMS = [
    {
        name: 'Stoneware mug',
        description: 'A 350 ml mug. Price: $24.00',
        slug: 'stoneware-mug',
        source_url: 'https://kiln.example/mug',
        category: 'mugs',
        tags: ['stoneware'],
        markdown: 'A mug for the morning.',
    },
    {
        name: 'Serving bowl',
        description: 'A wide bowl for salads.',
        slug: 'serving-bowl',
        source_url: 'https://kiln.example/bowl',
        category: 'bowls',
        tags: ['stoneware'],
        markdown: 'A bowl for the table.',
    },
];

/** The one new item the item-pipeline double finds on a later run. */
const PIPELINE_UPDATE_ITEM = {
    name: 'Bud vase',
    description: 'A small vase. Price: $18.00',
    slug: 'bud-vase',
    source_url: 'https://kiln.example/vase',
    category: 'vases',
    tags: ['stoneware'],
    markdown: 'A vase for one stem.',
};

type Generator = 'site-content' | 'item-pipeline';

interface KindCase {
    kind: string;
    /** Items a later (update) run adds to the first run's. */
    updateItems: number;
    /** The website template a new Work of this kind gets. */
    template: 'web' | 'classic';
    generator: Generator;
    /** `WORK_KIND_CAPABILITIES[kind].items.labelKey`, or null when the kind has no items. */
    itemsLabel: 'posts' | 'pages' | 'articles' | 'products' | 'items' | null;
    /** Items written to `data/` by the first run. */
    items: number;
    /** Where each written item is published (`source_url`). */
    route: RegExp;
    /** The opening line of the model's first (site copy) prompt; null for the item pipeline. */
    copyPrompt: string | null;
    /** What the website step writes into the `web` template repository; null when another template publishes the data repository. */
    website: { blogPosts: number; pages: number; sections: boolean } | null;
}

const KIND_CASES: KindCase[] = [
    {
        kind: 'directory',
        updateItems: 1,
        template: 'classic',
        generator: 'item-pipeline',
        itemsLabel: 'items',
        items: PIPELINE_ITEMS.length,
        route: /^https:\/\//,
        copyPrompt: null,
        website: null,
    },
    {
        kind: 'awesome-repo',
        updateItems: 1,
        template: 'classic',
        generator: 'item-pipeline',
        itemsLabel: 'items',
        items: PIPELINE_ITEMS.length,
        route: /^https:\/\//,
        copyPrompt: null,
        website: null,
    },
    {
        kind: 'store',
        updateItems: 1,
        template: 'classic',
        generator: 'item-pipeline',
        itemsLabel: 'products',
        items: PIPELINE_ITEMS.length,
        route: /^https:\/\//,
        copyPrompt: null,
        website: null,
    },
    {
        kind: 'blog',
        updateItems: BLOG_UPDATE_RUN_POSTS,
        template: 'web',
        generator: 'site-content',
        itemsLabel: 'posts',
        items: BLOG_FIRST_RUN_POSTS,
        route: /^\/blog\/[a-z0-9-]+$/,
        copyPrompt: 'You are the editor launching a new blog.',
        website: { blogPosts: BLOG_FIRST_RUN_POSTS, pages: 0, sections: false },
    },
    {
        kind: 'website',
        updateItems: WEBSITE_UPDATE_RUN_PAGES,
        template: 'web',
        generator: 'site-content',
        itemsLabel: 'pages',
        items: WEBSITE_FIRST_RUN_PAGES,
        route: /^\/pages\/[a-z0-9-]+$/,
        copyPrompt: 'You are the copywriter of a business website.',
        website: { blogPosts: 0, pages: WEBSITE_FIRST_RUN_PAGES, sections: false },
    },
    {
        kind: 'landing-page',
        updateItems: 0,
        template: 'web',
        generator: 'site-content',
        itemsLabel: null,
        items: 0,
        route: /^$/,
        copyPrompt: 'You are the copywriter of a one-page landing site.',
        website: { blogPosts: 0, pages: 0, sections: false },
    },
    {
        kind: 'knowledge-base',
        updateItems: KNOWLEDGE_BASE_UPDATE_RUN_ARTICLES,
        template: 'web',
        generator: 'site-content',
        itemsLabel: 'articles',
        items: KNOWLEDGE_BASE_FIRST_RUN_ARTICLES,
        route: /^\/pages\/[a-z0-9-]+$/,
        copyPrompt: 'You are the editor of a new knowledge base',
        website: { blogPosts: 0, pages: KNOWLEDGE_BASE_FIRST_RUN_ARTICLES, sections: true },
    },
];

const PLAN_TITLES = [
    'First steps',
    'Choosing clay',
    'Glazing basics',
    'Firing schedules',
    'Fixing cracks',
    'Studio safety',
    'Glossary',
    'Trimming feet',
    'Pulling handles',
    'Kiln maintenance',
];

/**
 * A model double that answers by schema, the way `askJson` is called. It
 * records every prompt, so a test can tell which kind's prompts ran.
 */
function modelDouble() {
    // Each copy call names a new version, so a later run that rewrote the copy
    // shows in `site.yml` (the first copy is "Kiln & Co", a rewrite "Kiln & Co 2").
    let copyCalls = 0;
    const copyName = () => (++copyCalls === 1 ? 'Kiln & Co' : `Kiln & Co ${copyCalls}`);
    const askJson = jest.fn(async (prompt: string, schema: unknown) => {
        if (schema === siteCopySchema) return { result: blogSiteCopy({ name: copyName() }) };
        if (schema === knowledgeBaseCopySchema) {
            const { testimonials: _t, plans: _p, ...copy } = blogSiteCopy({ name: copyName() });
            return { result: copy };
        }
        if (schema === entryPlanSchema) {
            // Like a model told what already exists, plan only titles the
            // prompt does not list (an update run lists every earlier entry).
            const fresh = PLAN_TITLES.filter((title) => !prompt.includes(`- ${title}\n`));
            const plan = blogPostPlan(fresh);
            // Two sections, so a knowledge base's grouping is visible.
            plan.entries.forEach((entry, index) => {
                entry.category = index < 3 ? 'Getting started' : 'Reference';
            });
            return { result: plan };
        }
        if (schema === entryBodySchema) {
            const title = /(?:Post|Page|Article) title: (.+)/.exec(prompt)?.[1] ?? 'untitled';
            return { result: { markdown: `About ${title}.\n\n## In short\n\nText.` } };
        }
        throw new Error('unexpected schema');
    });
    return { askJson };
}

describe('Generation per kind, end to end (chip kind -> template -> generation -> output)', () => {
    let root: string;
    let dataDir: string;
    let sourceDir: string;
    let websiteDir: string;
    let dataRepoCreated: boolean;
    let gitFacade: Record<string, jest.Mock>;
    let model: ReturnType<typeof modelDouble>;
    let pipelineOrchestrator: { execute: jest.Mock; resumeOrExecute: jest.Mock };
    let generator: DataGeneratorService;
    let resolver: WebsiteTemplateResolverService;
    let renderer: SiteContentWebsiteRendererService;

    const owner = { id: 'owner-1' } as User;
    const user = { id: 'user-1' } as User;
    const workOf = (kind: string): Work =>
        ({
            id: 'work-1',
            userId: 'owner-1',
            name: 'Kiln & Co',
            slug: 'kiln',
            description: 'A pottery studio',
            kind,
            websiteTemplateId: null,
            user: owner,
            gitProvider: 'github',
            organization: null,
            getDataRepo: () => 'kiln-data',
            getMainRepo: () => 'kiln',
            getWebsiteRepo: () => 'kiln-website',
            getRepoOwner: () => 'ever-works',
            resolveCommitter: () => ({ name: 'Test User', email: 'test@example.com' }),
        }) as unknown as Work;

    /** The first generation of a new Work: no data repository exists yet. */
    const firstRun = {
        name: 'Kiln & Co',
        prompt: 'Handmade stoneware mugs and bowls from a small studio',
        generation_method: GenerationMethod.CREATE_UPDATE,
        pluginConfig: { generate_category_icons: false },
    } as any;

    // The system default template (`classic`) can be overridden by the
    // environment; these cases pin the shipped default.
    const savedDefaultTemplate = process.env.WEBSITE_TEMPLATE_DEFAULT_ID;

    beforeEach(async () => {
        delete process.env.WEBSITE_TEMPLATE_DEFAULT_ID;
        root = await mkdtemp(path.join(tmpdir(), 'kind-generation-e2e-'));
        dataDir = path.join(root, 'data');
        sourceDir = path.join(root, 'source');
        websiteDir = path.join(root, 'website');
        await mkdir(dataDir, { recursive: true });

        // The website repository right after a `web` template sync: the
        // template's placeholder copy and its sample post.
        await mkdir(path.join(websiteDir, path.dirname(WEB_TEMPLATE_SITE_CONFIG_PATH)), {
            recursive: true,
        });
        await mkdir(path.join(websiteDir, WEB_TEMPLATE_BLOG_DIR), { recursive: true });
        await writeFile(path.join(websiteDir, WEB_TEMPLATE_SITE_CONFIG_PATH), TEMPLATE_SITE_CONFIG);
        await writeFile(
            path.join(websiteDir, WEB_TEMPLATE_BLOG_DIR, 'introducing-acme.md'),
            '---\ntitle: Introducing Acme\n---\n\nSample.\n',
        );

        dataRepoCreated = false;
        gitFacade = {
            cloneOrPull: jest.fn(async ({ repo }: { repo: string }) => {
                if (repo === 'kiln-website') return websiteDir;
                // The repository a `data_repo` import copies from.
                if (repo === 'kiln-source') return sourceDir;
                if (!dataRepoCreated) throw new Error('HTTP Error: 404 Not Found');
                return dataDir;
            }),
            repositoryExists: jest.fn(async () => dataRepoCreated),
            createRepository: jest.fn(async () => {
                dataRepoCreated = true;
                return { owner: 'ever-works', name: 'kiln-data', fullName: 'ever-works/kiln-data' };
            }),
            getMainBranch: jest.fn().mockResolvedValue('main'),
            switchBranch: jest.fn().mockResolvedValue('main'),
            addAll: jest.fn().mockResolvedValue(undefined),
            commit: jest.fn().mockResolvedValue('sha'),
            push: jest.fn().mockResolvedValue(undefined),
            getWebUrl: jest.fn().mockResolvedValue('https://github.com/ever-works/kiln'),
            getStatus: jest.fn().mockResolvedValue([{ path: WEB_TEMPLATE_SITE_CONFIG_PATH }]),
            removeLocalDir: jest.fn().mockResolvedValue(undefined),
        };
        model = modelDouble();
        pipelineOrchestrator = {
            // A later run answers only the one item it found new, so the
            // existing items on disk must survive on their own.
            execute: jest.fn(
                async (
                    _work: unknown,
                    _request: unknown,
                    existing: { items: unknown[] },
                ): Promise<PipelineResult> => ({
                    success: true,
                    outputs: {
                        items:
                            existing.items.length > 0
                                ? [{ ...PIPELINE_UPDATE_ITEM }]
                                : PIPELINE_ITEMS.map((item) => ({ ...item })),
                        categories: [
                            { id: 'mugs', name: 'Mugs' },
                            { id: 'bowls', name: 'Bowls' },
                        ],
                        tags: [{ id: 'stoneware', name: 'Stoneware' }],
                        collections: [],
                        brands: [],
                    },
                    duration: 1,
                    stepsCompleted: 15,
                    totalSteps: 15,
                }),
            ),
            resumeOrExecute: jest.fn(),
        };

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                DataGeneratorService,
                SiteContentGeneratorService,
                { provide: AiFacadeService, useValue: model },
                { provide: GitFacadeService, useValue: gitFacade },
                { provide: PipelineOrchestratorService, useValue: pipelineOrchestrator },
                {
                    provide: WorkOperationsService,
                    useValue: {
                        updateWork: jest.fn(),
                        updateGenerateStatus: jest.fn().mockResolvedValue(undefined),
                    },
                },
                {
                    provide: WorksConfigWriterService,
                    useFactory: () =>
                        new WorksConfigWriterService(
                            new WorksConfigService(gitFacade as unknown as GitFacadeService),
                        ),
                },
                { provide: CategoryIconService, useValue: {} },
            ],
        }).compile();
        generator = module.get(DataGeneratorService);
        jest.spyOn(generator, 'refreshDataCache').mockResolvedValue(null);

        // No explicit template and no saved default: the kind decides.
        resolver = new WebsiteTemplateResolverService(
            {} as TemplateRepository,
            {
                findByUserAndKind: jest.fn().mockResolvedValue(null),
            } as unknown as UserTemplatePreferenceRepository,
        );
        renderer = new SiteContentWebsiteRendererService(
            gitFacade as unknown as GitFacadeService,
            resolver,
        );
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        if (savedDefaultTemplate === undefined) {
            delete process.env.WEBSITE_TEMPLATE_DEFAULT_ID;
        } else {
            process.env.WEBSITE_TEMPLATE_DEFAULT_ID = savedDefaultTemplate;
        }
        await rm(root, { recursive: true, force: true });
    });

    /** Every item folder in `data/`, read back from disk. */
    async function writtenItems(): Promise<
        Array<{ slug: string; yml: Record<string, unknown>; md: string }>
    > {
        const folders = await readdir(path.join(dataDir, 'data'), { withFileTypes: true }).catch(
            () => [],
        );
        const items = [];
        for (const folder of folders.filter((entry) => entry.isDirectory())) {
            const slug = folder.name;
            const yml = yaml.parse(
                await readFile(path.join(dataDir, 'data', slug, `${slug}.yml`), 'utf-8'),
            );
            const md = await readFile(path.join(dataDir, 'data', slug, `${slug}.md`), 'utf-8');
            items.push({ slug, yml, md });
        }
        return items.sort((a, b) => a.slug.localeCompare(b.slug));
    }

    async function readSiteYml(): Promise<Record<string, unknown> | null> {
        const raw = await readFile(path.join(dataDir, 'site.yml'), 'utf-8').catch(() => null);
        return raw === null ? null : yaml.parse(raw);
    }

    async function markdownFiles(dir: string): Promise<string[]> {
        const entries = await readdir(path.join(websiteDir, dir)).catch(() => [] as string[]);
        return entries.filter((name) => name.endsWith('.md')).sort();
    }

    it('covers every user-selectable kind that generates a website, with canonical kind strings', () => {
        // A kind generates a website when it has both a data repository (what
        // the generation writes) and a website repository (what is published):
        // `repo` has no website and `app` publishes the member's own code.
        // A new kind of that shape fails here until it has a case below.
        const generated = USER_SELECTABLE_WORK_KINDS.filter((kind) => {
            const { repos } = WORK_KIND_CAPABILITIES[kind];
            return repos.data && repos.website;
        });
        expect(KIND_CASES.map((c) => c.kind).sort()).toEqual([...generated].sort());
        for (const { kind } of KIND_CASES) {
            expect(normalizeWorkKind(kind)).toBe(kind);
        }
    });

    it.each(KIND_CASES)(
        '$kind: $template template, $generator generation, $items item(s) as $itemsLabel',
        async (expected) => {
            const work = workOf(expected.kind);

            // 1. Kind -> default website template.
            const template = await resolver.resolveForWork(work);
            expect(template.id).toBe(expected.template);

            // 2. Generation: the first run of a new Work of this kind.
            // This package compiles without strict null checks, so the result
            // union does not narrow on `success`: read the success shape.
            const result = (await generator.initialize(work, user, firstRun)) as {
                success: boolean;
                hasExistingItems?: boolean;
                stats?: { newItemsCount: number };
                siteContentWritten?: boolean;
            };
            // A failed run reports its cause: throw it, so the test names what broke.
            const failure = (result as { error?: { message: string; cause?: unknown } }).error;
            if (!result.success) throw failure?.cause ?? new Error(failure?.message);
            expect(result).toMatchObject({ success: true, hasExistingItems: false });
            // `newItemsCount` and `siteContentWritten` are what the website step
            // after a first generation is gated on (`WorkGenerationService`, Trigger
            // worker): items for the item pipeline, site copy for every content kind
            // (a landing page has no items), both pinned below.
            expect(result.stats?.newItemsCount).toBe(expected.items);

            const copyPrompts = model.askJson.mock.calls.map(([prompt]) => String(prompt));
            if (expected.generator === 'item-pipeline') {
                expect(pipelineOrchestrator.execute).toHaveBeenCalledTimes(1);
                expect(model.askJson).not.toHaveBeenCalled();
                expect(result).not.toHaveProperty('siteContentWritten');
            } else {
                expect(pipelineOrchestrator.execute).not.toHaveBeenCalled();
                expect(pipelineOrchestrator.resumeOrExecute).not.toHaveBeenCalled();
                expect(copyPrompts[0].startsWith(expected.copyPrompt!)).toBe(true);
                // Site copy + plan + one call per entry (a landing page: the copy only).
                expect(model.askJson).toHaveBeenCalledTimes(
                    expected.items === 0 ? 1 : 2 + expected.items,
                );
                expect(result.siteContentWritten).toBe(true);
            }

            // 3. Output shape: the data repository on disk.
            const capabilities = WORK_KIND_CAPABILITIES[normalizeWorkKind(expected.kind)];
            expect(capabilities.items.enabled ? capabilities.items.labelKey : null).toBe(
                expected.itemsLabel,
            );

            const items = await writtenItems();
            expect(items).toHaveLength(expected.items);
            for (const item of items) {
                expect(String(item.yml.source_url)).toMatch(expected.route);
                expect(item.md.trim()).not.toBe('');
            }

            const worksYml = yaml.parse(
                await readFile(path.join(dataDir, '.works', 'works.yml'), 'utf-8'),
            );
            expect(worksYml.kind).toBe(expected.kind);

            const site = await readSiteYml();
            if (expected.generator === 'item-pipeline') {
                expect(site).toBeNull();
            } else {
                expect(Object.keys(site!).sort()).toEqual(SITE_YML_KEYS);
                expect(site).toMatchObject({ version: 1, kind: expected.kind, name: 'Kiln & Co' });
            }

            // 4. The website step for this template.
            if (!expected.website) {
                // `classic` reads the data repository at build time; nothing is rendered into it.
                await expect(renderer.prepare(work, user)).resolves.toEqual({
                    skipped: 'directory-kind',
                });
                return;
            }
            const rendered = await renderer.render(work, user);
            expect(rendered).toMatchObject({ rendered: true });

            const siteConfig = await readFile(
                path.join(websiteDir, WEB_TEMPLATE_SITE_CONFIG_PATH),
                'utf-8',
            );
            expect(siteConfig).toContain('"name": "Kiln & Co"');
            expect(siteConfig).not.toContain('Acme');

            const blogFiles = await markdownFiles(WEB_TEMPLATE_BLOG_DIR);
            const pageFiles = await markdownFiles(WEB_TEMPLATE_PAGES_DIR);
            expect(blogFiles).toHaveLength(expected.website.blogPosts);
            expect(pageFiles).toHaveLength(expected.website.pages);
            // The template's sample post never survives on a generated site.
            expect(blogFiles).not.toContain('introducing-acme.md');
            const published = [...blogFiles, ...pageFiles].map((file) => file.replace(/\.md$/, ''));
            expect(published.sort()).toEqual(items.map((item) => item.slug).sort());

            for (const file of pageFiles) {
                const page = await readFile(
                    path.join(websiteDir, WEB_TEMPLATE_PAGES_DIR, file),
                    'utf-8',
                );
                if (expected.website.sections) {
                    expect(page).toMatch(/^section: "(Getting started|Reference)"$/m);
                } else {
                    expect(page).not.toMatch(/^section:/m);
                }
            }
        },
    );

    /**
     * A later run of the same Work (a scheduled update or a manual "Generate"):
     * the same create-update request as the first run; the data repository the
     * first run left on disk is what makes it an update.
     */
    const updateRun = firstRun;

    it.each(KIND_CASES)(
        '$kind: a later run re-runs its own generation and adds $updateItems',
        async (expected) => {
            const work = workOf(expected.kind);
            await generator.initialize(work, user, firstRun);
            const siteAfterFirstRun = await readSiteYml();
            const firstItems = await writtenItems();
            model.askJson.mockClear();
            pipelineOrchestrator.execute.mockClear();

            const result = (await generator.initialize(work, user, updateRun)) as {
                success: boolean;
                hasExistingItems?: boolean;
                stats?: { newItemsCount: number };
                siteContentWritten?: boolean;
                error?: { message: string; cause?: unknown };
            };
            if (!result.success) throw result.error?.cause ?? new Error(result.error?.message);
            // The website step after an update runs on `hasExistingItems`.
            expect(result).toMatchObject({ success: true, hasExistingItems: true });
            expect(result.stats?.newItemsCount).toBe(expected.updateItems);

            const items = (await writtenItems()).map((item) => item.slug);
            expect(items).toHaveLength(expected.items + expected.updateItems);
            expect(items).toEqual(expect.arrayContaining(firstItems.map((item) => item.slug)));

            const prompts = model.askJson.mock.calls.map(([prompt]) => String(prompt));
            if (expected.generator === 'item-pipeline') {
                expect(model.askJson).not.toHaveBeenCalled();
                expect(pipelineOrchestrator.execute).toHaveBeenCalledTimes(1);
                // The pipeline is told what the Work already has.
                expect(pipelineOrchestrator.execute.mock.calls[0][2].items).toHaveLength(
                    expected.items,
                );
                expect(await readSiteYml()).toBeNull();
            } else if (expected.kind === 'landing-page') {
                // A landing page has nothing but its copy, so every run rewrites it.
                expect(prompts).toHaveLength(1);
                expect(prompts[0].startsWith(expected.copyPrompt!)).toBe(true);
                expect(result.siteContentWritten).toBe(true);
                expect(await readSiteYml()).toMatchObject({ name: 'Kiln & Co 2' });
            } else {
                // Entries are added after a plan that lists the existing ones; the
                // stored copy is left alone (no copy prompt, `site.yml` unchanged).
                expect(pipelineOrchestrator.execute).not.toHaveBeenCalled();
                expect(prompts).toHaveLength(1 + expected.updateItems);
                expect(prompts.some((prompt) => prompt.startsWith(expected.copyPrompt!))).toBe(
                    false,
                );
                for (const item of firstItems) {
                    expect(prompts[0]).toContain(`- ${String(item.yml.name)}\n`);
                }
                expect(await readSiteYml()).toEqual(siteAfterFirstRun);
                expect(siteAfterFirstRun).toMatchObject({ name: 'Kiln & Co' });
            }

            if (!expected.website) return;
            await renderer.render(work, user);
            const published = [
                ...(await markdownFiles(WEB_TEMPLATE_BLOG_DIR)),
                ...(await markdownFiles(WEB_TEMPLATE_PAGES_DIR)),
            ].map((file) => file.replace(/\.md$/, ''));
            expect(published.sort()).toEqual([...items].sort());
        },
    );

    it('blog: works.yml posts_per_run sets how many posts a later run writes', async () => {
        const work = workOf('blog');
        await generator.initialize(work, user, firstRun);

        // The member edits the data repository's works.yml.
        const worksYmlPath = path.join(dataDir, '.works', 'works.yml');
        const worksYml = yaml.parse(await readFile(worksYmlPath, 'utf-8'));
        await writeFile(
            worksYmlPath,
            yaml.stringify({
                ...worksYml,
                spec: { kind: 'blog', generation: { cadence: 'weekly', posts_per_run: 2 } },
            }),
        );
        model.askJson.mockClear();

        const result = (await generator.initialize(work, user, updateRun)) as {
            stats?: { newItemsCount: number };
        };

        expect(result.stats?.newItemsCount).toBe(2);
        expect(await writtenItems()).toHaveLength(BLOG_FIRST_RUN_POSTS + 2);
        expect(String(model.askJson.mock.calls[0][0])).toContain('Plan 2 new posts');
        // The setting is still in the file the run wrote back.
        expect(yaml.parse(await readFile(worksYmlPath, 'utf-8')).spec).toMatchObject({
            generation: { posts_per_run: 2 },
        });
    });

    it.each([
        ['website', 'pages_per_run', 'pages', WEBSITE_FIRST_RUN_PAGES],
        ['knowledge-base', 'articles_per_run', 'articles', KNOWLEDGE_BASE_FIRST_RUN_ARTICLES],
    ] as const)(
        '%s: works.yml %s sets how many %s a later run writes',
        async (kind, key, noun, firstRunEntries) => {
            const work = workOf(kind);
            await generator.initialize(work, user, firstRun);

            const worksYmlPath = path.join(dataDir, '.works', 'works.yml');
            const worksYml = yaml.parse(await readFile(worksYmlPath, 'utf-8'));
            await writeFile(
                worksYmlPath,
                yaml.stringify({ ...worksYml, spec: { kind, generation: { [key]: 1 } } }),
            );
            model.askJson.mockClear();

            const result = (await generator.initialize(work, user, updateRun)) as {
                stats?: { newItemsCount: number };
            };

            expect(result.stats?.newItemsCount).toBe(1);
            expect(await writtenItems()).toHaveLength(firstRunEntries + 1);
            expect(String(model.askJson.mock.calls[0][0])).toContain(`Plan 1 new ${noun}`);
            expect(yaml.parse(await readFile(worksYmlPath, 'utf-8')).spec).toMatchObject({
                generation: { [key]: 1 },
            });
        },
    );

    it('blog: a re-sync whose source asks for another posts_per_run writes the stored count, as later runs do', async () => {
        const work = workOf('blog');
        const worksYmlPath = path.join(dataDir, '.works', 'works.yml');
        const sourceFile = (postsPerRun: number) =>
            ({
                kind: 'blog',
                spec: { kind: 'blog', generation: { posts_per_run: postsPerRun } },
            }) as unknown as Parameters<DataGeneratorService['initialize']>[3]['worksConfig'];
        // What `ImportExecutorService.importFromWorksConfig` hands the generator:
        // no generation method, on the import and on every re-sync.
        const worksConfigImport = {
            name: 'Kiln & Co',
            prompt: firstRun.prompt,
            pluginConfig: { generate_category_icons: false },
        } as Parameters<DataGeneratorService['initialize']>[2];
        const postsOfRun = () =>
            model.askJson.mock.calls
                .map(([prompt]) => /Plan (\d+) new posts/.exec(String(prompt))?.[1])
                .find(Boolean);
        const storedSpec = async () => yaml.parse(await readFile(worksYmlPath, 'utf-8')).spec;

        // The import: the source file seeds the new data repository.
        await generator.initialize(work, user, worksConfigImport, { worksConfig: sourceFile(2) });
        expect(postsOfRun()).toBe('2');
        expect(await storedSpec()).toMatchObject({ generation: { posts_per_run: 2 } });

        // A re-sync from a source that now asks for 4: the stored spec stays and is followed.
        model.askJson.mockClear();
        await generator.initialize(work, user, worksConfigImport, { worksConfig: sourceFile(4) });
        expect(postsOfRun()).toBe('2');
        expect(await storedSpec()).toMatchObject({ generation: { posts_per_run: 2 } });

        // A scheduled run after it: the same count.
        model.askJson.mockClear();
        await generator.initialize(work, user, updateRun);
        expect(postsOfRun()).toBe('2');
    });

    it('store: the pipeline gets the product brief, products carry a price, labels say Products', async () => {
        await generator.initialize(workOf('store'), user, firstRun);

        const request = pipelineOrchestrator.execute.mock.calls[0][1];
        expect(request.prompt).toBe(`${STORE_CATALOG_BRIEF}\n\n${firstRun.prompt}`);
        expect(request.itemBrief).toBe(STORE_CATALOG_BRIEF);

        const items = await writtenItems();
        const mug = items.find((item) => item.slug === 'stoneware-mug')?.yml;
        expect(mug?.price).toBe('$24.00');
        // The price is the field's alone: the description no longer ends with it.
        expect(mug?.description).toBe('A 350 ml mug.');
        expect(items.find((item) => item.slug === 'serving-bowl')?.yml).not.toHaveProperty('price');
        const worksYml = yaml.parse(
            await readFile(path.join(dataDir, '.works', 'works.yml'), 'utf-8'),
        );
        expect(worksYml).toMatchObject({ item_name: 'Product', items_name: 'Products' });
    });

    it.each(['directory', 'awesome-repo'])(
        '%s: the pipeline gets the member prompt as is, and nothing is priced',
        async (kind) => {
            await generator.initialize(workOf(kind), user, firstRun);

            const request = pipelineOrchestrator.execute.mock.calls[0][1];
            expect(request.prompt).toBe(firstRun.prompt);
            expect(request).not.toHaveProperty('itemBrief');
            const items = await writtenItems();
            // The pipeline double's mug says "Price: $24.00" in its description.
            expect(items).toHaveLength(PIPELINE_ITEMS.length);
            for (const item of items) {
                expect(item.yml).not.toHaveProperty('price');
            }
            // A directory item's description is written as the pipeline wrote it.
            expect(items.find((item) => item.slug === 'stoneware-mug')?.yml.description).toBe(
                'A 350 ml mug. Price: $24.00',
            );
            const worksYml = yaml.parse(
                await readFile(path.join(dataDir, '.works', 'works.yml'), 'utf-8'),
            );
            expect(worksYml).toMatchObject({ item_name: 'Item', items_name: 'Items' });
        },
    );

    /**
     * Turn what a first run wrote into the source repository of a `data_repo`
     * import (a data repository on another account): the Work's own data
     * repository does not exist yet when the import starts.
     */
    async function moveFirstRunToSource(): Promise<void> {
        await rename(dataDir, sourceDir);
        await mkdir(dataDir, { recursive: true });
        dataRepoCreated = false;
    }

    function importExecutor() {
        const markdownGenerator = { initialize: jest.fn().mockResolvedValue(undefined) };
        // The import's website step: the website generator renders a content
        // kind right after its template sync (`WebsiteGeneratorService.initialize`).
        const websiteGenerator = {
            initialize: jest.fn(async (work: Work, onBehalfOf: User) => {
                await renderer.render(work, onBehalfOf);
            }),
        };
        const executor = new ImportExecutorService(
            gitFacade as unknown as GitFacadeService,
            generator,
            markdownGenerator as unknown as MarkdownGeneratorService,
            websiteGenerator as unknown as WebsiteGeneratorService,
            {} as SourceRepoAnalyzerService,
            new WorksConfigService(gitFacade as unknown as GitFacadeService),
        );
        return { executor, markdownGenerator, websiteGenerator };
    }

    it.each(KIND_CASES)(
        '$kind: a data_repo import copies $items item(s), and a content kind its site copy, shown on the first render',
        async (expected) => {
            const work = workOf(expected.kind);
            // The source: a data repository of the same kind, written by a first run.
            await generator.initialize(work, user, firstRun);
            const sourceItems = (await writtenItems()).map((item) => item.slug);
            await moveFirstRunToSource();
            const sourceSitePath = path.join(sourceDir, 'site.yml');
            if (expected.generator === 'site-content') {
                // An older or hand-written copy may carry no `kind`: the Work's is written.
                const { kind: _kind, ...copy } = yaml.parse(
                    await readFile(sourceSitePath, 'utf-8'),
                );
                await writeFile(sourceSitePath, yaml.stringify(copy));
            } else {
                // A stray copy in a directory's source is never copied.
                await writeFile(sourceSitePath, yaml.stringify(blogSiteCopy({ name: 'Stray' })));
            }
            if (expected.items === 0) {
                // A landing page's data repository has no `data/` folder at all.
                await rm(path.join(sourceDir, 'data'), { recursive: true, force: true });
            }
            model.askJson.mockClear();
            pipelineOrchestrator.execute.mockClear();

            const { executor, websiteGenerator } = importExecutor();
            const result = await executor.importFromDataRepo({
                work,
                user,
                source: { owner: 'ever-works', repo: 'kiln-source' },
                token: 'token',
                worksConfig: null,
            });

            expect(result).toMatchObject({ success: true, itemsImported: expected.items });
            // An import copies: nothing is generated.
            expect(model.askJson).not.toHaveBeenCalled();
            expect(pipelineOrchestrator.execute).not.toHaveBeenCalled();
            expect(websiteGenerator.initialize).toHaveBeenCalledTimes(1);

            const items = (await writtenItems()).map((item) => item.slug);
            expect(items).toEqual(sourceItems);
            expect(items).toHaveLength(expected.items);
            const worksYml = yaml.parse(
                await readFile(path.join(dataDir, '.works', 'works.yml'), 'utf-8'),
            );
            expect(worksYml.kind).toBe(expected.kind);

            const site = await readSiteYml();
            if (expected.generator === 'item-pipeline') {
                expect(site).toBeNull();
                return;
            }
            expect(Object.keys(site!).sort()).toEqual(SITE_YML_KEYS);
            expect(site).toMatchObject({ version: 1, kind: expected.kind, name: 'Kiln & Co' });

            // What the import's website step rendered: the Work's own copy and
            // entries, not the template's sample.
            const siteConfig = await readFile(
                path.join(websiteDir, WEB_TEMPLATE_SITE_CONFIG_PATH),
                'utf-8',
            );
            expect(siteConfig).toContain('"name": "Kiln & Co"');
            expect(siteConfig).not.toContain('Acme');
            const blogFiles = await markdownFiles(WEB_TEMPLATE_BLOG_DIR);
            const pageFiles = await markdownFiles(WEB_TEMPLATE_PAGES_DIR);
            expect(blogFiles).toHaveLength(expected.website!.blogPosts);
            expect(pageFiles).toHaveLength(expected.website!.pages);
            const published = [...blogFiles, ...pageFiles].map((file) => file.replace(/\.md$/, ''));
            expect(published.sort()).toEqual([...items].sort());
        },
    );

    it('a data_repo import of a content kind with neither items nor a site copy still fails', async () => {
        await mkdir(path.join(sourceDir, '.works'), { recursive: true });
        await writeFile(
            path.join(sourceDir, '.works', 'works.yml'),
            yaml.stringify({ kind: 'blog' }),
        );

        const result = await importExecutor().executor.importFromDataRepo({
            work: workOf('blog'),
            user,
            source: { owner: 'ever-works', repo: 'kiln-source' },
            token: 'token',
            worksConfig: null,
        });

        expect(result).toMatchObject({
            success: false,
            error: 'No items found in source repository',
        });
        expect(gitFacade.createRepository).not.toHaveBeenCalled();
    });

    it('a data_repo import leaves a site copy the renderer cannot use behind, so the next run writes one', async () => {
        const work = workOf('blog');
        await generator.initialize(work, user, firstRun);
        await moveFirstRunToSource();
        await writeFile(
            path.join(sourceDir, 'site.yml'),
            yaml.stringify({ version: 2, name: 'Kiln' }),
        );

        const result = await importExecutor().executor.importFromDataRepo({
            work,
            user,
            source: { owner: 'ever-works', repo: 'kiln-source' },
            token: 'token',
            worksConfig: null,
        });

        expect(result).toMatchObject({ success: true, itemsImported: BLOG_FIRST_RUN_POSTS });
        expect(await readSiteYml()).toBeNull();
    });

    it('a data_repo sync replaces the site copy with the source one, and says when it changed', async () => {
        const work = workOf('landing-page');
        await generator.initialize(work, user, firstRun);
        const first = (await readSiteYml()) as unknown as SiteContent;
        const sync = (siteContent: SiteContent) =>
            generator.updateWithImportedData(
                work,
                user,
                { items: [], categories: [], tags: [], siteContent },
                { updateWithPullRequest: false },
            ) as Promise<{ success: boolean; siteContentWritten?: boolean }>;

        // The source renamed the site, and its copy says another kind.
        const renamed = await sync({ ...first, name: 'Kiln Studio', kind: 'blog' as const });
        expect(renamed).toMatchObject({ success: true, siteContentWritten: true });
        expect(await readSiteYml()).toEqual({
            ...first,
            name: 'Kiln Studio',
            kind: 'landing-page',
        });

        // Nothing new in the source: the stored copy stays as it is.
        const unchanged = await sync({ ...first, name: 'Kiln Studio' });
        expect(unchanged.success).toBe(true);
        expect(unchanged).not.toHaveProperty('siteContentWritten');

        // A directory Work never takes a site copy from a sync.
        await expect(
            generator.updateWithImportedData(
                workOf('directory'),
                user,
                { items: [], categories: [], tags: [], siteContent: { ...first, name: 'Other' } },
                { updateWithPullRequest: false },
            ),
        ).resolves.not.toHaveProperty('siteContentWritten');
        expect(await readSiteYml()).toMatchObject({ name: 'Kiln Studio' });
    });

    it('knowledge-base: articles are grouped in sections, stored as categories', async () => {
        await generator.initialize(workOf('knowledge-base'), user, firstRun);

        const categories = yaml.parse(
            await readFile(path.join(dataDir, 'categories.yml'), 'utf-8'),
        );
        expect(categories).toEqual([
            expect.objectContaining({ id: 'getting-started', name: 'Getting started' }),
            expect.objectContaining({ id: 'reference', name: 'Reference' }),
        ]);
        const site = await readSiteYml();
        // A help centre quotes nobody and sells nothing.
        expect(site).toMatchObject({ pricing: { plans: [] }, testimonials: { items: [] } });
    });
});
