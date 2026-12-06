jest.mock('@src/generators/data-generator/data-generator.service', () => ({
    DataGeneratorService: class DataGeneratorService {},
}));
jest.mock('@src/generators/markdown-generator/markdown-generator.service', () => ({
    MarkdownGeneratorService: class MarkdownGeneratorService {},
}));
jest.mock('@src/generators/website-generator/website-generator.service', () => ({
    WebsiteGeneratorService: class WebsiteGeneratorService {},
}));

import { WorkImportService, linkedRepositoryRoles } from '../work-import.service';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ImportSourceTypeEnum, ImportWorkDto } from '@src/dto/import-work.dto';
import { WorksConfigService } from '@src/works-config/services/works-config.service';
import { DataRepository } from '@src/generators/data-generator/data-repository';
import { buildSiteContent } from '@src/generators/site-content/site-content.normalize';
import { blogSiteCopy } from '@src/generators/site-content/__tests__/fixtures';

function createWorksConfigRestoreServiceMock() {
    return {
        getConflictRepoNames: jest.fn(
            (slug: string, sourceRepoName?: string, worksConfig?: any) => {
                const repoNames = [`${slug}-data`];
                const websiteRepo = worksConfig?.websiteRepo?.split('/').pop() || `${slug}-website`;
                return repoNames
                    .concat(websiteRepo)
                    .filter((repoName) => repoName.toLowerCase() !== sourceRepoName?.toLowerCase());
            },
        ),
        sanitizeConflict: jest.fn((conflict: any, sourceRepoName?: string, worksConfig?: any) => {
            const benign = new Set<string>();
            if (sourceRepoName) benign.add(sourceRepoName.toLowerCase());
            const websiteRepo = worksConfig?.websiteRepo?.split('/').pop();
            if (websiteRepo?.toLowerCase() === sourceRepoName?.toLowerCase()) {
                benign.add(websiteRepo.toLowerCase());
            }
            const conflictingRepos = conflict.conflictingRepos.filter(
                (repoName: string) => !benign.has(repoName.toLowerCase()),
            );
            return {
                ...conflict,
                hasConflict: conflictingRepos.length > 0,
                conflictingRepos,
            };
        }),
        validateForImport: jest.fn().mockResolvedValue(undefined),
        validateRepositoryTargets: jest.fn(),
        buildSourceRepository: jest.fn((options: any) => {
            const sourceRole = options.sourceRole === undefined ? 'work' : options.sourceRole;

            return {
                url: options.sourceUrl,
                owner: options.sourceOwner,
                repo: options.sourceRepo,
                type: options.sourceType,
                importedAt: new Date('2026-04-24T00:00:00.000Z'),
                worksConfig: options.worksConfig
                    ? {
                          initialPrompt: options.worksConfig.initialPrompt,
                          websiteRepo: options.worksConfig.websiteRepo,
                          providers: options.worksConfig.providers,
                      }
                    : undefined,
                relatedRepositories: {
                    ...(sourceRole
                        ? {
                              [sourceRole]: {
                                  owner: options.sourceOwner,
                                  repo: options.sourceRepo,
                              },
                          }
                        : {}),
                    ...(options.worksConfig?.websiteRepositoryTarget
                        ? { website: options.worksConfig.websiteRepositoryTarget }
                        : {}),
                },
            };
        }),
        applyPipelineSettings: jest.fn().mockResolvedValue(undefined),
        applyInitialSchedule: jest.fn().mockResolvedValue(undefined),
        applyScheduleOverrides: jest.fn().mockResolvedValue(undefined),
        applyActivitySyncMode: jest.fn().mockResolvedValue(undefined),
        validateProviderSettings: jest.fn().mockResolvedValue(undefined),
        toResolved: jest.fn((worksConfig: any) => worksConfig ?? null),
    };
}

describe('WorkImportService.analyzeRepository', () => {
    it('does not surface the source .works/works.yml repo as a slug conflict', async () => {
        const sourceRepoAnalyzer = {
            analyzeRepository: jest.fn().mockResolvedValue({
                sourceUrl: 'https://github.com/ever-works/compare-cloud-pricing',
                owner: 'ever-works',
                repo: 'compare-cloud-pricing',
                detectedType: ImportSourceTypeEnum.WORKS_CONFIG,
                isPublic: true,
                requiresAuth: false,
                worksConfig: {
                    initialPrompt: 'Build everything',
                    websiteRepo: 'ever-works/compare-cloud-pricing',
                },
            }),
            parseGitUrl: jest.fn(),
            checkSlugConflicts: jest.fn().mockResolvedValue({
                hasConflict: true,
                conflictingRepos: ['compare-cloud-pricing'],
                suggestedSlug: 'compare-cloud-pricing-2',
            }),
        };

        const service = new WorkImportService(
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {
                getAccessToken: jest.fn().mockResolvedValue('token'),
            } as any,
            sourceRepoAnalyzer as any,
            {} as any,
            {
                parseRepositoryReference: jest.fn().mockImplementation((value?: string) => {
                    if (!value) {
                        return undefined;
                    }

                    const [owner, repo] = value.split('/');
                    return repo ? { owner, repo } : { repo: owner };
                }),
            } as any,
            createWorksConfigRestoreServiceMock() as any,
            {} as any,
            {} as any,
            {} as any,
        );

        const result = await service.analyzeRepository(
            {
                sourceUrl: 'https://github.com/ever-works/compare-cloud-pricing',
                gitProvider: 'github',
            },
            {
                id: 'user-1',
                username: 'ever-works',
            } as any,
        );

        expect(sourceRepoAnalyzer.checkSlugConflicts).toHaveBeenCalledWith(
            'ever-works',
            'compare-cloud-pricing',
            'token',
            'github',
            {
                includeRepoNames: ['compare-cloud-pricing-data'],
            },
        );
        expect(result.slugConflict).toBeUndefined();
    });

    it('does not run slug conflict checks when repository format is not detected', async () => {
        const sourceRepoAnalyzer = {
            analyzeRepository: jest.fn().mockResolvedValue({
                sourceUrl: 'https://github.com/Ntermast/Compare-Cloud-Pricing',
                owner: 'Ntermast',
                repo: 'Compare-Cloud-Pricing',
                detectedType: null,
                isPublic: true,
                requiresAuth: false,
                structure: {
                    hasConfig: false,
                    hasDataFolder: false,
                    hasReadme: false,
                    hasWorksConfig: false,
                },
            }),
            parseGitUrl: jest.fn(),
            checkSlugConflicts: jest.fn(),
        };

        const service = new WorkImportService(
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {
                getAccessToken: jest.fn().mockResolvedValue('token'),
            } as any,
            sourceRepoAnalyzer as any,
            {} as any,
            {
                parseRepositoryReference: jest.fn(),
            } as any,
            createWorksConfigRestoreServiceMock() as any,
            {} as any,
            {} as any,
            {} as any,
        );

        const result = await service.analyzeRepository(
            {
                sourceUrl: 'https://github.com/Ntermast/Compare-Cloud-Pricing',
                gitProvider: 'github',
            },
            {
                id: 'user-1',
                username: 'Ntermast',
            } as any,
        );

        expect(sourceRepoAnalyzer.checkSlugConflicts).not.toHaveBeenCalled();
        expect(result.slugConflict).toBeUndefined();
    });

    it('treats mixed-case source repo names as the same repo when sanitizing works config conflicts', async () => {
        const sourceRepoAnalyzer = {
            analyzeRepository: jest.fn().mockResolvedValue({
                sourceUrl: 'https://github.com/Ntermast/Compare-Cloud-Pricing',
                owner: 'Ntermast',
                repo: 'Compare-Cloud-Pricing',
                detectedType: ImportSourceTypeEnum.WORKS_CONFIG,
                isPublic: true,
                requiresAuth: false,
                worksConfig: {
                    initialPrompt: 'Build everything',
                    websiteRepo: 'Ntermast/Compare-Cloud-Pricing',
                },
            }),
            parseGitUrl: jest.fn(),
            checkSlugConflicts: jest.fn().mockResolvedValue({
                hasConflict: true,
                conflictingRepos: ['compare-cloud-pricing'],
                suggestedSlug: 'compare-cloud-pricing-2',
            }),
        };

        const service = new WorkImportService(
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {
                getAccessToken: jest.fn().mockResolvedValue('token'),
            } as any,
            sourceRepoAnalyzer as any,
            {} as any,
            {
                parseRepositoryReference: jest.fn().mockImplementation((value?: string) => {
                    if (!value) {
                        return undefined;
                    }

                    const [owner, repo] = value.split('/');
                    return repo ? { owner, repo } : { repo: owner };
                }),
            } as any,
            createWorksConfigRestoreServiceMock() as any,
            {} as any,
            {} as any,
            {} as any,
        );

        const result = await service.analyzeRepository(
            {
                sourceUrl: 'https://github.com/Ntermast/Compare-Cloud-Pricing',
                gitProvider: 'github',
            },
            {
                id: 'user-1',
                username: 'Ntermast',
            } as any,
        );

        expect(result.slugConflict).toBeUndefined();
    });
});

