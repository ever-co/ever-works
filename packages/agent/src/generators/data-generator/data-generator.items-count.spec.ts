import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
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
import { DataGeneratorService } from './data-generator.service';
import { DataRepository } from './data-repository';

/**
 * The Work's stored item count (`works.itemsCount`) is the number of items its
 * data repository holds, counted on the checkout. It used to be "the items that
 * parsed": the length of `getItems()` (one unreadable item makes that throw,
 * swallowed to "none") plus this run's items. That stored 6 for the
 * awesome-mcp-servers directory, the items of its last run, while its data
 * repository and site list over 4,200; nothing recounted it since.
 */
describe('DataGeneratorService stored item count', () => {
    let repoDir: string;
    let service: DataGeneratorService;
    let workOperations: { updateWork: jest.Mock };
    let pipelineOrchestrator: { execute: jest.Mock; resumeOrExecute: jest.Mock };

    const owner = { id: 'owner-1' } as User;
    const user = { id: 'user-1' } as User;
    const work = {
        id: 'work-1',
        name: 'Kiln',
        slug: 'kiln',
        kind: 'directory',
        user: owner,
        gitProvider: 'github',
        organization: null,
        getDataRepo: () => 'kiln-data',
        getMainRepo: () => 'kiln',
        getRepoOwner: () => 'ever-works',
        resolveCommitter: () => ({ name: 'Test User', email: 'test@example.com' }),
    } as unknown as Work;

    const writeItem = async (slug: string, content: string) => {
        await mkdir(path.join(repoDir, 'data', slug), { recursive: true });
        await writeFile(path.join(repoDir, 'data', slug, `${slug}.yml`), content, 'utf-8');
    };

    const newItem = {
        name: 'Kiln plate',
        description: 'A stoneware plate.',
        slug: 'kiln-plate',
        source_url: 'https://kiln.example/plate',
        category: 'plates',
        tags: ['stoneware'],
        markdown: 'A plate.',
    };

    const pipelineResult = (): PipelineResult => ({
        success: true,
        outputs: {
            items: [{ ...newItem }],
            categories: [{ id: 'plates', name: 'Plates' }],
            tags: [{ id: 'stoneware', name: 'Stoneware' }],
            collections: [],
            brands: [],
        },
        duration: 1,
        stepsCompleted: 1,
        totalSteps: 1,
    });

    beforeEach(async () => {
        repoDir = await mkdtemp(path.join(tmpdir(), 'items-count-'));
        await Promise.all([
            writeFile(path.join(repoDir, 'categories.yml'), '[]\n', 'utf-8'),
            writeFile(path.join(repoDir, 'tags.yml'), '[]\n', 'utf-8'),
            writeFile(path.join(repoDir, 'collections.yml'), '[]\n', 'utf-8'),
        ]);
        await writeItem('kiln-mug', 'name: Kiln mug\ndescription: A mug.\n');
        await writeItem('kiln-bowl', 'name: Kiln bowl\ndescription: A bowl.\n');

        workOperations = { updateWork: jest.fn() };
        pipelineOrchestrator = {
            execute: jest.fn().mockImplementation(async () => pipelineResult()),
            resumeOrExecute: jest.fn(),
        };
        const gitFacade = {
            cloneOrPull: jest.fn().mockResolvedValue(repoDir),
            repositoryExists: jest.fn().mockResolvedValue(true),
            // The generation path asks for the data repository first; an
            // existing one is answered as is.
            createRepository: jest.fn().mockResolvedValue({
                owner: 'ever-works',
                name: 'kiln-data',
                fullName: 'ever-works/kiln-data',
            }),
            getStatus: jest.fn().mockResolvedValue([]),
            getMainBranch: jest.fn().mockResolvedValue('main'),
            switchBranch: jest.fn().mockResolvedValue('main'),
            addAll: jest.fn(),
            commit: jest.fn().mockResolvedValue('sha'),
            push: jest.fn(),
            getWebUrl: jest.fn().mockResolvedValue('https://github.com/ever-works/kiln'),
        };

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
            ],
        }).compile();
        service = module.get(DataGeneratorService);
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        await rm(repoDir, { recursive: true, force: true });
    });

    describe('the data repository sync (every Work page load)', () => {
        it('stores every item directory, also when an item does not parse', async () => {
            await writeItem('kiln-vase', 'name: Kiln vase\ndescription: [unclosed\n');
            // What the sync used to count: one unreadable item and there are none.
            const repository = await DataRepository.create(repoDir);
            await expect(repository.getItems()).rejects.toThrow();

            await expect(service.getDataSyncSnapshot(work, user)).resolves.toMatchObject({
                itemsCount: 3,
            });
        });

        it('counts an item whose directory name is not a slug (the item reader refuses it)', async () => {
            await writeItem('Kiln.Jug', 'name: Kiln jug\n');
            const repository = await DataRepository.create(repoDir);
            await expect(repository.getItems()).rejects.toThrow(/Invalid slug/);

            await expect(service.getDataSyncSnapshot(work, user)).resolves.toMatchObject({
                itemsCount: 3,
            });
        });

        it('answers no count, so the stored one stays, when the items cannot be counted', async () => {
            const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {});
            jest.spyOn(DataRepository, 'create').mockResolvedValue({
                countItems: jest.fn().mockRejectedValue(new Error('EACCES: permission denied')),
                getConfig: jest.fn().mockResolvedValue(null),
                readMarkdownTemplate: jest.fn().mockResolvedValue(null),
            } as unknown as DataRepository);

            await expect(service.getDataSyncSnapshot(work, user)).resolves.toMatchObject({
                itemsCount: null,
            });
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('EACCES'));
        });
    });

    describe('an imported-data sync with nothing to commit', () => {
        const syncWithoutChanges = (storedCount: number) =>
            service.updateWithImportedData(
                { ...work, itemsCount: storedCount } as Work,
                user,
                { items: [], categories: [], tags: [] },
                { updateWithPullRequest: false },
            );

        beforeEach(async () => {
            // An item the item reader refuses: the sync reads "no existing items".
            await writeItem('Kiln.Jug', 'name: Kiln jug\n');
        });

        it('replaces a stale stored count with the checkout’s', async () => {
            const result = await syncWithoutChanges(6);

            expect(result).toMatchObject({ success: true, stats: { totalItemsCount: 3 } });
            expect(workOperations.updateWork).toHaveBeenCalledWith('work-1', { itemsCount: 3 });
        });

        it('writes nothing when the stored count is right', async () => {
            await syncWithoutChanges(3);

            expect(workOperations.updateWork).not.toHaveBeenCalled();
        });
    });

    describe('a generation run', () => {
        it("stores the repository's items after the run, not this run's items plus the existing ones that read", async () => {
            // An existing item the item reader refuses: the run reads "no existing items".
            await writeItem('Kiln.Jug', 'name: Kiln jug\n');
            jest.spyOn(service, 'refreshDataCache').mockResolvedValue(null);

            const result = await service.initialize(work, user, {
                name: 'Kiln',
                prompt: 'Handmade stoneware',
                generation_method: GenerationMethod.CREATE_UPDATE,
                pluginConfig: { generate_category_icons: false },
            } as any);

            expect(result).toMatchObject({ success: true, stats: { newItemsCount: 1 } });
            // 3 items were there and the run added one. The old sum stored 1 + 0.
            expect(workOperations.updateWork).toHaveBeenCalledWith('work-1', { itemsCount: 4 });
            expect(workOperations.updateWork).not.toHaveBeenCalledWith('work-1', {
                itemsCount: 1,
            });
        });

        it('leaves the stored count alone when the checkout cannot be counted', async () => {
            jest.spyOn(service, 'refreshDataCache').mockResolvedValue(null);
            jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {});
            jest.spyOn(DataRepository.prototype, 'countItems').mockRejectedValue(
                new Error('EIO: i/o error'),
            );

            const result = await service.initialize(work, user, {
                name: 'Kiln',
                prompt: 'Handmade stoneware',
                generation_method: GenerationMethod.CREATE_UPDATE,
                pluginConfig: { generate_category_icons: false },
            } as any);

            expect(result).toMatchObject({ success: true });
            for (const [, update] of workOperations.updateWork.mock.calls) {
                expect(update).not.toHaveProperty('itemsCount');
            }
        });
    });
});
