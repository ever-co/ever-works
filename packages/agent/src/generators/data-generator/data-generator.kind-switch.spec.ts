import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import type { PipelineResult } from '@ever-works/plugin';
import { GitFacadeService } from '../../facades/git.facade';
import { Work } from '../../entities/work.entity';
import { User } from '../../entities/user.entity';
import { GenerationMethod } from '../../items-generator/dto';
import { PipelineOrchestratorService } from '../../pipeline';
import { WorkOperationsService } from '../../work-operations';
import { CategoryIconService } from '../../services/category-icon';
import { WorksConfigWriterService } from '../../works-config/services/works-config-writer.service';
import { SiteContentGeneratorService } from '../site-content/site-content-generator.service';
import { SITE_CONTENT_OUTPUT_KEY } from '../site-content/site-content.types';
import { DataGeneratorService } from './data-generator.service';
import { DataRepository } from './data-repository';
import { STORE_CATALOG_BRIEF } from './store-catalog';

/**
 * The kind switch in `DataGeneratorService`: a blog generates posts and site
 * copy through `SiteContentGeneratorService`; every other kind runs the item
 * pipeline exactly as before, and never writes a `site.yml`.
 */
describe('DataGeneratorService kind switch', () => {
    let service: DataGeneratorService;
    let gitFacade: Record<string, jest.Mock>;
    let pipelineOrchestrator: { execute: jest.Mock; resumeOrExecute: jest.Mock };
    let siteContentGenerator: { generate: jest.Mock };
    let workOperations: { updateWork: jest.Mock };
    let dataRepo: Record<string, jest.Mock | string>;

    const owner = { id: 'owner-1' } as User;
    const user = { id: 'user-1' } as User;
    const workOf = (kind: string | undefined): Work =>
        ({
            id: 'work-1',
            name: 'Rooted',
            slug: 'rooted',
            description: 'A gardening blog',
            kind,
            user: owner,
            gitProvider: 'github',
            organization: null,
            getDataRepo: () => 'rooted-data',
            getMainRepo: () => 'rooted',
            getRepoOwner: () => 'ever-works',
            resolveCommitter: () => ({ name: 'Test User', email: 'test@example.com' }),
        }) as unknown as Work;

    const post = {
        name: 'Soil basics',
        description: 'What goes in a pot.',
        slug: 'soil-basics',
        source_url: '/blog/soil-basics',
        category: 'containers',
        tags: ['balcony'],
        markdown: 'Opening.',
    };
    const siteContent = { version: 1, kind: 'blog', name: 'Rooted' };
    const resultWith = (extra?: Record<string, unknown>): PipelineResult => ({
        success: true,
        outputs: {
            items: [post],
            categories: [{ id: 'containers', name: 'Containers' }],
            tags: [{ id: 'balcony', name: 'Balcony' }],
            collections: [],
            brands: [],
            ...(extra ? { extra } : {}),
        },
        duration: 1,
        stepsCompleted: 3,
        totalSteps: 3,
    });

    const recreate = {
        name: 'Rooted',
        prompt: 'A blog about balcony gardening',
        generation_method: GenerationMethod.RECREATE,
        pluginConfig: { generate_category_icons: false },
    } as any;

    beforeEach(async () => {
        dataRepo = {
            dir: '/tmp/rooted-data',
            ensureWorksExist: jest.fn(),
            ensureDefaultConfig: jest.fn(),
            resetFiles: jest.fn(),
            writeCategories: jest.fn(),
            writeTags: jest.fn(),
            writeCollections: jest.fn(),
            writeReferences: jest.fn(),
            writeReadme: jest.fn(),
            writeLicense: jest.fn(),
            writeMarkdownTemplate: jest.fn(),
            mergeConfig: jest.fn(),
            getNextVersion: jest.fn().mockResolvedValue('0.1.1'),
            writeSiteContent: jest.fn(),
            createItemDir: jest.fn(),
            writeItem: jest.fn(),
            writeItemMarkdown: jest.fn(),
            // getExistingData (tolerant read for recreate)
            getCategories: jest.fn().mockResolvedValue([]),
            getTags: jest.fn().mockResolvedValue([]),
            getCollections: jest.fn().mockResolvedValue([]),
            getReferences: jest.fn().mockResolvedValue([]),
            getItems: jest.fn().mockResolvedValue([]),
            getConfig: jest.fn().mockResolvedValue(null),
        };
        jest.spyOn(DataRepository, 'create').mockResolvedValue(
            dataRepo as unknown as DataRepository,
        );

        gitFacade = {
            cloneOrPull: jest.fn().mockResolvedValue('/tmp/rooted-data'),
            repositoryExists: jest.fn().mockResolvedValue(true),
            createRepository: jest.fn().mockResolvedValue({
                owner: 'ever-works',
                name: 'rooted-data',
                fullName: 'ever-works/rooted-data',
            }),
            getMainBranch: jest.fn().mockResolvedValue('main'),
            switchBranch: jest.fn().mockResolvedValue('main'),
            addAll: jest.fn(),
            commit: jest.fn().mockResolvedValue('sha'),
            push: jest.fn(),
            getWebUrl: jest.fn().mockResolvedValue('https://github.com/ever-works/rooted'),
        };
        pipelineOrchestrator = {
            execute: jest.fn().mockResolvedValue(resultWith()),
            resumeOrExecute: jest.fn(),
        };
        siteContentGenerator = {
            generate: jest
                .fn()
                .mockResolvedValue(resultWith({ [SITE_CONTENT_OUTPUT_KEY]: siteContent })),
        };
        workOperations = { updateWork: jest.fn() };

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                DataGeneratorService,
                { provide: GitFacadeService, useValue: gitFacade },
                { provide: PipelineOrchestratorService, useValue: pipelineOrchestrator },
                { provide: WorkOperationsService, useValue: workOperations },
                {
                    provide: WorksConfigWriterService,
                    useValue: { writeToDataRepository: jest.fn() },
                },
                { provide: CategoryIconService, useValue: {} },
                { provide: SiteContentGeneratorService, useValue: siteContentGenerator },
            ],
        }).compile();

        service = module.get(DataGeneratorService);
        jest.spyOn(service, 'refreshDataCache').mockResolvedValue(null);
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('generates a blog with the site-content generator and stores its posts and site copy', async () => {
        const result = await service.initialize(workOf('blog'), user, recreate);

        expect(result).toMatchObject({
            success: true,
            stats: { newItemsCount: 1, totalItemsCount: 1 },
        });
        expect(pipelineOrchestrator.execute).not.toHaveBeenCalled();
        expect(pipelineOrchestrator.resumeOrExecute).not.toHaveBeenCalled();
        expect(siteContentGenerator.generate).toHaveBeenCalledWith(
            'blog',
            expect.objectContaining({ id: 'work-1', slug: 'rooted', user: { id: 'user-1' } }),
            expect.objectContaining({ prompt: 'A blog about balcony gardening' }),
            expect.objectContaining({ items: [] }),
            expect.objectContaining({ onProgress: expect.any(Function) }),
        );
        // Posts are the blog's items; the copy is site.yml.
        expect(dataRepo.writeSiteContent).toHaveBeenCalledWith(siteContent);
        expect(dataRepo.writeItem).toHaveBeenCalledWith(
            expect.objectContaining({ slug: 'soil-basics' }),
        );
        expect(dataRepo.writeItemMarkdown).toHaveBeenCalledWith(
            expect.objectContaining({ slug: 'soil-basics' }),
            'Opening.',
        );
        expect(dataRepo.writeCategories).toHaveBeenCalledWith([
            { id: 'containers', name: 'Containers' },
        ]);
        expect(gitFacade.push).toHaveBeenCalled();
    });

    it('redacts secret-like values from the site copy before it is written', async () => {
        // Built at runtime so no credential-shaped literal sits in the source.
        const fakeKey = ['AK', 'IA', 'X'.repeat(16)].join('');
        siteContentGenerator.generate.mockResolvedValue(
            resultWith({
                [SITE_CONTENT_OUTPUT_KEY]: {
                    ...siteContent,
                    faq: { items: [{ question: 'Key?', answer: `Use ${fakeKey} to sign in` }] },
                },
            }),
        );

        await service.initialize(workOf('blog'), user, recreate);

        const written = JSON.stringify((dataRepo.writeSiteContent as jest.Mock).mock.calls[0][0]);
        expect(written).not.toContain(fakeKey);
        expect(written).toContain('"name":"Rooted"');
    });

    it('treats a site.yml that cannot be read as missing, so the run rewrites it', async () => {
        dataRepo.assertRuntimeCompatible = jest.fn();
        dataRepo.getSiteContent = jest.fn().mockRejectedValue(new Error('not valid YAML'));

        await service.initialize(workOf('blog'), user, {
            ...recreate,
            generation_method: GenerationMethod.CREATE_UPDATE,
        });

        expect(siteContentGenerator.generate.mock.calls[0][4]).toMatchObject({
            hasSiteContent: false,
        });
    });

    it('updates an existing landing page through a pull request, keeping README and LICENSE', async () => {
        const landing = { version: 1, kind: 'landing-page', name: 'Acre' };
        siteContentGenerator.generate.mockResolvedValue({
            ...resultWith(),
            outputs: {
                items: [],
                categories: [],
                tags: [],
                collections: [],
                brands: [],
                extra: { [SITE_CONTENT_OUTPUT_KEY]: landing },
            },
        });
        dataRepo.assertRuntimeCompatible = jest.fn();
        dataRepo.getSiteContent = jest.fn().mockResolvedValue(landing);
        gitFacade.createPullRequest = jest
            .fn()
            .mockResolvedValue({ number: 7, url: 'https://pr/7' });
        (workOperations as Record<string, jest.Mock>).updateLastPullRequest = jest.fn();

        const result = await service.initialize(workOf('landing-page'), user, {
            ...recreate,
            generation_method: GenerationMethod.CREATE_UPDATE,
            update_with_pull_request: true,
        });

        expect(result).toMatchObject({
            success: true,
            hasExistingItems: true,
            prUpdate: { number: 7 },
        });
        expect(gitFacade.switchBranch).toHaveBeenCalledWith(
            'github',
            '/tmp/rooted-data',
            expect.stringMatching(/^update-\d+$/),
            true,
        );
        expect(dataRepo.writeSiteContent).toHaveBeenCalledWith(landing);
        expect(dataRepo.writeReadme).not.toHaveBeenCalled();
        expect(dataRepo.writeLicense).not.toHaveBeenCalled();
    });

    it('generates a landing page: site.yml, no items, and says so for the website step', async () => {
        const landing = { version: 1, kind: 'landing-page', name: 'Acre' };
        siteContentGenerator.generate.mockResolvedValue({
            ...resultWith({ [SITE_CONTENT_OUTPUT_KEY]: landing }),
            outputs: {
                items: [],
                categories: [],
                tags: [],
                collections: [],
                brands: [],
                extra: { [SITE_CONTENT_OUTPUT_KEY]: landing },
            },
        });

        const result = await service.initialize(workOf('landing-page'), user, recreate);

        expect(result).toMatchObject({
            success: true,
            siteContentWritten: true,
            stats: { newItemsCount: 0, totalItemsCount: 0 },
        });
        expect(siteContentGenerator.generate.mock.calls[0][0]).toBe('landing-page');
        expect(pipelineOrchestrator.execute).not.toHaveBeenCalled();
        // Zero items no longer stops before the repository is written.
        expect(gitFacade.createRepository).toHaveBeenCalled();
        expect(dataRepo.writeSiteContent).toHaveBeenCalledWith(landing);
        expect(dataRepo.writeItem).not.toHaveBeenCalled();
        expect(gitFacade.push).toHaveBeenCalled();
    });

    it('generates a website with the site-content generator: pages as items, copy as site.yml', async () => {
        const result = await service.initialize(workOf('website'), user, recreate);

        expect(result).toMatchObject({
            success: true,
            siteContentWritten: true,
            stats: { newItemsCount: 1 },
        });
        expect(siteContentGenerator.generate.mock.calls[0][0]).toBe('website');
        expect(pipelineOrchestrator.execute).not.toHaveBeenCalled();
        expect(dataRepo.writeSiteContent).toHaveBeenCalledWith(siteContent);
        expect(dataRepo.writeItem).toHaveBeenCalledWith(
            expect.objectContaining({ slug: 'soil-basics' }),
        );
    });

    it('still stops early on a directory run with no items, and does not claim site content', async () => {
        pipelineOrchestrator.execute.mockResolvedValue({
            ...resultWith(),
            outputs: { items: [], categories: [], tags: [], collections: [], brands: [] },
        });

        const result = await service.initialize(workOf('directory'), user, recreate);

        expect(result).toMatchObject({ success: true, stats: { newItemsCount: 0 } });
        expect(result).not.toHaveProperty('siteContentWritten');
        expect(gitFacade.createRepository).not.toHaveBeenCalled();
    });

    it.each(['directory', 'default', 'awesome-repo', undefined, 'no-such-kind'])(
        'runs the item pipeline unchanged for a %p Work and writes no site.yml',
        async (kind) => {
            // Even a pipeline that put something under the same key must not write site.yml.
            pipelineOrchestrator.execute.mockResolvedValue(
                resultWith({ [SITE_CONTENT_OUTPUT_KEY]: siteContent }),
            );

            const result = await service.initialize(workOf(kind as string), user, recreate);

            expect(result).toMatchObject({ success: true });
            expect(siteContentGenerator.generate).not.toHaveBeenCalled();
            expect(pipelineOrchestrator.execute).toHaveBeenCalledTimes(1);
            expect(pipelineOrchestrator.execute).toHaveBeenCalledWith(
                expect.objectContaining({ id: 'work-1' }),
                expect.objectContaining({ prompt: 'A blog about balcony gardening' }),
                expect.objectContaining({ items: [] }),
                undefined,
                expect.any(Function),
            );
            expect(dataRepo.writeSiteContent).not.toHaveBeenCalled();
            expect(result).not.toHaveProperty('siteContentWritten');
            expect(dataRepo.writeItem).toHaveBeenCalledWith(
                expect.objectContaining({ slug: 'soil-basics' }),
            );
        },
    );

    it('writes each product with its price as a field, read from the end of its description', async () => {
        const mug = {
            name: 'Stoneware mug',
            description: 'A 350 ml mug. Price: $24.00',
            slug: 'stoneware-mug',
            source_url: 'https://kiln.example/mug',
            category: 'mugs',
            tags: ['stoneware'],
            markdown: 'A mug.',
        };
        pipelineOrchestrator.execute.mockResolvedValueOnce({
            ...resultWith(),
            outputs: { ...resultWith().outputs, items: [mug, post] },
        });

        await service.initialize(workOf('store'), user, {
            ...recreate,
            name: 'Kiln & Co',
            prompt: 'Handmade stoneware mugs and bowls',
        });

        expect(dataRepo.writeItem).toHaveBeenCalledWith(
            expect.objectContaining({
                slug: 'stoneware-mug',
                price: '$24.00',
                description: 'A 350 ml mug. Price: $24.00',
            }),
        );
        // A product whose description states no price gets no `price` key.
        const plain = (dataRepo.writeItem as jest.Mock).mock.calls
            .map(([item]) => item)
            .find((item: { slug: string }) => item.slug === 'soil-basics');
        expect(plain).not.toHaveProperty('price');
    });

    it('never writes a price for a directory item, not even one the pipeline returned', async () => {
        pipelineOrchestrator.execute.mockResolvedValueOnce({
            ...resultWith(),
            outputs: {
                ...resultWith().outputs,
                items: [
                    { ...post, description: 'A tool. Price: $9 a month' },
                    // A CLI pipeline's item schema lets extra keys through.
                    { ...post, slug: 'with-key', name: 'With key', price: '$9 a month' },
                ],
            },
        });
        await service.initialize(workOf('directory'), user, recreate);
        const written = (dataRepo.writeItem as jest.Mock).mock.calls.map(([item]) => item);
        expect(written.length).toBeGreaterThan(0);
        for (const item of written) expect(item).not.toHaveProperty('price');
    });

    it('generates a store with the item pipeline, a product brief before the prompt, and product labels', async () => {
        const result = await service.initialize(workOf('store'), user, {
            ...recreate,
            name: 'Kiln & Co',
            prompt: 'Handmade stoneware mugs and bowls',
        });

        expect(result).toMatchObject({ success: true, stats: { newItemsCount: 1 } });
        expect(result).not.toHaveProperty('siteContentWritten');
        expect(siteContentGenerator.generate).not.toHaveBeenCalled();
        expect(pipelineOrchestrator.execute).toHaveBeenCalledTimes(1);
        const pipelineRequest = pipelineOrchestrator.execute.mock.calls[0][1];
        expect(pipelineRequest.prompt).toBe(
            `${STORE_CATALOG_BRIEF}\n\nHandmade stoneware mugs and bowls`,
        );
        expect(pipelineRequest).toMatchObject({
            name: 'Kiln & Co',
            config: { generate_category_icons: false },
            itemBrief: STORE_CATALOG_BRIEF,
        });
        // The data repository's default labels say "Products"; the stored request keeps the
        // member's own prompt.
        expect(DataRepository.create).toHaveBeenCalledWith(expect.any(String), {
            company_name: 'Rooted',
            item_name: 'Product',
            items_name: 'Products',
        });
        expect(dataRepo.mergeConfig).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: expect.objectContaining({
                    initial_prompt: 'Handmade stoneware mugs and bowls',
                    last_request_data: expect.objectContaining({
                        prompt: 'Handmade stoneware mugs and bowls',
                    }),
                }),
            }),
        );
        expect(dataRepo.writeSiteContent).not.toHaveBeenCalled();
        expect(dataRepo.writeItem).toHaveBeenCalledWith(
            expect.objectContaining({ slug: 'soil-basics' }),
        );
    });

    it.each(['directory', 'default', 'awesome-repo', 'blog'])(
        'gives a %s Work the data repository defaults it had before (no product labels)',
        async (kind) => {
            await service.initialize(workOf(kind), user, recreate);
            const calls = (DataRepository.create as unknown as jest.Mock).mock.calls;
            expect(calls.length).toBeGreaterThan(0);
            for (const call of calls) {
                expect(call[1]).toEqual({ company_name: 'Rooted' });
            }
        },
    );

    it('fails loudly, and runs no pipeline, when the host provides no site-content generator', async () => {
        const module = await Test.createTestingModule({
            providers: [
                DataGeneratorService,
                { provide: GitFacadeService, useValue: gitFacade },
                { provide: PipelineOrchestratorService, useValue: pipelineOrchestrator },
                { provide: WorkOperationsService, useValue: workOperations },
                {
                    provide: WorksConfigWriterService,
                    useValue: { writeToDataRepository: jest.fn() },
                },
                { provide: CategoryIconService, useValue: {} },
            ],
        }).compile();
        const bare = module.get(DataGeneratorService);
        jest.spyOn(bare, 'refreshDataCache').mockResolvedValue(null);

        await expect(bare.initialize(workOf('blog'), user, recreate)).rejects.toThrow(
            /blog generation is not available in this runtime/,
        );
        expect(pipelineOrchestrator.execute).not.toHaveBeenCalled();
        expect(siteContentGenerator.generate).not.toHaveBeenCalled();
    });

    it('tells the generator whether site.yml exists, on an update run of a blog', async () => {
        dataRepo.assertRuntimeCompatible = jest.fn();
        dataRepo.getSiteContent = jest.fn().mockResolvedValue(null);

        await service.initialize(workOf('blog'), user, {
            ...recreate,
            generation_method: GenerationMethod.CREATE_UPDATE,
        });

        expect(dataRepo.getSiteContent).toHaveBeenCalled();
        expect(siteContentGenerator.generate.mock.calls[0][4]).toMatchObject({
            hasSiteContent: false,
        });
    });

    describe('works.yml spec.generation.posts_per_run', () => {
        const blogWorksYml = (postsPerRun: unknown) => ({
            kind: 'blog',
            spec: { kind: 'blog', generation: { cadence: 'weekly', posts_per_run: postsPerRun } },
        });
        const entriesPerRunOfRun = () =>
            siteContentGenerator.generate.mock.calls[0][4].entriesPerRun;

        beforeEach(() => {
            dataRepo.assertRuntimeCompatible = jest.fn();
            dataRepo.getSiteContent = jest.fn().mockResolvedValue(siteContent);
        });

        it('an update run of a blog writes the posts its works.yml asks for', async () => {
            (dataRepo.getConfig as jest.Mock).mockResolvedValue(blogWorksYml(2));

            await service.initialize(workOf('blog'), user, {
                ...recreate,
                generation_method: GenerationMethod.CREATE_UPDATE,
            });

            expect(entriesPerRunOfRun()).toBe(2);
        });

        it('a recreate reads the works.yml it replaces', async () => {
            (dataRepo.getConfig as jest.Mock).mockResolvedValue(blogWorksYml(4));

            await service.initialize(workOf('blog'), user, recreate);

            expect(entriesPerRunOfRun()).toBe(4);
        });

        const importing = (postsPerRun: number) => ({
            worksConfig: {
                kind: 'blog' as const,
                spec: { generation: { posts_per_run: postsPerRun } },
            },
        });

        it('a re-sync follows the stored spec, not the source file, as every later run does', async () => {
            (dataRepo.getConfig as jest.Mock).mockResolvedValue(blogWorksYml(2));

            await service.initialize(
                workOf('blog'),
                user,
                { ...recreate, generation_method: GenerationMethod.CREATE_UPDATE },
                importing(6),
            );

            expect(entriesPerRunOfRun()).toBe(2);
        });

        it('a works_config re-sync (no generation method) reads the stored spec too', async () => {
            (dataRepo.getConfig as jest.Mock).mockResolvedValue(blogWorksYml(2));
            // As `ImportExecutorService.importFromWorksConfig` builds it.
            const { generation_method: _none, ...resync } = {
                ...recreate,
                generation_method: undefined,
            };

            await service.initialize(workOf('blog'), user, resync, importing(6));

            expect(entriesPerRunOfRun()).toBe(2);
        });

        it('an imported spec for no kind seeds nothing (the writer does not carry it)', async () => {
            (dataRepo.getConfig as jest.Mock).mockResolvedValue({ kind: 'blog' });

            await service.initialize(
                workOf('blog'),
                user,
                { ...recreate, generation_method: GenerationMethod.CREATE_UPDATE },
                { worksConfig: { spec: { generation: { posts_per_run: 6 } } } },
            );

            expect(entriesPerRunOfRun()).toBeUndefined();
        });

        it.each([
            ['no works.yml', null],
            ['a works.yml without a spec', { kind: 'blog' }],
            ['an empty spec', { kind: 'blog', spec: null }],
        ])('an import seeds a data repository with %s from its file', async (_label, stored) => {
            (dataRepo.getConfig as jest.Mock).mockResolvedValue(stored);

            await service.initialize(
                workOf('blog'),
                user,
                { ...recreate, generation_method: GenerationMethod.CREATE_UPDATE },
                importing(6),
            );

            expect(entriesPerRunOfRun()).toBe(6);
        });

        it('keeps the built-in counts without the setting, or with one that is not a count', async () => {
            await service.initialize(workOf('blog'), user, {
                ...recreate,
                generation_method: GenerationMethod.CREATE_UPDATE,
            });
            expect(entriesPerRunOfRun()).toBeUndefined();

            siteContentGenerator.generate.mockClear();
            (dataRepo.getConfig as jest.Mock).mockResolvedValue(blogWorksYml('three'));
            await service.initialize(workOf('blog'), user, {
                ...recreate,
                generation_method: GenerationMethod.CREATE_UPDATE,
            });
            expect(entriesPerRunOfRun()).toBeUndefined();
        });

        it('is a blog setting: a website run keeps its own counts, even with a blog spec', async () => {
            (dataRepo.getConfig as jest.Mock).mockResolvedValue(blogWorksYml(2));

            await service.initialize(workOf('website'), user, {
                ...recreate,
                generation_method: GenerationMethod.CREATE_UPDATE,
            });

            expect(entriesPerRunOfRun()).toBeUndefined();
        });

        it.each([
            ['website', 'pages_per_run'],
            ['knowledge-base', 'articles_per_run'],
        ])('a %s run writes the entries its works.yml %s asks for', async (kind, key) => {
            (dataRepo.getConfig as jest.Mock).mockResolvedValue({
                kind,
                spec: { kind, generation: { [key]: 3 } },
            });

            await service.initialize(workOf(kind), user, {
                ...recreate,
                generation_method: GenerationMethod.CREATE_UPDATE,
            });

            expect(entriesPerRunOfRun()).toBe(3);
        });

        it('a website run does not read a blog’s posts_per_run from its own spec', async () => {
            (dataRepo.getConfig as jest.Mock).mockResolvedValue({
                kind: 'website',
                spec: { kind: 'website', generation: { posts_per_run: 3 } },
            });

            await service.initialize(workOf('website'), user, {
                ...recreate,
                generation_method: GenerationMethod.CREATE_UPDATE,
            });

            expect(entriesPerRunOfRun()).toBeUndefined();
        });

        it('never changes a directory run', async () => {
            (dataRepo.getConfig as jest.Mock).mockResolvedValue({
                kind: 'directory',
                spec: { generation: { posts_per_run: 2 } },
            });

            await service.initialize(workOf('directory'), user, {
                ...recreate,
                generation_method: GenerationMethod.CREATE_UPDATE,
            });

            expect(siteContentGenerator.generate).not.toHaveBeenCalled();
            expect(pipelineOrchestrator.execute).toHaveBeenCalledWith(
                expect.objectContaining({ id: 'work-1' }),
                expect.not.objectContaining({ entriesPerRun: expect.anything() }),
                expect.objectContaining({ items: [] }),
                undefined,
                expect.any(Function),
            );
        });
    });

    describe('site.yml kind on a run that keeps the stored copy', () => {
        const update = { ...recreate, generation_method: GenerationMethod.CREATE_UPDATE };
        // An update run: new entries, no new copy (the stored copy stays as written).
        const keepCopy = () => {
            dataRepo.assertRuntimeCompatible = jest.fn();
            siteContentGenerator.generate.mockResolvedValue(resultWith());
        };

        it.each([
            ['blog', 'website'],
            ['website', 'blog'],
            ['knowledge-base', 'website'],
            ['website', undefined],
            ['blog', 'landing'],
        ])(
            "rewrites a %s Work's stored kind %p to the Work's kind, keeping every other key",
            async (kind, storedKind) => {
                keepCopy();
                const stored = {
                    version: 1,
                    ...(storedKind === undefined ? {} : { kind: storedKind }),
                    name: 'Rooted',
                    tagline: 'Edited by the member',
                };
                dataRepo.getSiteContent = jest.fn().mockResolvedValue(stored);

                await service.initialize(workOf(kind), user, update);

                expect(dataRepo.writeSiteContent).toHaveBeenCalledTimes(1);
                expect(dataRepo.writeSiteContent).toHaveBeenCalledWith({ ...stored, kind });
                expect(gitFacade.push).toHaveBeenCalled();
            },
        );

        it.each(['blog', 'website', 'knowledge-base'])(
            "leaves a %s Work's site.yml untouched when its kind already matches",
            async (kind) => {
                keepCopy();
                dataRepo.getSiteContent = jest
                    .fn()
                    .mockResolvedValue({ version: 1, kind, name: 'Rooted' });

                await service.initialize(workOf(kind), user, update);

                expect(dataRepo.writeSiteContent).not.toHaveBeenCalled();
            },
        );

        it('writes nothing when the data repository has no site.yml to align', async () => {
            keepCopy();
            dataRepo.getSiteContent = jest.fn().mockResolvedValue(null);
            // No site.yml makes the run write a copy; this run's generator wrote none.
            await service.initialize(workOf('blog'), user, update);

            expect(dataRepo.writeSiteContent).not.toHaveBeenCalled();
        });

        it('never touches site.yml on a directory update', async () => {
            dataRepo.assertRuntimeCompatible = jest.fn();
            dataRepo.getSiteContent = jest
                .fn()
                .mockResolvedValue({ version: 1, kind: 'blog', name: 'Rooted' });

            await service.initialize(workOf('directory'), user, update);

            expect(dataRepo.getSiteContent).not.toHaveBeenCalled();
            expect(dataRepo.writeSiteContent).not.toHaveBeenCalled();
        });

        it('rewrites the kind on the pull-request branch of a PR-mode update', async () => {
            keepCopy();
            const stored = { version: 1, kind: 'blog', name: 'Rooted' };
            dataRepo.getSiteContent = jest.fn().mockResolvedValue(stored);
            gitFacade.createPullRequest = jest
                .fn()
                .mockResolvedValue({ number: 8, url: 'https://pr/8' });
            (workOperations as Record<string, jest.Mock>).updateLastPullRequest = jest.fn();

            const result = await service.initialize(workOf('website'), user, {
                ...update,
                update_with_pull_request: true,
            });

            expect(result).toMatchObject({ success: true, prUpdate: { number: 8 } });
            expect(gitFacade.switchBranch).toHaveBeenCalledWith(
                'github',
                '/tmp/rooted-data',
                expect.stringMatching(/^update-\d+$/),
                true,
            );
            expect(dataRepo.writeSiteContent).toHaveBeenCalledWith({ ...stored, kind: 'website' });
        });

        it('a site.yml that cannot be read is left for the next copy run, and the run goes on', async () => {
            keepCopy();
            dataRepo.getSiteContent = jest.fn().mockRejectedValue(new Error('not valid YAML'));

            await expect(service.initialize(workOf('blog'), user, update)).resolves.toMatchObject({
                success: true,
            });
            expect(dataRepo.writeSiteContent).not.toHaveBeenCalled();
            expect(gitFacade.push).toHaveBeenCalled();
        });

        it('a failed kind rewrite is logged and does not fail the run', async () => {
            keepCopy();
            dataRepo.getSiteContent = jest
                .fn()
                .mockResolvedValue({ version: 1, kind: 'website', name: 'Rooted' });
            (dataRepo.writeSiteContent as jest.Mock).mockRejectedValue(new Error('EACCES'));
            const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});

            await expect(service.initialize(workOf('blog'), user, update)).resolves.toMatchObject({
                success: true,
            });
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not be rewritten'));
            expect(gitFacade.push).toHaveBeenCalled();
        });
    });

    it('never reads site.yml for a directory', async () => {
        dataRepo.assertRuntimeCompatible = jest.fn();
        dataRepo.getSiteContent = jest.fn().mockResolvedValue(null);

        await service.initialize(workOf('directory'), user, {
            ...recreate,
            generation_method: GenerationMethod.CREATE_UPDATE,
        });

        expect(dataRepo.getSiteContent).not.toHaveBeenCalled();
    });

    it('reports a failed blog generation like a failed pipeline, without touching the repository', async () => {
        siteContentGenerator.generate.mockResolvedValue({
            ...resultWith(),
            success: false,
            outputs: { items: [], categories: [], tags: [], collections: [], brands: [] },
            error: new Error('Insufficient credits'),
        });

        await expect(service.initialize(workOf('blog'), user, recreate)).resolves.toMatchObject({
            success: false,
            error: { code: 'GENERATION_FAILED', message: 'Insufficient credits' },
        });
        expect(gitFacade.createRepository).not.toHaveBeenCalled();
    });
});