describe('WorkImportService.initiateImport', () => {
    function createLinkedImportService(templateCatalogService?: {
        getWebsiteTemplateIdForNewWork: jest.Mock;
    }) {
        const workRepository = {
            findByOwnerAndSlug: jest.fn().mockResolvedValue(null),
            create: jest.fn().mockImplementation(async (input) => ({
                id: `work-${input.slug}`,
                ...input,
            })),
            update: jest.fn().mockResolvedValue(undefined),
        };
        const generationHistoryRepository = {
            createEntry: jest.fn().mockResolvedValue({
                id: 'history-1',
                startedAt: new Date('2026-08-23T00:00:00.000Z'),
            }),
        };
        const sourceRepoAnalyzer = {
            parseGitUrl: jest.fn().mockImplementation((sourceUrl: string) => {
                const [, owner, repo] = new URL(sourceUrl).pathname.split('/');
                return { owner, repo, provider: 'github' };
            }),
        };
        const service = new WorkImportService(
            workRepository as any,
            generationHistoryRepository as any,
            {} as any,
            {} as any,
            {} as any,
            { getAccessToken: jest.fn().mockResolvedValue(undefined) } as any,
            sourceRepoAnalyzer as any,
            {} as any,
            {} as any,
            createWorksConfigRestoreServiceMock() as any,
            {} as any,
            {} as any,
            { emit: jest.fn() } as any,
            undefined,
            undefined,
            templateCatalogService as any,
        );

        (service as any).handleLinkExisting = jest.fn().mockImplementation(async (work) => ({
            status: 'success',
            workId: work.id,
            message: 'Work linked to existing repositories',
        }));
        (service as any).dispatchImportTask = jest.fn().mockResolvedValue(undefined);

        return { service, workRepository };
    }

    it.each([
        ['Ever Works Data', 'Ever Works', 'ever-works'],
        ['Ever Works Website', 'Ever Works', 'ever-works'],
    ])(
        'keeps legacy DATA_REPO suffix normalization for %s',
        async (requestedName, expectedName, expectedSlug) => {
            const { service, workRepository } = createLinkedImportService();

            await expect(
                service.initiateImport(
                    {
                        sourceUrl: 'https://github.com/ever-works/ever-works-data',
                        sourceType: ImportSourceTypeEnum.DATA_REPO,
                        name: requestedName,
                        owner: 'ever-works',
                        organization: true,
                        restoreWorksConfig: false,
                        sync: false,
                        gitProvider: 'github',
                    } as any,
                    { id: 'user-1', username: 'ever-works' } as any,
                ),
            ).resolves.toMatchObject({ status: 'success' });

            expect(workRepository.create).toHaveBeenCalledWith(
                expect.objectContaining({ name: expectedName, slug: expectedSlug }),
                expect.anything(),
            );
        },
    );

    it('preserves explicit linked Work names and derives distinct slugs from their full names', async () => {
        const { service, workRepository } = createLinkedImportService();
        const user = {
            id: 'user-1',
            username: 'ever-works',
        } as any;

        await service.initiateImport(
            {
                sourceUrl: 'https://github.com/ever-works/ever-works',
                sourceType: ImportSourceTypeEnum.LINK_EXISTING,
                name: 'Ever Works Platform',
                gitProvider: 'github',
                organization: true,
            } as any,
            user,
        );
        await service.initiateImport(
            {
                sourceUrl: 'https://github.com/ever-works/ever-works-website',
                sourceType: ImportSourceTypeEnum.LINK_EXISTING,
                name: 'Ever Works Website',
                gitProvider: 'github',
                organization: true,
            } as any,
            user,
        );

        expect(workRepository.create.mock.calls.map(([input]) => input)).toEqual([
            expect.objectContaining({
                name: 'Ever Works Platform',
                slug: 'ever-works-platform',
            }),
            expect.objectContaining({
                name: 'Ever Works Website',
                slug: 'ever-works-website',
            }),
        ]);
        expect(workRepository.findByOwnerAndSlug.mock.calls.map(([input]) => input.slug)).toEqual([
            'ever-works-platform',
            'ever-works-website',
        ]);
    });

    it('keeps explicit display names exact after the existing security and length transform', async () => {
        for (const name of ['Ever Works Platform', 'Ever Works Website']) {
            const dto = plainToInstance(ImportWorkDto, {
                sourceUrl: 'https://github.com/ever-works/example',
                sourceType: ImportSourceTypeEnum.LINK_EXISTING,
                name,
                gitProvider: 'github',
            });

            await expect(validate(dto)).resolves.toHaveLength(0);
            expect(dto.name).toBe(name);
        }

        const sanitized = plainToInstance(ImportWorkDto, {
            sourceUrl: 'https://github.com/ever-works/example',
            sourceType: ImportSourceTypeEnum.LINK_EXISTING,
            name: `  Ever\u0000\n Works Website ${'x'.repeat(120)}`,
            gitProvider: 'github',
        });
        await expect(validate(sanitized)).resolves.toHaveLength(0);
        expect(sanitized.name).not.toMatch(/[\u0000\r\n]/);
        expect(sanitized.name.length).toBeLessThanOrEqual(100);
    });

    it('keeps repository-derived linked Work name normalization compatible', async () => {
        const { service, workRepository } = createLinkedImportService();

        await service.onboardLinkedRepository(
            {
                sourceUrl: 'https://github.com/ever-works/ever-works-website',
                sourceOwner: 'ever-works',
                sourceRepo: 'ever-works-website',
                name: 'Ever Works Website',
                gitProvider: 'github',
                organization: true,
            },
            {
                id: 'user-1',
                username: 'ever-works',
            } as any,
        );

        expect(workRepository.create).toHaveBeenCalledWith(
            expect.objectContaining({
                name: 'Ever Works',
                slug: 'ever-works',
            }),
            expect.anything(),
        );
    });

    // templates-catalog FR-5 f. An imported Work names no website template,
    // so it inherits the user's saved default; when that default is a
    // RETIRED row (an App Blueprint), inheriting it would generate or update
    // the Work's website from the Blueprint. The catalog then names the
    // template to pin instead, and the import stores it.
    describe('a retired saved website default', () => {
        const user = { id: 'user-1', username: 'ever-works' } as any;
        const importDto = {
            sourceUrl: 'https://github.com/ever-works/ever-works-data',
            sourceType: ImportSourceTypeEnum.DATA_REPO,
            name: 'Ever Works',
            owner: 'ever-works',
            organization: true,
            restoreWorksConfig: false,
            sync: false,
            gitProvider: 'github',
        } as any;
        const linkedInput = {
            sourceUrl: 'https://github.com/ever-works/ever-works-website',
            sourceOwner: 'ever-works',
            sourceRepo: 'ever-works-website',
            name: 'Ever Works Website',
            gitProvider: 'github',
            organization: true,
        };

        it('pins an imported Work to the template the catalog names', async () => {
            const templateCatalog = {
                getWebsiteTemplateIdForNewWork: jest.fn().mockResolvedValue('classic'),
            };
            const { service, workRepository } = createLinkedImportService(templateCatalog);

            await service.initiateImport(importDto, user);

            expect(templateCatalog.getWebsiteTemplateIdForNewWork).toHaveBeenCalledWith(
                'user-1',
                undefined,
            );
            expect(workRepository.create).toHaveBeenCalledWith(
                expect.objectContaining({ websiteTemplateId: 'classic' }),
                expect.anything(),
            );
        });

        it('pins a linked-repository onboarding Work the same way', async () => {
            const templateCatalog = {
                getWebsiteTemplateIdForNewWork: jest.fn().mockResolvedValue('classic'),
            };
            const { service, workRepository } = createLinkedImportService(templateCatalog);

            await service.onboardLinkedRepository(linkedInput, user);

            expect(workRepository.create).toHaveBeenCalledWith(
                expect.objectContaining({ websiteTemplateId: 'classic' }),
                expect.anything(),
            );
        });

        it('stores no template, as before, when the saved default may be inherited', async () => {
            const templateCatalog = {
                getWebsiteTemplateIdForNewWork: jest.fn().mockResolvedValue(null),
            };
            const { service, workRepository } = createLinkedImportService(templateCatalog);

            await service.initiateImport(importDto, user);
            await service.onboardLinkedRepository(linkedInput, user);

            for (const [data] of workRepository.create.mock.calls) {
                expect(data).not.toHaveProperty('websiteTemplateId');
            }
        });
    });

    it('passes updated works_config source repository data to the import dispatcher path', async () => {
        const workRepository = {
            findByOwnerAndSlug: jest.fn().mockResolvedValue(null),
            create: jest.fn().mockResolvedValue({
                id: 'dir-1',
                slug: 'compare-cloud-pricing',
                name: 'Compare Cloud Pricing',
                owner: 'Ntermast',
                organization: false,
                gitProvider: 'github',
            }),
            update: jest.fn().mockResolvedValue(undefined),
        };

        const generationHistoryRepository = {
            createEntry: jest.fn().mockResolvedValue({
                id: 'history-1',
                startedAt: new Date('2026-04-24T00:00:00.000Z'),
            }),
        };

        const sourceRepoAnalyzer = {
            parseGitUrl: jest.fn().mockReturnValue({
                owner: 'Ntermast',
                repo: 'Compare-Cloud-Pricing',
                provider: 'github',
            }),
            checkSlugConflicts: jest.fn().mockResolvedValue({
                hasConflict: false,
                conflictingRepos: [],
                suggestedSlug: 'compare-cloud-pricing',
            }),
        };

        const worksConfigService = {
            loadFromRepository: jest.fn().mockResolvedValue({
                initialPrompt: 'Build everything',
                websiteRepo: 'Ntermast/Compare-Cloud-Pricing-Website',
                websiteRepositoryTarget: {
                    owner: 'Ntermast',
                    repo: 'Compare-Cloud-Pricing-Website',
                },
                providers: {
                    ai: 'groq',
                    pipeline: 'agent-pipeline',
                },
            }),
            parseRepositoryReference: jest.fn().mockImplementation((value?: string) => {
                if (!value) {
                    return undefined;
                }

                const [owner, repo] = value.split('/');
                return repo ? { owner, repo } : { repo: owner };
            }),
        };

        const service = new WorkImportService(
            workRepository as any,
            generationHistoryRepository as any,
            {} as any,
            {} as any,
            {} as any,
            {
                getAccessToken: jest.fn().mockResolvedValue('token'),
            } as any,
            sourceRepoAnalyzer as any,
            {} as any,
            worksConfigService as any,
            createWorksConfigRestoreServiceMock() as any,
            {} as any,
            {
                validateSelectedProviders: jest.fn().mockResolvedValue(undefined),
                validateRequiredProvidersForPipeline: jest.fn().mockResolvedValue(undefined),
            } as any,
            {
                emit: jest.fn(),
            } as any,
        );

        const dispatchImportTask = jest.fn().mockResolvedValue(undefined);
        (service as any).dispatchImportTask = dispatchImportTask;

        const result = await service.initiateImport(
            {
                sourceUrl: 'https://github.com/Ntermast/Compare-Cloud-Pricing',
                sourceType: ImportSourceTypeEnum.WORKS_CONFIG,
                name: 'Compare Cloud Pricing',
                gitProvider: 'github',
                deployProvider: 'vercel',
                organization: false,
            } as any,
            {
                id: 'user-1',
                username: 'Ntermast',
            } as any,
        );

        expect(result.status).toBe('success');
        expect(dispatchImportTask).toHaveBeenCalled();

        const dispatchedWork = dispatchImportTask.mock.calls[0][0];
        expect(dispatchedWork.sourceRepository).toMatchObject({
            owner: 'Ntermast',
            repo: 'Compare-Cloud-Pricing',
            type: ImportSourceTypeEnum.WORKS_CONFIG,
            relatedRepositories: {
                work: {
                    owner: 'Ntermast',
                    repo: 'Compare-Cloud-Pricing',
                },
                website: {
                    owner: 'Ntermast',
                    repo: 'Compare-Cloud-Pricing-Website',
                },
            },
        });
    });

    it('marks an awesome README source repo as the main repo when reuse mode is selected', async () => {
        const workRepository = {
            findByOwnerAndSlug: jest.fn().mockResolvedValue(null),
            create: jest.fn().mockResolvedValue({
                id: 'dir-1',
                slug: 'awesome-cloud',
                name: 'Awesome Cloud',
                owner: 'ever-works',
                organization: false,
                gitProvider: 'github',
            }),
            update: jest.fn().mockResolvedValue(undefined),
            recordGenerationStartTime: jest.fn().mockResolvedValue(undefined),
            updateGenerateStatus: jest.fn().mockResolvedValue(undefined),
        };

        const generationHistoryRepository = {
            createEntry: jest.fn().mockResolvedValue({
                id: 'history-1',
                startedAt: new Date('2026-04-24T00:00:00.000Z'),
            }),
            updateEntry: jest.fn().mockResolvedValue(undefined),
        };

        const sourceRepoAnalyzer = {
            parseGitUrl: jest.fn().mockReturnValue({
                owner: 'ever-works',
                repo: 'awesome-cloud',
                provider: 'github',
            }),
            checkSlugConflicts: jest.fn().mockResolvedValue({
                hasConflict: false,
                conflictingRepos: [],
                suggestedSlug: 'awesome-cloud',
            }),
        };

        const worksConfigRestoreService = createWorksConfigRestoreServiceMock();
        const importDispatcher = {
            dispatchWorkImport: jest.fn().mockResolvedValue('import-run-1'),
        };

        const service = new WorkImportService(
            workRepository as any,
            generationHistoryRepository as any,
            {} as any,
            {} as any,
            {} as any,
            {
                getAccessToken: jest.fn().mockResolvedValue('token'),
            } as any,
            sourceRepoAnalyzer as any,
            {} as any,
            {
                loadFromRepository: jest.fn().mockResolvedValue(null),
                parseRepositoryReference: jest.fn(),
            } as any,
            worksConfigRestoreService as any,
            {} as any,
            {
                validateSelectedProviders: jest.fn().mockResolvedValue(undefined),
                validateRequiredProvidersForPipeline: jest.fn().mockResolvedValue(undefined),
            } as any,
            {
                emit: jest.fn(),
            } as any,
            importDispatcher as any,
        );

        const result = await service.initiateImport(
            {
                sourceUrl: 'https://github.com/ever-works/awesome-cloud',
                sourceType: ImportSourceTypeEnum.AWESOME_README,
                awesomeReadmeImportMode: 'reuse_source',
                name: 'Awesome Cloud',
                gitProvider: 'github',
                deployProvider: 'vercel',
                organization: false,
                sync: false,
            } as any,
            {
                id: 'user-1',
                username: 'ever-works',
            } as any,
        );

        expect(result.status).toBe('success');
        expect(worksConfigRestoreService.buildSourceRepository).toHaveBeenCalledWith(
            expect.objectContaining({
                sourceType: ImportSourceTypeEnum.AWESOME_README,
                sourceRole: 'work',
                worksConfig: null,
            }),
        );
        expect(workRepository.update).toHaveBeenCalledWith(
            'dir-1',
            expect.objectContaining({
                sourceRepository: expect.objectContaining({
                    relatedRepositories: expect.objectContaining({
                        work: {
                            owner: 'ever-works',
                            repo: 'awesome-cloud',
                        },
                    }),
                }),
            }),
        );
        expect(importDispatcher.dispatchWorkImport).toHaveBeenCalledWith(
            expect.objectContaining({
                options: expect.objectContaining({
                    reuseSourceRepositoryAsMain: true,
                }),
            }),
        );
    });

    it('does not restore .works/works.yml settings for data repo imports when disabled', async () => {
        const workRepository = {
            findByOwnerAndSlug: jest.fn().mockResolvedValue(null),
            create: jest.fn().mockResolvedValue({
                id: 'dir-1',
                slug: 'compare-cloud-pricing',
                name: 'Compare Cloud Pricing',
                owner: 'Ntermast',
                organization: false,
                gitProvider: 'github',
            }),
            update: jest.fn().mockResolvedValue(undefined),
        };

        const generationHistoryRepository = {
            createEntry: jest.fn().mockResolvedValue({
                id: 'history-1',
                startedAt: new Date('2026-04-24T00:00:00.000Z'),
            }),
        };

        const sourceRepoAnalyzer = {
            parseGitUrl: jest.fn().mockReturnValue({
                owner: 'Ntermast',
                repo: 'Compare-Cloud-Pricing-data',
                provider: 'github',
            }),
            checkSlugConflicts: jest.fn().mockResolvedValue({
                hasConflict: false,
                conflictingRepos: [],
                suggestedSlug: 'compare-cloud-pricing',
            }),
        };

        const worksConfigService = {
            loadFromRepository: jest.fn(),
            parseRepositoryReference: jest.fn(),
        };
        const worksConfigRestoreService = createWorksConfigRestoreServiceMock();

        const service = new WorkImportService(
            workRepository as any,
            generationHistoryRepository as any,
            {} as any,
            {} as any,
            {} as any,
            {
                getAccessToken: jest.fn().mockResolvedValue('token'),
            } as any,
            sourceRepoAnalyzer as any,
            {} as any,
            worksConfigService as any,
            worksConfigRestoreService as any,
            {} as any,
            {
                validateSelectedProviders: jest.fn().mockResolvedValue(undefined),
                validateRequiredProvidersForPipeline: jest.fn().mockResolvedValue(undefined),
            } as any,
            {
                emit: jest.fn(),
            } as any,
        );

        const dispatchImportTask = jest.fn().mockResolvedValue(undefined);
        (service as any).dispatchImportTask = dispatchImportTask;

        const result = await service.initiateImport(
            {
                sourceUrl: 'https://github.com/Ntermast/Compare-Cloud-Pricing-data',
                sourceType: ImportSourceTypeEnum.DATA_REPO,
                name: 'Compare Cloud Pricing',
                gitProvider: 'github',
                deployProvider: 'vercel',
                organization: false,
                restoreWorksConfig: false,
            } as any,
            {
                id: 'user-1',
                username: 'Ntermast',
            } as any,
        );

        expect(result.status).toBe('success');
        expect(worksConfigService.loadFromRepository).not.toHaveBeenCalled();
        expect(worksConfigRestoreService.applyPipelineSettings).not.toHaveBeenCalled();
        expect(worksConfigRestoreService.validateProviderSettings).not.toHaveBeenCalled();
        expect(worksConfigRestoreService.validateRepositoryTargets).not.toHaveBeenCalled();
        expect(worksConfigRestoreService.buildSourceRepository).toHaveBeenCalledWith(
            expect.objectContaining({
                sourceType: ImportSourceTypeEnum.DATA_REPO,
                sourceRole: 'data',
                worksConfig: null,
            }),
        );
        expect(dispatchImportTask.mock.calls[0][6]).toBeNull();
    });
});

