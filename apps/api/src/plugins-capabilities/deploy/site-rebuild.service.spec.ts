jest.mock('@ever-works/agent/cache', () => ({
    CACHE_MANAGER: 'CACHE_MANAGER',
    DistributedTaskLockService: class {},
}));
jest.mock('@ever-works/agent/database', () => ({
    WorkRepository: class {},
    WorkDeploymentRepository: class {},
}));
jest.mock('@ever-works/agent/entities', () => ({
    DeploymentEnvironment: { PRODUCTION: 'production', PREVIEW: 'preview' },
    DeploymentTriggerSource: {
        MANUAL: 'manual',
        SCHEDULED: 'scheduled',
        DATA_CHANGE: 'data-change',
    },
    GenerateStatusType: { GENERATED: 'generated', GENERATING: 'generating', ERROR: 'error' },
}));
jest.mock('@ever-works/agent/events', () => ({
    WorkGenerationCompletedEvent: class {
        static EVENT_NAME = 'work.generation.completed';
    },
}));
jest.mock('@ever-works/agent/facades', () => ({ GitFacadeService: class {} }));
jest.mock('@ever-works/agent/generators', () => {
    const profiles: Record<string, string> = {
        blog: 'blog',
        website: 'website',
        'knowledge-base': 'knowledge-base',
        'landing-page': 'landing-page',
        landing: 'landing-page',
        store: 'store',
    };
    return {
        WebsiteTemplateResolverService: class {},
        resolveGenerationProfile: (kind?: string) => profiles[kind ?? ''] ?? 'directory',
        isSiteContentProfile: (p: string) =>
            ['blog', 'website', 'knowledge-base', 'landing-page'].includes(p),
        isWebTemplate: (t?: { id?: string; repo?: string }) =>
            t?.id === 'web' || t?.repo === 'web-template',
    };
});
jest.mock('./deploy.service', () => ({ DeployService: class {} }));
jest.mock('./tasks/deployment-verifier.service', () => ({ DeploymentVerifierService: class {} }));
jest.mock('./site-image-wait.service', () => ({ SiteImageWaitService: class {} }));

import { Logger } from '@nestjs/common';
import { SiteRebuildService, SITE_REBUILD_ENV } from './site-rebuild.service';
import { siteRebuildLastRequestedKey, siteRebuildLastWebsiteShaKey } from './site-rebuild.keys';
import { TEMPLATE_SYNC_REDEPLOY_ENV } from '../../works/tasks/website-template-synced.event';

const WEB = { id: 'web', owner: 'ever-works', repo: 'web-template', branch: 'main' };
const DATA_SHA = 'a'.repeat(40);
/** The handled-commit entry of `work-1` (keyed by a hash of the Work id). */
const LAST_KEY = siteRebuildLastRequestedKey('work-1');
/** The same entry as written before the key was hashed. */
const LEGACY_LAST_KEY = 'site-rebuild:data-sha:work-1';