describe('WorkImportService.syncWork', () => {
    it('does not treat linked existing works as source-syncable imports', async () => {
        const importExecutor = {
            importFromDataRepo: jest.fn(),
            importFromAwesomeReadme: jest.fn(),
            importFromWorksConfig: jest.fn(),
        };

        const service = new WorkImportService(
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            importExecutor as any,
            {} as any,
            createWorksConfigRestoreServiceMock() as any,
            {} as any,
            {} as any,
            {
                emit: jest.fn(),
            } as any,
        );

        const work = {
            id: 'dir-1',
            sourceRepository: {
                url: 'https://github.com/Ntermast/Compare-Cloud-Pricing',
                owner: 'Ntermast',
                repo: 'Compare-Cloud-Pricing',
                type: ImportSourceTypeEnum.LINK_EXISTING,
                importedAt: new Date('2026-04-24T00:00:00.000Z'),
            },
        } as any;

        const result = await service.syncWork(work, {
            id: 'user-1',
            username: 'Ntermast',
        } as any);

        expect(result).toMatchObject({
            success: false,
            workId: 'dir-1',
            error: 'Linked works use existing repositories directly and cannot be synced from an import source.',
        });
        expect(importExecutor.importFromDataRepo).not.toHaveBeenCalled();
        expect(importExecutor.importFromAwesomeReadme).not.toHaveBeenCalled();
        expect(importExecutor.importFromWorksConfig).not.toHaveBeenCalled();
    });

    it('updates the in-memory work source repository before works config sync import runs', async () => {
        const importExecutor = {
            importFromWorksConfig: jest.fn().mockResolvedValue({
                success: true,
                workId: 'dir-1',
                itemsImported: 0,
            }),
        };

        const service = new WorkImportService(
            {
                update: jest.fn().mockResolvedValue(undefined),
            } as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {
                getAccessToken: jest.fn().mockResolvedValue('token'),
                getWebUrl: jest
                    .fn()
                    .mockReturnValue('https://github.com/Ntermast/Compare-Cloud-Pricing'),
            } as any,
            {} as any,
            importExecutor as any,
            {
                loadFromRepository: jest.fn().mockResolvedValue({
                    initialPrompt: 'Build everything',
                    websiteRepo: 'Ntermast/Compare-Cloud-Pricing-Website',
                    websiteRepositoryTarget: {
                        owner: 'Ntermast',
                        repo: 'Compare-Cloud-Pricing-Website',
                    },
                }),
            } as any,
            createWorksConfigRestoreServiceMock() as any,
            {} as any,
            {} as any,
            {
                emit: jest.fn(),
            } as any,
        );

        const work = {
            id: 'dir-1',
            gitProvider: 'github',
            scheduledUpdatesEnabled: false,
            sourceRepository: {
                url: 'https://github.com/Ntermast/Compare-Cloud-Pricing',
                owner: 'Ntermast',
                repo: 'Compare-Cloud-Pricing',
                type: ImportSourceTypeEnum.WORKS_CONFIG,
                importedAt: new Date('2026-04-24T00:00:00.000Z'),
                relatedRepositories: {
                    website: {
                        owner: 'Ntermast',
                        repo: 'old-website-repo',
                    },
                },
            },
        } as any;

        const result = await service.syncWork(work, {
            id: 'user-1',
            username: 'Ntermast',
        } as any);

        expect(result.success).toBe(true);
        expect(importExecutor.importFromWorksConfig).toHaveBeenCalledWith(
            expect.objectContaining({
                work: expect.objectContaining({
                    sourceRepository: expect.objectContaining({
                        relatedRepositories: expect.objectContaining({
                            website: {
                                owner: 'Ntermast',
                                repo: 'Compare-Cloud-Pricing-Website',
                            },
                        }),
                    }),
                }),
            }),
        );
    });
});

// EW-742 P3.2 T22 — WorkImportService is the second Tier 2 dispatcher
// site (after WorkGen). Work entity has tenantId directly so we call
// `stamper.stamp(work.tenantId ?? null)` without an extra Work lookup.
describe('WorkImportService.dispatchImportTask — T22 tenant runtime binding capture', () => {
    const TENANT_ID = '00000000-0000-0000-0000-00000000aaaa';

    async function dispatchOnce(opts: {
        stamperResult?: { providerId: string | null; credentialVersion: number | null };
        stamperThrows?: boolean;
        workTenantId?: string | null;
    }) {
        const workRepository = {
            recordGenerationStartTime: jest.fn().mockResolvedValue(undefined),
            updateGenerateStatus: jest.fn().mockResolvedValue(undefined),
        };
        const generationHistoryRepository = {
            updateEntry: jest.fn().mockResolvedValue(undefined),
        };
        const importDispatcher = {
            dispatchWorkImport: jest.fn().mockResolvedValue('import-run-t22'),
        };
        const stamperMock = {
            stamp: opts.stamperThrows
                ? jest.fn().mockRejectedValue(new Error('stamper boom'))
                : jest.fn().mockResolvedValue(
                      opts.stamperResult ?? {
                          providerId: null,
                          credentialVersion: null,
                      },
                  ),
        };

        const service = new WorkImportService(
            workRepository as any,
            generationHistoryRepository as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            { emit: jest.fn() } as any,
            importDispatcher as any,
            stamperMock as any,
        );

        const work: any = {
            id: 'work-t22',
            tenantId: opts.workTenantId ?? null,
        };
        const user: any = { id: 'user-1' };
        const dto: any = {
            sourceUrl: 'https://github.com/ever-works/foo',
            sourceType: ImportSourceTypeEnum.DATA_REPO,
        };
        const parsed = { owner: 'ever-works', repo: 'foo' };
        const history: any = { id: 'h-1', startedAt: new Date() };
        const context: any = { triggeredBy: 'user' };

        await (service as any).dispatchImportTask(work, user, dto, parsed, history, context, null);

        return {
            payload: importDispatcher.dispatchWorkImport.mock.calls.at(-1)?.[0] as any,
            stamperMock,
        };
    }

    it('stamps payload with stamper result when overlay is active', async () => {
        const { payload, stamperMock } = await dispatchOnce({
            workTenantId: TENANT_ID,
            stamperResult: { providerId: 'trigger', credentialVersion: 14 },
        });
        expect(stamperMock.stamp).toHaveBeenCalledWith(TENANT_ID);
        expect(payload).toMatchObject({
            workId: 'work-t22',
            providerId: 'trigger',
            credentialVersion: 14,
        });
    });

    it('ships null/null when work has no tenantId', async () => {
        const { payload, stamperMock } = await dispatchOnce({
            workTenantId: null,
            stamperResult: { providerId: null, credentialVersion: null },
        });
        expect(stamperMock.stamp).toHaveBeenCalledWith(null);
        expect(payload.providerId).toBeNull();
        expect(payload.credentialVersion).toBeNull();
    });

    it('fails open on stamper throw', async () => {
        const { payload } = await dispatchOnce({
            workTenantId: TENANT_ID,
            stamperThrows: true,
        });
        expect(payload.providerId).toBeNull();
        expect(payload.credentialVersion).toBeNull();
    });
});