describe('SiteRebuildService', () => {
    const build = (overrides: { kind?: string; status?: string } = {}) => {
        const work = {
            id: 'work-1',
            kind: overrides.kind ?? 'blog',
            userId: 'owner-1',
            user: { id: 'owner-1' },
            gitProvider: 'github',
            generateStatus: { status: overrides.status ?? 'generated' },
            getRepoOwner: (role?: string) => (role === 'data' ? 'ever-works' : 'ever-works'),
            getDataRepo: () => 'rooted-data',
            getWebsiteRepo: () => 'rooted-website',
        };
        const workRepository = { findById: jest.fn().mockResolvedValue(work) };
        const deploymentRepository = {
            findLatestReadyForWorks: jest.fn().mockResolvedValue(
                new Map([
                    [
                        'work-1',
                        {
                            id: 'ready-1',
                            state: 'READY',
                            provider: 'vercel',
                            deployTarget: 'vercel',
                        },
                    ],
                ]),
            ),
        };
        const websiteTemplateResolver = { resolveForWork: jest.fn().mockResolvedValue(WEB) };
        const gitFacade = {
            getRepository: jest.fn().mockResolvedValue({ defaultBranch: 'main' }),
            getLatestCommit: jest.fn(
                async (
                    _owner: string,
                    repo: string,
                ): Promise<{ sha: string; date: string } | null> =>
                    repo === 'rooted-data' ? { sha: DATA_SHA, date: '2026-11-29T15:00:00Z' } : null,
            ),
        };
        const deployService = {
            describeDeploy: jest
                .fn()
                .mockResolvedValue({ pluginId: 'vercel', prebuiltImage: false, target: 'vercel' }),
            deploy: jest.fn().mockResolvedValue({ dispatched: true, deploymentId: 'deployment-2' }),
        };
        const deploymentVerifier = { startVerification: jest.fn().mockResolvedValue(undefined) };
        const taskLockService = {
            runExclusive: jest.fn(
                async (
                    _key: string,
                    fn: () => Promise<unknown>,
                ): Promise<{ acquired: boolean; result?: unknown }> => ({
                    acquired: true,
                    result: await fn(),
                }),
            ),
        };
        const store = new Map<string, string>();
        const cache = {
            get: jest.fn(async (key: string) => store.get(key)),
            set: jest.fn(async (key: string, value: string) => void store.set(key, value)),
            del: jest.fn(async (key: string) => void store.delete(key)),
        };
        const imageWait = {
            add: jest.fn().mockResolvedValue(undefined),
            addTemplateWait: jest.fn().mockResolvedValue(undefined),
        };
        const service = new SiteRebuildService(
            workRepository as any,
            deploymentRepository as any,
            websiteTemplateResolver as any,
            gitFacade as any,
            deployService as any,
            deploymentVerifier as any,
            taskLockService as any,
            cache as any,
            imageWait as any,
        );
        return {
            service,
            imageWait,
            work,
            workRepository,
            deploymentRepository,
            websiteTemplateResolver,
            gitFacade,
            deployService,
            deploymentVerifier,
            taskLockService,
            cache,
            store,
        };
    };

    afterEach(() => {
        delete process.env[SITE_REBUILD_ENV];
        jest.restoreAllMocks();
    });

    it.each(['blog', 'website', 'knowledge-base', 'landing-page'])(
        'redeploys a live %s site on the web template after its data repository moved',
        async (kind) => {
            const { service, deployService, deploymentVerifier, work } = build({ kind });

            await expect(service.requestRebuild('work-1', 'data-change')).resolves.toEqual({
                status: 'requested',
                dataSha: DATA_SHA,
                deploymentId: 'deployment-2',
                dispatched: true,
            });
            expect(deployService.deploy).toHaveBeenCalledWith('work-1', 'owner-1', {
                triggerSource: 'data-change',
            });
            // Followed to READY / ERROR like a Deploy-button deploy.
            expect(deploymentVerifier.startVerification).toHaveBeenCalledWith(
                work,
                'owner-1',
                undefined,
                'deployment-2',
            );
        },
    );

    it('redeploys after a finished generation too', async () => {
        const { service, deployService } = build();

        await expect(
            service.onGenerationCompleted({ work: { id: 'work-1' } } as any),
        ).resolves.toBe(undefined);
        expect(deployService.deploy).toHaveBeenCalledTimes(1);
    });

    it('answers the data-sync event with the same request', async () => {
        const { service, deployService } = build();

        await service.onDataRepositoryChanged({ workId: 'work-1', headSha: DATA_SHA } as any);

        expect(deployService.deploy).toHaveBeenCalledTimes(1);
    });

    it('asks once per data commit: the generation and the data sync that follows it do not both deploy', async () => {
        const { service, deployService } = build();

        await service.requestRebuild('work-1', 'generation');
        const second = await service.requestRebuild('work-1', 'data-change');

        expect(second).toEqual({ status: 'skipped', reason: 'already-requested' });
        expect(deployService.deploy).toHaveBeenCalledTimes(1);
    });

    it('asks again for the next data commit', async () => {
        const { service, deployService, gitFacade } = build();
        await service.requestRebuild('work-1', 'data-change');
        gitFacade.getLatestCommit.mockResolvedValue({
            sha: 'c'.repeat(40),
            date: '2026-11-29T16:00:00Z',
        });

        await service.requestRebuild('work-1', 'data-change');

        expect(deployService.deploy).toHaveBeenCalledTimes(2);
    });

    it('reads only the data repository: the website repository has no say', async () => {
        const { service, gitFacade } = build();

        await service.requestRebuild('work-1', 'generation');

        expect(gitFacade.getLatestCommit).toHaveBeenCalledTimes(1);
        expect(gitFacade.getLatestCommit).toHaveBeenCalledWith(
            'ever-works',
            'rooted-data',
            'main',
            { userId: 'owner-1', providerId: 'github', workId: 'work-1' },
        );
    });

    it('stops a repeat of a handled data commit before any other read (the sync repeats a landing page)', async () => {
        const { service, deployService, workRepository, store } = build({ kind: 'landing-page' });
        await service.onDataRepositoryChanged({ workId: 'work-1', headSha: DATA_SHA } as any);
        expect(store.get(LAST_KEY)).toBe(DATA_SHA);
        workRepository.findById.mockClear();

        for (let i = 0; i < 3; i++) {
            await service.onDataRepositoryChanged({ workId: 'work-1', headSha: DATA_SHA } as any);
        }

        expect(workRepository.findById).not.toHaveBeenCalled();
        expect(deployService.deploy).toHaveBeenCalledTimes(1);
    });

    it("keeps the handled commit through the Work cache invalidation, which deletes every key containing the Work's id", async () => {
        const { service, deployService, store } = build({ kind: 'landing-page' });
        await service.onDataRepositoryChanged({ workId: 'work-1', headSha: DATA_SHA } as any);
        expect(deployService.deploy).toHaveBeenCalledTimes(1);

        // `deleteUnscopedEntriesLike(workId)` after a generation: DELETE ... WHERE key LIKE '%<workId>%'.
        for (const key of [...store.keys()]) if (key.includes('work-1')) store.delete(key);

        expect(LAST_KEY.includes('work-1')).toBe(false);
        expect(store.get(LAST_KEY)).toBe(DATA_SHA);
        await expect(service.requestRebuild('work-1', 'data-change', DATA_SHA)).resolves.toEqual({
            status: 'skipped',
            reason: 'already-requested',
        });
        expect(deployService.deploy).toHaveBeenCalledTimes(1);
    });

    it('honours a handled commit stored under the raw Work id (before the key was hashed) and moves it', async () => {
        const { service, deployService, workRepository, store } = build({ kind: 'landing-page' });
        store.set(LEGACY_LAST_KEY, DATA_SHA);

        await expect(service.requestRebuild('work-1', 'data-change', DATA_SHA)).resolves.toEqual({
            status: 'skipped',
            reason: 'already-requested',
        });

        expect(workRepository.findById).not.toHaveBeenCalled();
        expect(deployService.deploy).not.toHaveBeenCalled();
        expect(store.get(LAST_KEY)).toBe(DATA_SHA);
        expect(store.has(LEGACY_LAST_KEY)).toBe(false);
    });

    it('rebuilds a newer data commit than the one stored under the raw Work id', async () => {
        const { service, deployService, store } = build();
        store.set(LEGACY_LAST_KEY, 'b'.repeat(40));

        await expect(service.requestRebuild('work-1', 'data-change')).resolves.toMatchObject({
            status: 'requested',
            dataSha: DATA_SHA,
        });
        expect(deployService.deploy).toHaveBeenCalledTimes(1);
        expect(store.get(LAST_KEY)).toBe(DATA_SHA);
    });

    it('keeps the handled commit a year, so an unchanged data repository is not redeployed monthly', async () => {
        const { service, cache } = build();

        await service.requestRebuild('work-1', 'data-change');

        expect(cache.set).toHaveBeenCalledWith(LAST_KEY, DATA_SHA, 365 * 24 * 60 * 60 * 1000);
    });

    it.each([
        ['a directory', { kind: 'directory' }, 'not-a-content-kind'],
        ['a store', { kind: 'store' }, 'not-a-content-kind'],
        ['an App Work', { kind: 'app' }, 'not-a-content-kind'],
    ])('does nothing for %s', async (_name, overrides, reason) => {
        const { service, deployService, gitFacade } = build(overrides);

        await expect(service.requestRebuild('work-1', 'data-change')).resolves.toEqual({
            status: 'skipped',
            reason,
        });
        expect(deployService.deploy).not.toHaveBeenCalled();
        expect(gitFacade.getLatestCommit).not.toHaveBeenCalled();
    });

    it('does nothing for a content kind on another template (classic reads its data at run time)', async () => {
        const { service, deployService, websiteTemplateResolver } = build();
        websiteTemplateResolver.resolveForWork.mockResolvedValue({
            id: 'classic',
            repo: 'directory-web-template',
            branch: 'main',
        });

        await expect(service.requestRebuild('work-1', 'data-change')).resolves.toEqual({
            status: 'skipped',
            reason: 'not-web-template',
        });
        expect(deployService.deploy).not.toHaveBeenCalled();
    });

    it.each(['error', 'cancelled', 'generating'])(
        'does nothing after a generation that ended %s',
        async (status) => {
            const { service, deployService } = build({ status });

            await expect(service.requestRebuild('work-1', 'generation')).resolves.toEqual({
                status: 'skipped',
                reason: 'generation-not-finished',
            });
            expect(deployService.deploy).not.toHaveBeenCalled();
        },
    );

    it("never deploys a site that was never live (the first deploy is the member's)", async () => {
        const { service, deployService, deploymentRepository } = build();
        deploymentRepository.findLatestReadyForWorks.mockResolvedValue(new Map());

        await expect(service.requestRebuild('work-1', 'data-change')).resolves.toEqual({
            status: 'skipped',
            reason: 'never-deployed',
        });
        expect(deploymentRepository.findLatestReadyForWorks).toHaveBeenCalledWith(
            ['work-1'],
            'production',
        );
        expect(deployService.deploy).not.toHaveBeenCalled();
    });

    describe('a managed (prebuilt image) site, which a redeploy alone cannot rebuild', () => {
        const managed = () => {
            const built = build();
            built.deployService.describeDeploy.mockResolvedValue({
                pluginId: 'k8s',
                prebuiltImage: true,
                target: 'k8s:ever-works',
            });
            built.deploymentRepository.findLatestReadyForWorks.mockResolvedValue(
                new Map([
                    [
                        'work-1',
                        {
                            id: 'ready-1',
                            state: 'READY',
                            provider: 'k8s',
                            deployTarget: 'k8s:ever-works',
                        },
                    ],
                ]),
            );
            return built;
        };

        it('waits for its image to be rebuilt with the data instead of redeploying now', async () => {
            const { service, deployService, imageWait, store } = managed();

            await expect(service.requestRebuild('work-1', 'data-change')).resolves.toEqual({
                status: 'awaiting-image',
                dataSha: DATA_SHA,
            });
            expect(imageWait.add).toHaveBeenCalledWith({
                workId: 'work-1',
                ownerId: 'owner-1',
                dataSha: DATA_SHA,
                branch: 'main',
                target: 'k8s:ever-works',
            });
            expect(deployService.deploy).not.toHaveBeenCalled();
            expect(store.get(LAST_KEY)).toBe(DATA_SHA);
        });

        it('waits once per data commit: the repeats stop at the first cache read', async () => {
            const { service, imageWait, workRepository, deployService } = managed();

            for (let i = 0; i < 3; i++) {
                await service.onDataRepositoryChanged({
                    workId: 'work-1',
                    headSha: DATA_SHA,
                } as any);
            }

            expect(imageWait.add).toHaveBeenCalledTimes(1);
            expect(workRepository.findById).toHaveBeenCalledTimes(1);
            expect(deployService.describeDeploy).toHaveBeenCalledTimes(1);
        });

        it('waits again for the next data commit (replacing the older wait)', async () => {
            const { service, imageWait, gitFacade } = managed();

            await service.requestRebuild('work-1', 'data-change');
            gitFacade.getLatestCommit.mockResolvedValue({
                sha: 'b'.repeat(40),
                date: '2026-12-01T00:00:00Z',
            });
            await service.requestRebuild('work-1', 'data-change');

            expect(imageWait.add.mock.calls.map(([w]) => w.dataSha)).toEqual([
                DATA_SHA,
                'b'.repeat(40),
            ]);
        });

        it('leaves the data commit unclaimed when the wait could not be stored (a repeat tries again)', async () => {
            const { service, imageWait, store } = managed();
            imageWait.add.mockRejectedValueOnce(
                new Error('the managed site image waits stayed locked'),
            );
            jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});

            await expect(
                service.requestRebuild('work-1', 'data-change', DATA_SHA),
            ).resolves.toEqual({
                status: 'skipped',
                reason: 'failed',
            });
            expect(store.has(LAST_KEY)).toBe(false);
            await expect(
                service.requestRebuild('work-1', 'data-change', DATA_SHA),
            ).resolves.toMatchObject({
                status: 'awaiting-image',
            });
        });

        it('does not wait for a site that was moved off the managed tier it is live on', async () => {
            const { service, deployService, imageWait } = managed();
            deployService.describeDeploy.mockResolvedValue({
                pluginId: 'k8s',
                prebuiltImage: true,
                target: 'k8s:k8s-works-shared',
            });

            await expect(service.requestRebuild('work-1', 'data-change')).resolves.toEqual({
                status: 'skipped',
                reason: 'target-changed',
            });
            expect(imageWait.add).not.toHaveBeenCalled();
        });

        it('never waits for a managed site that was never live', async () => {
            const { service, deploymentRepository, imageWait } = managed();
            deploymentRepository.findLatestReadyForWorks.mockResolvedValue(new Map());

            await expect(service.requestRebuild('work-1', 'data-change')).resolves.toEqual({
                status: 'skipped',
                reason: 'never-deployed',
            });
            expect(imageWait.add).not.toHaveBeenCalled();
        });
    });

    it('does not deploy with a provider the site was never live on (the member just switched)', async () => {
        const { service, deployService } = build();
        deployService.describeDeploy.mockResolvedValue({
            pluginId: 'cloudflare',
            prebuiltImage: false,
            target: 'cloudflare:own',
        });

        await expect(service.requestRebuild('work-1', 'data-change')).resolves.toEqual({
            status: 'skipped',
            reason: 'provider-changed',
        });
        expect(deployService.deploy).not.toHaveBeenCalled();
    });

    describe('the deploy target (the provider alone is `k8s` for every cluster)', () => {
        const liveOn = (provider: string, deployTarget: string | null | undefined) =>
            new Map([['work-1', { id: 'ready-1', state: 'READY', provider, deployTarget }]]);
        /** Two of the member's own clusters, as `deployTargetOf` fingerprints them (keyed). */
        const CLUSTER_A = 'k8s:custom-kubeconfig:0123456789abcdef';
        const CLUSTER_B = 'k8s:custom-kubeconfig:fedcba9876543210';
        /** The same two, as rows written before fingerprints were keyed name them. */
        const LEGACY_A = 'k8s:custom-kubeconfig:0123456789ab';
        const LEGACY_B = 'k8s:custom-kubeconfig:ba9876543210';

        describe("the member's own clusters (a kubeconfig fingerprint in the target)", () => {
            const rebuildFrom = async (live: string, next: string) => {
                const built = build();
                built.deploymentRepository.findLatestReadyForWorks.mockResolvedValue(
                    liveOn('k8s', live),
                );
                built.deployService.describeDeploy.mockResolvedValue({
                    pluginId: 'k8s',
                    prebuiltImage: false,
                    target: next,
                });
                const outcome = await built.service.requestRebuild(
                    'work-1',
                    'data-change',
                    DATA_SHA,
                );
                return { ...built, outcome };
            };

            it('treats a switch from one of their clusters to another as a target change', async () => {
                const { outcome, deployService } = await rebuildFrom(CLUSTER_A, CLUSTER_B);

                expect(outcome).toEqual({ status: 'skipped', reason: 'target-changed' });
                expect(deployService.deploy).not.toHaveBeenCalled();
            });

            it.each([
                ['a live row from before fingerprints', 'k8s:custom-kubeconfig', CLUSTER_A],
                ['a next kubeconfig that gives no fingerprint', CLUSTER_A, 'k8s:custom-kubeconfig'],
                ['both sides without one', 'k8s:custom-kubeconfig', 'k8s:custom-kubeconfig'],
            ])('waits for the next deploy with %s (unknown cluster)', async (_name, live, next) => {
                const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});

                const { outcome, deployService, store } = await rebuildFrom(live, next);

                expect(outcome).toEqual({ status: 'skipped', reason: 'target-unknown' });
                expect(deployService.deploy).not.toHaveBeenCalled();
                expect(log).toHaveBeenCalledWith(
                    expect.stringContaining('without a cluster fingerprint'),
                );
                // Not settled: once a deploy records a fingerprint, this commit is still built.
                expect(store.get(LAST_KEY)).toBeUndefined();
            });

            it('still calls a move from a pre-fingerprint row to a managed cluster a target change', async () => {
                const { outcome } = await rebuildFrom(
                    'k8s:custom-kubeconfig',
                    'k8s:k8s-works-shared',
                );

                expect(outcome).toEqual({ status: 'skipped', reason: 'target-changed' });
            });
        });

        it("does not deploy to the member's own cluster when the site was live on the managed tier", async () => {
            const { service, deployService, deploymentRepository, cache } = build();
            deploymentRepository.findLatestReadyForWorks.mockResolvedValue(
                liveOn('k8s', 'k8s:ever-works'),
            );
            deployService.describeDeploy.mockResolvedValue({
                pluginId: 'k8s',
                prebuiltImage: false,
                target: 'k8s:custom-kubeconfig',
            });

            await expect(
                service.requestRebuild('work-1', 'data-change', DATA_SHA),
            ).resolves.toEqual({ status: 'skipped', reason: 'target-changed' });
            expect(deployService.deploy).not.toHaveBeenCalled();
            // Not settled: the member's first deploy there may be building older data.
            expect(cache.set).not.toHaveBeenCalled();
        });

        it.each([
            [
                "the shared cluster to the member's own",
                'k8s:k8s-works-shared',
                'k8s:custom-kubeconfig',
            ],
            [
                "the platform Cloudflare account to the member's own",
                'cloudflare:platform',
                'cloudflare:own',
            ],
        ])('treats a move from %s as a target change', async (_name, live, next) => {
            const { service, deployService, deploymentRepository } = build();
            const pluginId = live.split(':')[0];
            deploymentRepository.findLatestReadyForWorks.mockResolvedValue(liveOn(pluginId, live));
            deployService.describeDeploy.mockResolvedValue({
                pluginId,
                prebuiltImage: false,
                target: next,
            });

            await expect(service.requestRebuild('work-1', 'data-change')).resolves.toEqual({
                status: 'skipped',
                reason: 'target-changed',
            });
            expect(deployService.deploy).not.toHaveBeenCalled();
        });

        it.each([
            ['its own cluster: rebuilt', LEGACY_A, { status: 'requested' }],
            ['another of their clusters: a target change', LEGACY_B, { reason: 'target-changed' }],
        ])(
            'matches a live row written before fingerprints were keyed to %s',
            async (_name, live, expected) => {
                const { service, deployService, deploymentRepository } = build();
                deploymentRepository.findLatestReadyForWorks.mockResolvedValue(liveOn('k8s', live));
                deployService.describeDeploy.mockResolvedValue({
                    pluginId: 'k8s',
                    prebuiltImage: false,
                    target: CLUSTER_A,
                    legacyTarget: LEGACY_A,
                });

                await expect(
                    service.requestRebuild('work-1', 'data-change'),
                ).resolves.toMatchObject(expected);
                expect(deployService.deploy).toHaveBeenCalledTimes('status' in expected ? 1 : 0);
            },
        );

        it('rebuilds a site live on an unkeyed fingerprint that the next deploy matches, even with no key for a keyed one', async () => {
            const { service, deployService, deploymentRepository } = build();
            deploymentRepository.findLatestReadyForWorks.mockResolvedValue(liveOn('k8s', LEGACY_A));
            deployService.describeDeploy.mockResolvedValue({
                pluginId: 'k8s',
                prebuiltImage: false,
                target: 'k8s:custom-kubeconfig',
                legacyTarget: LEGACY_A,
            });

            await expect(service.requestRebuild('work-1', 'data-change')).resolves.toMatchObject({
                status: 'requested',
            });
            expect(deployService.deploy).toHaveBeenCalledTimes(1);
        });

        it("rebuilds a site whose next deploy goes where it is live (the member's own cluster)", async () => {
            const { service, deployService, deploymentRepository } = build();
            deploymentRepository.findLatestReadyForWorks.mockResolvedValue(
                liveOn('k8s', CLUSTER_A),
            );
            deployService.describeDeploy.mockResolvedValue({
                pluginId: 'k8s',
                prebuiltImage: false,
                target: CLUSTER_A,
            });

            await expect(service.requestRebuild('work-1', 'data-change')).resolves.toMatchObject({
                status: 'requested',
            });
            expect(deployService.deploy).toHaveBeenCalledTimes(1);
        });

        it.each([
            ['k8s', CLUSTER_A, null],
            ['k8s', CLUSTER_A, undefined],
            ['cloudflare', 'cloudflare:own', null],
        ])(
            'waits for the next deploy when the live %s row predates targets (next %s, row %s)',
            async (provider, next, recorded) => {
                const { service, deployService, deploymentRepository, workRepository, store } =
                    build();
                deploymentRepository.findLatestReadyForWorks.mockResolvedValue(
                    liveOn(provider, recorded),
                );
                deployService.describeDeploy.mockResolvedValue({
                    pluginId: provider,
                    prebuiltImage: false,
                    target: next,
                });
                const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});

                await expect(
                    service.requestRebuild('work-1', 'data-change', DATA_SHA),
                ).resolves.toEqual({ status: 'skipped', reason: 'target-unknown' });
                expect(deployService.deploy).not.toHaveBeenCalled();
                expect(log).toHaveBeenCalledWith(
                    expect.stringContaining('predates recorded deploy targets'),
                );
                // Not settled: once the next deploy records a target, the same
                // data commit is still built.
                expect(store.get(LAST_KEY)).toBeUndefined();
                deploymentRepository.findLatestReadyForWorks.mockResolvedValue(
                    new Map([
                        ['work-1', { id: 'ready-2', state: 'READY', provider, deployTarget: next }],
                    ]),
                );
                await service.requestRebuild('work-1', 'data-change', DATA_SHA);
                expect(workRepository.findById).toHaveBeenCalledTimes(2);
                expect(deployService.deploy).toHaveBeenCalledTimes(1);
            },
        );

        it('says so once per live deployment, not on every data-sync poll', async () => {
            const { service, deployService, deploymentRepository } = build({
                kind: 'landing-page',
            });
            deploymentRepository.findLatestReadyForWorks.mockResolvedValue(liveOn('k8s', null));
            deployService.describeDeploy.mockResolvedValue({
                pluginId: 'k8s',
                prebuiltImage: false,
                target: 'k8s:custom-kubeconfig',
            });
            const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});

            for (let i = 0; i < 3; i++) {
                await expect(
                    service.requestRebuild('work-1', 'data-change', DATA_SHA),
                ).resolves.toEqual({ status: 'skipped', reason: 'target-unknown' });
            }

            expect(
                log.mock.calls.filter(([message]) =>
                    String(message).includes('predates recorded deploy targets'),
                ),
            ).toHaveLength(1);
            expect(deployService.deploy).not.toHaveBeenCalled();
        });

        it('rebuilds a Vercel site whose live row predates targets: the provider says where it went', async () => {
            const { service, deployService, deploymentRepository } = build();
            deploymentRepository.findLatestReadyForWorks.mockResolvedValue(liveOn('vercel', null));

            await expect(service.requestRebuild('work-1', 'data-change')).resolves.toMatchObject({
                status: 'requested',
            });
            expect(deployService.deploy).toHaveBeenCalledTimes(1);
        });

        it('treats a managed site whose live row predates targets like any other: it waits for the next deploy', async () => {
            const { service, deployService, deploymentRepository, imageWait } = build({
                kind: 'landing-page',
            });
            deploymentRepository.findLatestReadyForWorks.mockResolvedValue(liveOn('k8s', null));
            deployService.describeDeploy.mockResolvedValue({
                pluginId: 'k8s',
                prebuiltImage: true,
                target: 'k8s:ever-works',
            });
            const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});

            for (let i = 0; i < 3; i++) {
                await expect(
                    service.requestRebuild('work-1', 'data-change', DATA_SHA),
                ).resolves.toEqual({ status: 'skipped', reason: 'target-unknown' });
            }
            expect(imageWait.add).not.toHaveBeenCalled();
            expect(deployService.deploy).not.toHaveBeenCalled();
            expect(
                log.mock.calls.filter(([m]) =>
                    String(m).includes('predates recorded deploy targets'),
                ),
            ).toHaveLength(1);
        });
    });

    it('does not settle a never-deployed site (its first deploy may be building from older data)', async () => {
        const { service, deploymentRepository, workRepository, cache } = build();
        deploymentRepository.findLatestReadyForWorks.mockResolvedValue(new Map());

        await service.onDataRepositoryChanged({ workId: 'work-1', headSha: DATA_SHA } as any);
        await service.onDataRepositoryChanged({ workId: 'work-1', headSha: DATA_SHA } as any);

        expect(workRepository.findById).toHaveBeenCalledTimes(2);
        expect(cache.set).not.toHaveBeenCalled();
    });

    it('does not settle a provider switch either', async () => {
        const { service, deployService, cache } = build();
        deployService.describeDeploy.mockResolvedValue({
            pluginId: 'cloudflare',
            prebuiltImage: false,
            target: 'cloudflare:own',
        });

        await expect(service.requestRebuild('work-1', 'data-change', DATA_SHA)).resolves.toEqual({
            status: 'skipped',
            reason: 'provider-changed',
        });
        expect(cache.set).not.toHaveBeenCalled();
    });

    it('records nothing for a skip when the data commit is not known (a generation)', async () => {
        const { service, deploymentRepository, cache } = build();
        deploymentRepository.findLatestReadyForWorks.mockResolvedValue(new Map());

        await expect(service.requestRebuild('work-1', 'generation')).resolves.toEqual({
            status: 'skipped',
            reason: 'never-deployed',
        });
        expect(cache.set).not.toHaveBeenCalled();
    });

    it('skips when another request for the Work holds the lock', async () => {
        const { service, deployService, taskLockService } = build();
        taskLockService.runExclusive.mockResolvedValue({ acquired: false });

        await expect(service.requestRebuild('work-1', 'data-change')).resolves.toEqual({
            status: 'skipped',
            reason: 'in-progress',
        });
        expect(deployService.deploy).not.toHaveBeenCalled();
    });

    it('skips a data repository with no commit to build', async () => {
        const { service, deployService, gitFacade } = build();
        gitFacade.getLatestCommit.mockResolvedValue(null);

        await expect(service.requestRebuild('work-1', 'data-change')).resolves.toEqual({
            status: 'skipped',
            reason: 'no-data-commit',
        });
        expect(deployService.deploy).not.toHaveBeenCalled();
    });

    it('never throws: a failed deploy is logged, and that commit is not retried on every sync', async () => {
        const { service, deployService, store } = build();
        deployService.deploy.mockRejectedValue(new Error('Git provider token not available'));
        const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});

        await expect(service.requestRebuild('work-1', 'data-change')).resolves.toEqual({
            status: 'skipped',
            reason: 'failed',
        });
        expect(error).toHaveBeenCalledWith(
            expect.stringContaining('Git provider token not available'),
        );
        expect(store.get(LAST_KEY)).toBe(DATA_SHA);
        await service.requestRebuild('work-1', 'data-change');
        expect(deployService.deploy).toHaveBeenCalledTimes(1);
    });

    it('does not start verification when the dispatch failed', async () => {
        const { service, deployService, deploymentVerifier } = build();
        deployService.deploy.mockResolvedValue({ dispatched: false, deploymentId: 'deployment-3' });

        await expect(service.requestRebuild('work-1', 'data-change')).resolves.toMatchObject({
            status: 'requested',
            dispatched: false,
        });
        expect(deploymentVerifier.startVerification).not.toHaveBeenCalled();
    });

    it('is off with SITE_REBUILD_ON_DATA_CHANGE=false', async () => {
        process.env[SITE_REBUILD_ENV] = 'false';
        const { service, deployService, workRepository } = build();

        await expect(service.requestRebuild('work-1', 'data-change')).resolves.toEqual({
            status: 'skipped',
            reason: 'disabled',
        });
        expect(workRepository.findById).not.toHaveBeenCalled();
        expect(deployService.deploy).not.toHaveBeenCalled();
    });

    it('skips a Work that no longer exists', async () => {
        const { service, workRepository } = build();
        workRepository.findById.mockResolvedValue(null);

        await expect(service.requestRebuild('work-1', 'data-change')).resolves.toEqual({
            status: 'skipped',
            reason: 'work-not-found',
        });
    });

    describe('after a website template sync (SITE_REDEPLOY_AFTER_TEMPLATE_SYNC)', () => {
        const BEFORE = 'b'.repeat(40);
        const AFTER = 'c'.repeat(40);
        const WEBSITE_KEY = siteRebuildLastWebsiteShaKey('work-1');
        const sync = (
            over: Partial<{
                branch: string;
                headBefore: string | null;
                headAfter: string;
            }> = {},
        ) => ({ workId: 'work-1', branch: 'main', headBefore: BEFORE, headAfter: AFTER, ...over });
        /** A live directory Work on the managed tier (classic template: not `web`). */
        const managed = () => {
            const built = build({ kind: 'directory' });
            built.websiteTemplateResolver.resolveForWork.mockResolvedValue({
                id: 'classic',
                owner: 'ever-works',
                repo: 'directory-web-template',
                branch: 'main',
            });
            built.deployService.describeDeploy.mockResolvedValue({
                pluginId: 'k8s',
                prebuiltImage: true,
                target: 'k8s:ever-works',
            });
            built.deploymentRepository.findLatestReadyForWorks.mockResolvedValue(
                new Map([
                    [
                        'work-1',
                        {
                            id: 'ready-1',
                            state: 'READY',
                            provider: 'k8s',
                            deployTarget: 'k8s:ever-works',
                        },
                    ],
                ]),
            );
            return built;
        };

        beforeEach(() => {
            process.env[TEMPLATE_SYNC_REDEPLOY_ENV] = 'true';
        });

        afterEach(() => {
            delete process.env[TEMPLATE_SYNC_REDEPLOY_ENV];
        });

        it('asks once for a redeploy of a live managed site whose website the sync changed, any template or kind', async () => {
            const { service, imageWait, deployService, store } = managed();

            await expect(service.requestRedeployAfterTemplateSync(sync())).resolves.toEqual({
                status: 'awaiting-image',
                websiteSha: AFTER,
            });
            expect(imageWait.addTemplateWait).toHaveBeenCalledTimes(1);
            expect(imageWait.addTemplateWait).toHaveBeenCalledWith({
                workId: 'work-1',
                ownerId: 'owner-1',
                websiteSha: AFTER,
                branch: 'main',
                target: 'k8s:ever-works',
            });
            expect(store.get(WEBSITE_KEY)).toBe(AFTER);
            // Never a deploy now: the image of that commit is not built yet.
            expect(deployService.deploy).not.toHaveBeenCalled();

            // The same sync announced again: still one request.
            await expect(service.requestRedeployAfterTemplateSync(sync())).resolves.toEqual({
                status: 'skipped',
                reason: 'already-requested',
            });
            expect(imageWait.addTemplateWait).toHaveBeenCalledTimes(1);
            // The data-commit entry is not touched.
            expect(store.has(LAST_KEY)).toBe(false);
        });

        it('answers the scheduler event with the same request', async () => {
            const { service, imageWait } = managed();

            await service.onWebsiteTemplateSynced(sync() as any);

            expect(imageWait.addTemplateWait).toHaveBeenCalledTimes(1);
        });

        it('does nothing when the sync left the production branch where it was', async () => {
            const { service, imageWait, workRepository } = managed();

            await expect(
                service.requestRedeployAfterTemplateSync(sync({ headAfter: BEFORE })),
            ).resolves.toEqual({ status: 'skipped', reason: 'website-unchanged' });
            expect(workRepository.findById).not.toHaveBeenCalled();
            expect(imageWait.addTemplateWait).not.toHaveBeenCalled();
        });

        it('takes an unread head before the sync as a change (the sync applied a newer template)', async () => {
            const { service, imageWait } = managed();

            await expect(
                service.requestRedeployAfterTemplateSync(sync({ headBefore: null })),
            ).resolves.toMatchObject({ status: 'awaiting-image', websiteSha: AFTER });
            expect(imageWait.addTemplateWait).toHaveBeenCalledTimes(1);
        });

        it('is off unless SITE_REDEPLOY_AFTER_TEMPLATE_SYNC=true', async () => {
            const { service, imageWait, workRepository } = managed();

            for (const value of [undefined, '', 'false', '1', 'yes']) {
                if (value === undefined) delete process.env[TEMPLATE_SYNC_REDEPLOY_ENV];
                else process.env[TEMPLATE_SYNC_REDEPLOY_ENV] = value;
                await expect(service.requestRedeployAfterTemplateSync(sync())).resolves.toEqual({
                    status: 'skipped',
                    reason: 'disabled',
                });
            }
            expect(workRepository.findById).not.toHaveBeenCalled();
            expect(imageWait.addTemplateWait).not.toHaveBeenCalled();

            process.env[TEMPLATE_SYNC_REDEPLOY_ENV] = ' TRUE ';
            await expect(service.requestRedeployAfterTemplateSync(sync())).resolves.toMatchObject({
                status: 'awaiting-image',
            });
        });

        it('does not depend on SITE_REBUILD_ON_DATA_CHANGE', async () => {
            process.env[SITE_REBUILD_ENV] = 'false';
            const { service, imageWait } = managed();

            await expect(service.requestRedeployAfterTemplateSync(sync())).resolves.toMatchObject({
                status: 'awaiting-image',
            });
            expect(imageWait.addTemplateWait).toHaveBeenCalledTimes(1);
        });

        it('leaves a site that is not managed alone: its provider builds the pushed website itself', async () => {
            // `build()`'s default: a live Vercel site.
            const { service, imageWait, deployService } = build();

            await expect(service.requestRedeployAfterTemplateSync(sync())).resolves.toEqual({
                status: 'skipped',
                reason: 'not-managed',
            });
            expect(imageWait.addTemplateWait).not.toHaveBeenCalled();
            expect(deployService.deploy).not.toHaveBeenCalled();
        });

        it("leaves a site on the member's own cluster alone (deployed through its workflow)", async () => {
            const OWN_CLUSTER = 'k8s:custom-kubeconfig:0123456789abcdef';
            const { service, imageWait, deployService, deploymentRepository } = managed();
            deploymentRepository.findLatestReadyForWorks.mockResolvedValue(
                new Map([
                    [
                        'work-1',
                        {
                            id: 'ready-1',
                            state: 'READY',
                            provider: 'k8s',
                            deployTarget: OWN_CLUSTER,
                        },
                    ],
                ]),
            );
            deployService.describeDeploy.mockResolvedValue({
                pluginId: 'k8s',
                prebuiltImage: false,
                target: OWN_CLUSTER,
            });

            await expect(service.requestRedeployAfterTemplateSync(sync())).resolves.toEqual({
                status: 'skipped',
                reason: 'not-managed',
            });
            expect(imageWait.addTemplateWait).not.toHaveBeenCalled();
        });

        it('applies the live-site checks: never deployed, moved to another target', async () => {
            const first = managed();
            first.deploymentRepository.findLatestReadyForWorks.mockResolvedValue(new Map());
            await expect(first.service.requestRedeployAfterTemplateSync(sync())).resolves.toEqual({
                status: 'skipped',
                reason: 'never-deployed',
            });

            const moved = managed();
            moved.deployService.describeDeploy.mockResolvedValue({
                pluginId: 'k8s',
                prebuiltImage: true,
                target: 'k8s:k8s-works-shared',
            });
            await expect(moved.service.requestRedeployAfterTemplateSync(sync())).resolves.toEqual({
                status: 'skipped',
                reason: 'target-changed',
            });
            expect(first.imageWait.addTemplateWait).not.toHaveBeenCalled();
            expect(moved.imageWait.addTemplateWait).not.toHaveBeenCalled();
        });

        it('ignores a sync of a branch the managed deploy does not run', async () => {
            const { service, imageWait } = managed();

            await expect(
                service.requestRedeployAfterTemplateSync(sync({ branch: 'develop' })),
            ).resolves.toEqual({ status: 'skipped', reason: 'not-production-branch' });
            expect(imageWait.addTemplateWait).not.toHaveBeenCalled();
        });

        it('skips a Work that no longer exists', async () => {
            const { service, workRepository, imageWait } = managed();
            workRepository.findById.mockResolvedValue(null);

            await expect(service.requestRedeployAfterTemplateSync(sync())).resolves.toEqual({
                status: 'skipped',
                reason: 'work-not-found',
            });
            expect(imageWait.addTemplateWait).not.toHaveBeenCalled();
        });

        it('never throws, and a wait that could not be stored leaves the commit unclaimed', async () => {
            const { service, imageWait, store } = managed();
            jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
            imageWait.addTemplateWait.mockRejectedValueOnce(new Error('connection reset'));

            await expect(service.requestRedeployAfterTemplateSync(sync())).resolves.toEqual({
                status: 'skipped',
                reason: 'failed',
            });
            expect(store.has(WEBSITE_KEY)).toBe(false);
            await expect(service.requestRedeployAfterTemplateSync(sync())).resolves.toMatchObject({
                status: 'awaiting-image',
            });
        });

        it('a newer sync of the same Work asks again', async () => {
            const { service, imageWait } = managed();
            const NEWER = 'd'.repeat(40);

            await service.requestRedeployAfterTemplateSync(sync());
            await expect(
                service.requestRedeployAfterTemplateSync(
                    sync({ headBefore: AFTER, headAfter: NEWER }),
                ),
            ).resolves.toEqual({ status: 'awaiting-image', websiteSha: NEWER });
            expect(imageWait.addTemplateWait).toHaveBeenCalledTimes(2);
            expect(imageWait.addTemplateWait).toHaveBeenLastCalledWith(
                expect.objectContaining({ websiteSha: NEWER }),
            );
        });
    });
});