describe('linked repository roles', () => {
    it('records the data repo when the name-derived slug differs from its base name', () => {
        expect(
            linkedRepositoryRoles('awesome-to-do-apps', {
                owner: 'ever-works',
                repo: 'awesome-todo-apps-data',
            }),
        ).toEqual({ data: { owner: 'ever-works', repo: 'awesome-todo-apps-data' } });
    });

    it('records the website repo the same way', () => {
        expect(
            linkedRepositoryRoles('awesome-to-do-apps', {
                owner: 'ever-works',
                repo: 'awesome-todo-apps-website',
            }),
        ).toEqual({ website: { owner: 'ever-works', repo: 'awesome-todo-apps-website' } });
    });

    it.each([
        ['matching data repo', 'ever-works', 'ever-works-data'],
        ['matching website repo', 'ever-works', 'ever-works-website'],
        ['matching data repo in another case', 'awesome-to-do-apps', 'Awesome-To-Do-Apps-Data'],
        ['repo of no known role', 'compare-cloud-pricing', 'Compare-Cloud-Pricing'],
    ])('records nothing for a %s', (_label, slug, repo) => {
        expect(linkedRepositoryRoles(slug, { owner: 'ever-works', repo })).toBeUndefined();
    });

    it('treats the role suffix case-insensitively and keeps the repo name as given', () => {
        expect(
            linkedRepositoryRoles('awesome-to-do-apps', {
                owner: 'ever-works',
                repo: 'Awesome-Todo-Apps-Data',
            }),
        ).toEqual({ data: { owner: 'ever-works', repo: 'Awesome-Todo-Apps-Data' } });
    });

    it('records a data repo whose name is the slug itself (the derived name would be `<slug>-data`)', () => {
        expect(
            linkedRepositoryRoles('acme-data', { owner: 'ever-works', repo: 'acme-data' }),
        ).toEqual({
            data: { owner: 'ever-works', repo: 'acme-data' },
        });
    });

    function createService() {
        const workRepository = { update: jest.fn().mockResolvedValue(undefined) };
        const generationHistoryRepository = {
            createEntry: jest.fn().mockResolvedValue({ id: 'history-1' }),
            updateEntry: jest.fn().mockResolvedValue(undefined),
        };
        const service = new WorkImportService(
            workRepository as any,
            generationHistoryRepository as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            createWorksConfigRestoreServiceMock() as any,
            {} as any,
            {} as any,
            { emit: jest.fn() } as any,
        );
        return { service, workRepository };
    }

    const user = { id: 'user-1', username: 'evereq' } as any;
    const link = (service: WorkImportService, slug: string, repo: string) =>
        (service as any).handleLinkExisting(
            { id: 'work-1', slug },
            {
                sourceUrl: `https://github.com/ever-works/${repo}`,
                sourceType: ImportSourceTypeEnum.LINK_EXISTING,
                name: 'Awesome To-Do Apps',
            },
            { owner: 'ever-works', repo },
            user,
        );

    it('stores the data role on a linked Work whose slug differs from the data repo', async () => {
        const { service, workRepository } = createService();

        await link(service, 'awesome-to-do-apps', 'awesome-todo-apps-data');

        const [, update] = workRepository.update.mock.calls[0];
        expect(update.sourceRepository).toMatchObject({
            owner: 'ever-works',
            repo: 'awesome-todo-apps-data',
            type: ImportSourceTypeEnum.LINK_EXISTING,
            relatedRepositories: { data: { owner: 'ever-works', repo: 'awesome-todo-apps-data' } },
        });
    });

    it('leaves the source record as before when the names already match', async () => {
        const { service, workRepository } = createService();

        await link(service, 'awesome-crm', 'awesome-crm-data');

        const [, update] = workRepository.update.mock.calls[0];
        expect(update.sourceRepository).not.toHaveProperty('relatedRepositories');
    });

    describe('GitHub repository id', () => {
        const linkWithId = (
            service: WorkImportService,
            repositoryId?: string,
            gitProvider = 'github',
        ) =>
            (service as any).handleLinkExisting(
                { id: 'work-1', slug: 'ever-works' },
                {
                    sourceUrl: 'https://github.com/ever-works/ever-works-data',
                    sourceType: ImportSourceTypeEnum.LINK_EXISTING,
                    name: 'Ever Works',
                    gitProvider,
                },
                { owner: 'ever-works', repo: 'ever-works-data' },
                user,
                {
                    mode: 'github_app_installation',
                    providerId: 'github',
                    installationId: '4242',
                    installationRepositoryId: 'snapshot-row-uuid',
                    repoFullName: 'ever-works/ever-works-data',
                },
                repositoryId,
            );

        it('records the id it is given, and leaves the snapshot row uuid in auth only', async () => {
            const { service, workRepository } = createService();

            await linkWithId(service, '556677');

            const [, update] = workRepository.update.mock.calls[0];
            expect(update.sourceRepository.repositoryId).toBe('556677');
            expect(update.sourceRepository.auth.installationRepositoryId).toBe('snapshot-row-uuid');
        });

        it.each([
            ['no id', undefined],
            ['a uuid', '3f2b8c1e-6a4d-4c1e-9b7a-0d5e1f2a3b4c'],
            ['zero', '0'],
            ['a padded number', ' 5 '],
            ['text', 'abc'],
        ])('records nothing for %s', async (_label, value) => {
            const { service, workRepository } = createService();

            await linkWithId(service, value);

            const [, update] = workRepository.update.mock.calls[0];
            expect(update.sourceRepository).not.toHaveProperty('repositoryId');
        });

        it('records nothing for a repository that is not on GitHub', async () => {
            const { service, workRepository } = createService();

            await linkWithId(service, '556677', 'gitlab');

            const [, update] = workRepository.update.mock.calls[0];
            expect(update.sourceRepository).not.toHaveProperty('repositoryId');
        });

        it('onboardLinkedRepository passes the id through to the link', async () => {
            const { service } = createService();
            (service as any).workRepository.findByOwnerAndSlug = jest.fn().mockResolvedValue(null);
            (service as any).workRepository.create = jest
                .fn()
                .mockImplementation(async (input) => ({ id: 'work-new', ...input }));
            (service as any).getWebsiteTemplateIdForNewWork = jest.fn().mockResolvedValue(null);
            (service as any).recordWorkCreated = jest.fn().mockResolvedValue(undefined);
            const handleLinkExisting = jest.fn().mockResolvedValue({ status: 'success' });
            (service as any).handleLinkExisting = handleLinkExisting;

            await service.onboardLinkedRepository(
                {
                    sourceUrl: 'https://github.com/ever-works/ever-works-data',
                    sourceOwner: 'ever-works',
                    sourceRepo: 'ever-works-data',
                    name: 'Ever Works',
                    gitProvider: 'github',
                    repositoryId: '556677',
                },
                user,
            );

            expect(handleLinkExisting.mock.calls[0][5]).toBe('556677');
        });
    });
});

// An imported Work keeps the kind its source's `.works/works.yml` declares
// (`kind:`), for the imports that copy (`data_repo`) or generate
// (`works_config`) that kind's data repository. Anything else keeps the
// column default, as every import did before.
describe('WorkImportService.initiateImport — the imported Work keeps its kind', () => {
    type ServiceArgs = ConstructorParameters<typeof WorkImportService>;

    const user = { id: 'user-1', username: 'ever-works' } as unknown as Parameters<
        WorkImportService['initiateImport']
    >[1];

    // The real parser, so a test can hand the import exactly what a file gives.
    const parseWorksConfig = (content: string) =>
        new WorksConfigService(
            {} as unknown as ConstructorParameters<typeof WorksConfigService>[0],
        ).parse(content);

    function createService(options: { worksConfig: unknown; templateId?: string | null }) {
        const workRepository = {
            findByOwnerAndSlug: jest.fn().mockResolvedValue(null),
            create: jest.fn().mockImplementation(async (input: Record<string, unknown>) => ({
                id: `work-${String(input.slug)}`,
                ...input,
            })),
            update: jest.fn().mockResolvedValue(undefined),
        };
        const worksConfigService = {
            loadFromRepository: jest.fn().mockResolvedValue(options.worksConfig),
        };
        const templateCatalog = {
            getWebsiteTemplateIdForNewWork: jest.fn().mockResolvedValue(options.templateId ?? null),
        };
        // Each collaborator typed as the parameter it fills, so a change to the
        // constructor's order fails the type check instead of passing silently.
        const args: ServiceArgs = [
            workRepository as unknown as ServiceArgs[0],
            {
                createEntry: jest.fn().mockResolvedValue({
                    id: 'history-1',
                    startedAt: new Date('2026-11-29T00:00:00.000Z'),
                }),
            } as unknown as ServiceArgs[1],
            {} as unknown as ServiceArgs[2],
            {} as unknown as ServiceArgs[3],
            {} as unknown as ServiceArgs[4],
            // No token: slug-conflict checks are skipped, as in the other suites.
            { getAccessToken: jest.fn().mockResolvedValue(undefined) } as unknown as ServiceArgs[5],
            {
                parseGitUrl: jest.fn().mockImplementation((sourceUrl: string) => {
                    const [, owner, repo] = new URL(sourceUrl).pathname.split('/');
                    return { owner, repo, provider: 'github' };
                }),
            } as unknown as ServiceArgs[6],
            {} as unknown as ServiceArgs[7],
            worksConfigService as unknown as ServiceArgs[8],
            createWorksConfigRestoreServiceMock() as unknown as ServiceArgs[9],
            {} as unknown as ServiceArgs[10],
            {
                validateSelectedProviders: jest.fn().mockResolvedValue(undefined),
            } as unknown as ServiceArgs[11],
            { emit: jest.fn() } as unknown as ServiceArgs[12],
            undefined,
            undefined,
            templateCatalog as unknown as ServiceArgs[15],
        ];
        const service = new WorkImportService(...args);
        const dispatchImportTask = jest.fn().mockResolvedValue(undefined);
        (service as unknown as { dispatchImportTask: jest.Mock }).dispatchImportTask =
            dispatchImportTask;

        return { service, workRepository, worksConfigService, templateCatalog, dispatchImportTask };
    }

    function importDto(
        sourceType: ImportSourceTypeEnum,
        extra: Partial<ImportWorkDto> = {},
    ): ImportWorkDto {
        return {
            sourceUrl: 'https://github.com/ever-works/acme-blog-data',
            sourceType,
            name: 'Acme Blog',
            owner: 'ever-works',
            organization: true,
            sync: false,
            gitProvider: 'github',
            ...extra,
        } as ImportWorkDto;
    }

    function createdWork(workRepository: { create: jest.Mock }): Record<string, unknown> {
        expect(workRepository.create).toHaveBeenCalledTimes(1);
        return workRepository.create.mock.calls[0][0];
    }

    it.each([
        [
            'a YAML 1.1 merge key',
            '%YAML 1.1\n---\nkind: blog\ninitial_prompt: Write\nspec: &a {<<: *a}\n',
        ],
        ['an alias', 'kind: blog\ninitial_prompt: Write\nmetadata: &a\n  self: *a\n'],
    ])(
        'refuses a source works.yml with %s into its own anchor, naming the reason, and creates no Work',
        async (_label, content) => {
            const { service, workRepository, worksConfigService, dispatchImportTask } =
                createService({
                    worksConfig: null,
                });
            // The real reader, over a source repository that holds this file.
            const reader = new WorksConfigService({
                getFileContent: jest.fn().mockResolvedValue({ content, encoding: 'utf-8' }),
            } as unknown as ConstructorParameters<typeof WorksConfigService>[0]);
            worksConfigService.loadFromRepository.mockImplementation(
                (owner: string, repo: string) => reader.loadFromRepository(owner, repo),
            );

            const result = await service.initiateImport(
                importDto(ImportSourceTypeEnum.WORKS_CONFIG),
                user,
            );

            expect(result).toMatchObject({ status: 'error' });
            expect((result as { message: string }).message).toMatch(
                /^Invalid works config at \.works\/works\.yml: .*recursive alias/,
            );
            expect(workRepository.create).not.toHaveBeenCalled();
            expect(dispatchImportTask).not.toHaveBeenCalled();
        },
    );

    it.each([
        [ImportSourceTypeEnum.WORKS_CONFIG, 'blog'],
        [ImportSourceTypeEnum.WORKS_CONFIG, 'landing-page'],
        [ImportSourceTypeEnum.DATA_REPO, 'website'],
        [ImportSourceTypeEnum.DATA_REPO, 'knowledge-base'],
        [ImportSourceTypeEnum.DATA_REPO, 'store'],
        [ImportSourceTypeEnum.DATA_REPO, 'directory'],
        [ImportSourceTypeEnum.DATA_REPO, 'awesome-repo'],
    ])(
        'a %s import of a file with kind %s creates a Work of that kind',
        async (sourceType, kind) => {
            const { service, workRepository, dispatchImportTask } = createService({
                worksConfig: { initialPrompt: 'Write about Acme', kind },
            });

            await expect(
                service.initiateImport(importDto(sourceType), user),
            ).resolves.toMatchObject({
                status: 'success',
            });

            expect(createdWork(workRepository).kind).toBe(kind);
            // The import run gets the Work as created, kind included.
            expect(dispatchImportTask.mock.calls[0][0]).toMatchObject({ kind });
        },
    );

    it('reads the kind the way the parser gives it: casing and the landing alias', async () => {
        const { service, workRepository } = createService({
            worksConfig: parseWorksConfig('kind: Landing\ninitial_prompt: Launch Acme\n'),
        });

        await service.initiateImport(importDto(ImportSourceTypeEnum.WORKS_CONFIG), user);

        expect(createdWork(workRepository).kind).toBe('landing-page');
    });

    it('pins a retired saved default to the template the imported kind gets', async () => {
        const { service, workRepository, templateCatalog } = createService({
            worksConfig: { initialPrompt: 'Write about Acme', kind: 'blog' },
            templateId: 'web',
        });

        await service.initiateImport(importDto(ImportSourceTypeEnum.WORKS_CONFIG), user);

        expect(templateCatalog.getWebsiteTemplateIdForNewWork).toHaveBeenCalledWith(
            'user-1',
            'blog',
        );
        expect(createdWork(workRepository)).toMatchObject({
            kind: 'blog',
            websiteTemplateId: 'web',
        });
    });

    it.each([['repo'], ['app'], ['company'], ['campaign'], ['project'], ['default']])(
        'keeps the column default for kind %s, a kind an import may not create',
        async (kind) => {
            const { service, workRepository, templateCatalog } = createService({
                worksConfig: parseWorksConfig(`kind: ${kind}\ninitial_prompt: Build it\n`),
            });

            await expect(
                service.initiateImport(importDto(ImportSourceTypeEnum.DATA_REPO), user),
            ).resolves.toMatchObject({ status: 'success' });

            expect(createdWork(workRepository)).not.toHaveProperty('kind');
            expect(templateCatalog.getWebsiteTemplateIdForNewWork).toHaveBeenCalledWith(
                'user-1',
                undefined,
            );
        },
    );

    it('keeps the column default for a kind this build does not know, and still imports', async () => {
        const { service, workRepository } = createService({
            worksConfig: parseWorksConfig('kind: storefront\ninitial_prompt: Build it\n'),
        });

        await expect(
            service.initiateImport(importDto(ImportSourceTypeEnum.WORKS_CONFIG), user),
        ).resolves.toMatchObject({ status: 'success' });

        expect(createdWork(workRepository)).not.toHaveProperty('kind');
    });

    it.each([
        ['no .works/works.yml', null],
        ['a file without a kind', { initialPrompt: 'Build it' }],
    ])('keeps the column default when the source has %s', async (_label, worksConfig) => {
        const { service, workRepository } = createService({ worksConfig });

        await service.initiateImport(importDto(ImportSourceTypeEnum.DATA_REPO), user);

        expect(createdWork(workRepository)).not.toHaveProperty('kind');
    });

    it('keeps the column default when restoring the .works/works.yml settings is off', async () => {
        const { service, workRepository, worksConfigService } = createService({
            worksConfig: { initialPrompt: 'Write about Acme', kind: 'blog' },
        });

        await service.initiateImport(
            importDto(ImportSourceTypeEnum.DATA_REPO, { restoreWorksConfig: false }),
            user,
        );

        expect(worksConfigService.loadFromRepository).not.toHaveBeenCalled();
        expect(createdWork(workRepository)).not.toHaveProperty('kind');
    });

    it('keeps the column default for an awesome README import, which always builds a directory', async () => {
        const { service, workRepository, worksConfigService } = createService({
            worksConfig: { kind: 'blog' },
        });

        await service.initiateImport(
            importDto(ImportSourceTypeEnum.AWESOME_README, {
                sourceUrl: 'https://github.com/ever-works/awesome-acme',
            }),
            user,
        );

        expect(worksConfigService.loadFromRepository).toHaveBeenCalled();
        expect(createdWork(workRepository)).not.toHaveProperty('kind');
    });
});

// A data_repo sync merges the source's config into the Work's data
// repository. Like the import, it leaves out the source's `kind` and `spec`:
// the writer keeps the Work's kind and carries the source's `spec` only for
// that kind, into a file without one.
describe('WorkImportService sync from a data repository — the source kind and spec', () => {
    type ServiceArgs = ConstructorParameters<typeof WorkImportService>;

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it("merges the source's config without its kind and spec, and hands the writer the source summary", async () => {
        const sourceConfig = {
            kind: 'repo',
            spec: { kind: 'repo', tasks: { checks: ['pnpm test'] } },
            company_name: 'Acme',
            metadata: { initial_prompt: 'Write about Acme' },
        };
        const sourceData = {
            getItems: jest.fn().mockResolvedValue([{ name: 'First post', slug: 'first-post' }]),
            getCategories: jest.fn().mockResolvedValue([]),
            getTags: jest.fn().mockResolvedValue([]),
            getConfig: jest.fn().mockResolvedValue(sourceConfig),
            getSiteContent: jest.fn().mockResolvedValue(null),
        };
        jest.spyOn(DataRepository, 'create').mockResolvedValue(
            sourceData as unknown as DataRepository,
        );
        const resolvedSource = {
            kind: 'blog',
            spec: { kind: 'blog', generation: { posts_per_run: 3 } },
        };
        const dataGenerator = {
            updateWithImportedData: jest.fn().mockResolvedValue({
                success: true,
                prUpdate: null,
                stats: { newItemsCount: 0, updatedItemsCount: 0, totalItemsCount: 1 },
            }),
        };
        const restore = createWorksConfigRestoreServiceMock();
        const args: ServiceArgs = [
            { update: jest.fn().mockResolvedValue(undefined) } as unknown as ServiceArgs[0],
            {} as unknown as ServiceArgs[1],
            dataGenerator as unknown as ServiceArgs[2],
            {} as unknown as ServiceArgs[3],
            {} as unknown as ServiceArgs[4],
            {
                hasValidCredentials: jest.fn().mockResolvedValue(true),
                getAccessToken: jest.fn().mockResolvedValue('token'),
                getWebUrl: jest
                    .fn()
                    .mockResolvedValue('https://github.com/ever-works/acme-blog-data'),
                cloneOrPull: jest.fn().mockResolvedValue('/tmp/acme-blog-data'),
            } as unknown as ServiceArgs[5],
            {} as unknown as ServiceArgs[6],
            {} as unknown as ServiceArgs[7],
            {
                loadFromRepository: jest.fn().mockResolvedValue(resolvedSource),
            } as unknown as ServiceArgs[8],
            restore as unknown as ServiceArgs[9],
            {} as unknown as ServiceArgs[10],
            {} as unknown as ServiceArgs[11],
            { emit: jest.fn() } as unknown as ServiceArgs[12],
        ];
        const service = new WorkImportService(...args);
        const work = {
            id: 'work-1',
            kind: 'blog',
            gitProvider: 'github',
            resolveCommitter: jest.fn(),
        };

        const syncFromDataRepo = (
            service as unknown as {
                syncFromDataRepo: (
                    work: unknown,
                    user: unknown,
                    source: { owner: string; repo: string },
                ) => Promise<{ success: boolean }>;
            }
        ).syncFromDataRepo.bind(service);
        const result = await syncFromDataRepo(
            work,
            { id: 'user-1', username: 'ever-works' },
            { owner: 'ever-works', repo: 'acme-blog-data' },
        );

        expect(result.success).toBe(true);
        const [, , importedData] = dataGenerator.updateWithImportedData.mock.calls[0];
        expect(importedData.config).toEqual({
            company_name: 'Acme',
            metadata: { initial_prompt: 'Write about Acme' },
        });
        expect(importedData.worksConfig).toBe(resolvedSource);
        // The source's own config object is left as it was.
        expect(sourceConfig).toHaveProperty('kind', 'repo');
    });

    it.each([true, false])(
        'hands a landing page sync its source site copy; a copy-only change (written: %s) waits in the pull request',
        async (siteContentWritten) => {
            const kind = 'landing-page';
            const siteCopy = buildSiteContent(kind, blogSiteCopy({ name: 'Kiln' }), 'Kiln');
            const sourceData = {
                // A landing page's data repository has no `data/` folder.
                getItems: jest
                    .fn()
                    .mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' })),
                getSiteContent: jest.fn().mockResolvedValue(siteCopy),
                getCategories: jest.fn().mockResolvedValue([]),
                getTags: jest.fn().mockResolvedValue([]),
                getConfig: jest.fn().mockResolvedValue({}),
            };
            jest.spyOn(DataRepository, 'create').mockResolvedValue(
                sourceData as unknown as DataRepository,
            );
            const dataGenerator = {
                updateWithImportedData: jest.fn().mockResolvedValue({
                    success: true,
                    prUpdate: null,
                    stats: { newItemsCount: 0, updatedItemsCount: 0, totalItemsCount: 0 },
                    ...(siteContentWritten ? { siteContentWritten: true } : {}),
                }),
            };
            const markdownGenerator = { initialize: jest.fn().mockResolvedValue(undefined) };
            const websiteGenerator = { initialize: jest.fn().mockResolvedValue(undefined) };
            const args: ServiceArgs = [
                { update: jest.fn().mockResolvedValue(undefined) } as unknown as ServiceArgs[0],
                {} as unknown as ServiceArgs[1],
                dataGenerator as unknown as ServiceArgs[2],
                markdownGenerator as unknown as ServiceArgs[3],
                websiteGenerator as unknown as ServiceArgs[4],
                {
                    hasValidCredentials: jest.fn().mockResolvedValue(true),
                    getAccessToken: jest.fn().mockResolvedValue('token'),
                    getWebUrl: jest
                        .fn()
                        .mockResolvedValue('https://github.com/ever-works/kiln-data'),
                    cloneOrPull: jest.fn().mockResolvedValue('/tmp/kiln-data'),
                } as unknown as ServiceArgs[5],
                {} as unknown as ServiceArgs[6],
                {} as unknown as ServiceArgs[7],
                {
                    loadFromRepository: jest.fn().mockResolvedValue(null),
                } as unknown as ServiceArgs[8],
                createWorksConfigRestoreServiceMock() as unknown as ServiceArgs[9],
                {} as unknown as ServiceArgs[10],
                {} as unknown as ServiceArgs[11],
                { emit: jest.fn() } as unknown as ServiceArgs[12],
            ];
            const service = new WorkImportService(...args);
            const syncFromDataRepo = (
                service as unknown as {
                    syncFromDataRepo: (
                        work: unknown,
                        user: unknown,
                        source: { owner: string; repo: string },
                    ) => Promise<{ success: boolean }>;
                }
            ).syncFromDataRepo.bind(service);

            const result = await syncFromDataRepo(
                { id: 'work-1', kind, gitProvider: 'github', resolveCommitter: jest.fn() },
                { id: 'user-1', username: 'ever-works' },
                { owner: 'ever-works', repo: 'kiln-data' },
            );

            expect(result.success).toBe(true);
            const [, , importedData] = dataGenerator.updateWithImportedData.mock.calls[0];
            expect(importedData).toMatchObject({ items: [], siteContent: siteCopy });
            // The sync commits on a pull request branch; the website renders the
            // default branch, which does not have the new copy until it is merged.
            expect(markdownGenerator.initialize).not.toHaveBeenCalled();
            expect(websiteGenerator.initialize).not.toHaveBeenCalled();
        },
    );
});
