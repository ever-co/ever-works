jest.mock('@ever-works/agent/cache', () => ({
    CACHE_MANAGER: 'CACHE_MANAGER',
    DistributedTaskLockService: class {},
}));
jest.mock('@ever-works/agent/database', () => ({ WorkRepository: class {} }));
jest.mock('@ever-works/agent/entities', () => ({
    DeploymentTriggerSource: { MANUAL: 'manual', DATA_CHANGE: 'data-change' },
}));
jest.mock('@ever-works/agent/facades', () => ({ GitFacadeService: class {} }));
jest.mock('@ever-works/agent/plugins', () => ({ PluginRegistryService: class {} }));
jest.mock('./deploy.service', () => ({ DeployService: class {} }));
jest.mock('./tasks/deployment-verifier.service', () => ({ DeploymentVerifierService: class {} }));

import { Logger } from '@nestjs/common';
import {
    FIRST_CHECK_AFTER_MS,
    GIVE_UP_AFTER_MS,
    SITE_IMAGE_BUILD_CONTEXT,
    SiteImageWaitService,
} from './site-image-wait.service';

const DATA = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);
const OLDER = 'c'.repeat(40);
const T0 = Date.UTC(2026, 11, 1, 4, 0, 0);
const MIN = 60 * 1000;
const built = (sha: string, state = 'success') => ({
    state,
    description: `built by blog-website-main-1234567-9a111 (data ${sha.slice(0, 12)})`,
    updatedAt: '2026-12-01T04:10:00Z',
});

describe('SiteImageWaitService', () => {
    let warn: jest.SpyInstance;
    let error: jest.SpyInstance;

    beforeEach(() => {
        warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
        error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
        jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
        jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => {});
    });

    afterEach(() => {
        jest.restoreAllMocks();
        delete process.env.SITE_REBUILD_ON_DATA_CHANGE;
    });

    const build = () => {
        const work = {
            id: 'work-1',
            gitProvider: 'github',
            getRepoOwner: () => 'ever-works',
            getWebsiteRepo: () => 'blog-website',
            getDataRepo: () => 'blog-data',
        };
        const workRepository = { findById: jest.fn().mockResolvedValue(work) };
        const gitFacade = {
            getAccessToken: jest.fn().mockResolvedValue('token'),
            getRepository: jest.fn().mockResolvedValue({ defaultBranch: 'main' }),
            getLatestCommit: jest.fn().mockResolvedValue({ sha: DATA }),
        };
        const github = { getCommitStatus: jest.fn().mockResolvedValue(null) };
        const pluginRegistry = { get: jest.fn(() => ({ state: 'loaded', plugin: github })) };
        const deployService = {
            describeDeploy: jest
                .fn()
                .mockResolvedValue({
                    pluginId: 'k8s',
                    prebuiltImage: true,
                    target: 'k8s:ever-works',
                }),
            deploy: jest.fn().mockResolvedValue({ dispatched: true, deploymentId: 'deployment-9' }),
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
        };
        const service = new SiteImageWaitService(
            workRepository as any,
            gitFacade as any,
            pluginRegistry as any,
            deployService as any,
            deploymentVerifier as any,
            taskLockService as any,
            cache as any,
        );
        const waits = () => JSON.parse(store.get('site-rebuild:image-waits') ?? '{}');
        const add = (dataSha = DATA, at = T0) =>
            service.add(
                {
                    workId: 'work-1',
                    ownerId: 'owner-1',
                    dataSha,
                    branch: 'main',
                    target: 'k8s:ever-works',
                },
                at,
            );
        return {
            service,
            work,
            workRepository,
            gitFacade,
            github,
            pluginRegistry,
            deployService,
            deploymentVerifier,
            taskLockService,
            store,
            waits,
            add,
        };
    };

    it('stores one wait per Work, first checked after FIRST_CHECK_AFTER_MS; a newer data commit replaces it', async () => {
        const { add, waits } = build();

        await add(DATA);
        expect(waits()['work-1']).toMatchObject({
            dataSha: DATA,
            since: T0,
            nextCheckAt: T0 + FIRST_CHECK_AFTER_MS,
        });
        await add(NEWER, T0 + MIN);
        expect(Object.keys(waits())).toEqual(['work-1']);
        expect(waits()['work-1'].dataSha).toBe(NEWER);
    });

    it('reads nothing before a wait is due', async () => {
        const { add, service, github } = build();
        await add();

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS - 1);

        expect(github.getCommitStatus).not.toHaveBeenCalled();
    });

    it('redeploys once the build status names the data commit, then forgets the wait', async () => {
        const { add, service, github, deployService, deploymentVerifier, work, waits } = build();
        await add();
        github.getCommitStatus.mockResolvedValue(built(DATA));

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);

        expect(github.getCommitStatus).toHaveBeenCalledWith(
            {
                owner: 'ever-works',
                repo: 'blog-website',
                ref: 'main',
                context: SITE_IMAGE_BUILD_CONTEXT,
            },
            'token',
        );
        expect(deployService.describeDeploy).toHaveBeenCalledWith('work-1', 'owner-1');
        expect(deployService.deploy).toHaveBeenCalledWith('work-1', 'owner-1', {
            triggerSource: 'data-change',
        });
        expect(deploymentVerifier.startVerification).toHaveBeenCalledWith(
            work,
            'owner-1',
            undefined,
            'deployment-9',
        );
        expect(waits()).toEqual({});
    });

    it('keeps waiting while the build is pending, superseded, of older data or not there yet', async () => {
        const { add, service, github, deployService, waits, gitFacade } = build();
        await add();
        const now = T0 + FIRST_CHECK_AFTER_MS;
        for (const status of [
            built(DATA, 'pending'),
            built(DATA, 'error'),
            built(OLDER, 'pending'),
            null,
            {
                state: 'success',
                description: 'built by blog-website-main-1234567-9a111',
                updatedAt: null,
            },
        ]) {
            github.getCommitStatus.mockResolvedValueOnce(status);
            await service.sweepOnce(waits()['work-1'].nextCheckAt);
        }

        expect(deployService.deploy).not.toHaveBeenCalled();
        expect(gitFacade.getLatestCommit).not.toHaveBeenCalled();
        expect(waits()['work-1'].dataSha).toBe(DATA);
        expect(waits()['work-1'].nextCheckAt).toBeGreaterThan(now);
    });

    it('checks every 2 minutes for the first 30, then every 5', async () => {
        const { add, service, waits } = build();
        await add();

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);
        expect(waits()['work-1'].nextCheckAt).toBe(T0 + FIRST_CHECK_AFTER_MS + 2 * MIN);
        await service.sweepOnce(T0 + 31 * MIN);
        expect(waits()['work-1'].nextCheckAt).toBe(T0 + 36 * MIN);
    });

    it('takes an image of the data repository head when the builder saw a newer commit than the sync', async () => {
        const { add, service, github, gitFacade, deployService, store, waits } = build();
        await add(DATA);
        github.getCommitStatus.mockResolvedValue(built(NEWER));
        gitFacade.getLatestCommit.mockResolvedValue({ sha: NEWER });

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);

        expect(gitFacade.getLatestCommit).toHaveBeenCalledWith('ever-works', 'blog-data', 'main', {
            userId: 'owner-1',
            providerId: 'github',
            workId: 'work-1',
        });
        expect(deployService.deploy).toHaveBeenCalledTimes(1);
        // the data sync's announcement of NEWER is then "already requested"
        expect(store.get('site-rebuild:data-sha:work-1')).toBe(NEWER);
        expect(waits()).toEqual({});
    });

    it('reads the data head once per named commit, not at every check', async () => {
        const { add, service, github, gitFacade, deployService, waits } = build();
        await add(DATA);
        github.getCommitStatus.mockResolvedValue(built(OLDER)); // an older image, the head is still DATA

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);
        await service.sweepOnce(waits()['work-1'].nextCheckAt);

        expect(gitFacade.getLatestCommit).toHaveBeenCalledTimes(1);
        expect(deployService.deploy).not.toHaveBeenCalled();
        expect(waits()['work-1'].headReadFor).toBe(OLDER.slice(0, 12));
    });

    it('gives up when the build with the data failed', async () => {
        const { add, service, github, deployService, waits } = build();
        await add();
        github.getCommitStatus.mockResolvedValue(built(DATA, 'failure'));

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);

        expect(deployService.deploy).not.toHaveBeenCalled();
        expect(waits()).toEqual({});
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('failed'));
    });

    it('gives up after GIVE_UP_AFTER_MS without reading anything', async () => {
        const { add, service, github, waits } = build();
        await add();

        await service.sweepOnce(T0 + GIVE_UP_AFTER_MS + 1);

        expect(github.getCommitStatus).not.toHaveBeenCalled();
        expect(waits()).toEqual({});
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('no image built with this data'));
    });

    it('gives up when the token cannot read commit statuses (403), and retries any other failure', async () => {
        const forbidden = build();
        await forbidden.add();
        forbidden.github.getCommitStatus.mockRejectedValue(
            Object.assign(new Error('Forbidden'), { status: 403 }),
        );
        await forbidden.service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);
        expect(forbidden.waits()).toEqual({});

        const flaky = build();
        await flaky.add();
        flaky.github.getCommitStatus.mockRejectedValue(
            Object.assign(new Error('Bad Gateway'), { status: 502 }),
        );
        await flaky.service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);
        expect(flaky.waits()['work-1'].nextCheckAt).toBeGreaterThan(T0 + FIRST_CHECK_AFTER_MS);
    });

    it('gives up without a git token, without a loaded GitHub plugin that reads statuses, or when the Work is gone', async () => {
        const noToken = build();
        await noToken.add();
        noToken.gitFacade.getAccessToken.mockResolvedValue(null);
        await noToken.service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);
        expect(noToken.waits()).toEqual({});

        const oldPlugin = build();
        await oldPlugin.add();
        oldPlugin.pluginRegistry.get.mockReturnValue({ state: 'loaded', plugin: {} } as any);
        await oldPlugin.service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);
        expect(oldPlugin.waits()).toEqual({});

        const gone = build();
        await gone.add();
        gone.workRepository.findById.mockResolvedValue(null);
        await gone.service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);
        expect(gone.waits()).toEqual({});
        expect(gone.github.getCommitStatus).not.toHaveBeenCalled();
    });

    it('does not redeploy a site that moved (no longer managed, or another target) while it waited', async () => {
        for (const next of [
            { pluginId: 'k8s', prebuiltImage: false, target: 'k8s:custom-kubeconfig:0123456789ab' },
            { pluginId: 'k8s', prebuiltImage: true, target: 'k8s:k8s-works-shared' },
        ]) {
            const { add, service, github, deployService, waits } = build();
            await add();
            github.getCommitStatus.mockResolvedValue(built(DATA));
            deployService.describeDeploy.mockResolvedValue(next);

            await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);

            expect(deployService.deploy).not.toHaveBeenCalled();
            expect(waits()).toEqual({});
        }
    });

    it("does not try a failed redeploy again (it is the member's to look at)", async () => {
        const { add, service, github, deployService, waits } = build();
        await add();
        github.getCommitStatus.mockResolvedValue(built(DATA));
        deployService.deploy.mockRejectedValue(new Error('kube apply failed'));

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);

        expect(waits()).toEqual({});
        expect(error).toHaveBeenCalledWith(expect.stringContaining('kube apply failed'));
    });

    it('keeps a newer request stored while an older one was being checked', async () => {
        const { add, service, github, deployService, waits } = build();
        await add(DATA);
        github.getCommitStatus.mockImplementation(async () => {
            await add(NEWER, T0 + 2 * MIN); // the data sync asks again meanwhile
            return built(OLDER, 'pending');
        });

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);

        expect(waits()['work-1']).toMatchObject({ dataSha: NEWER, since: T0 + 2 * MIN });
        expect(deployService.deploy).not.toHaveBeenCalled();
    });

    it('tries the write lock again when another replica holds it, and says so when it stays held', async () => {
        const { add, taskLockService, waits } = build();
        const real = taskLockService.runExclusive.getMockImplementation()!;
        taskLockService.runExclusive
            .mockResolvedValueOnce({ acquired: false })
            .mockResolvedValueOnce({ acquired: false })
            .mockImplementation(real);
        await add();
        expect(waits()['work-1'].dataSha).toBe(DATA);

        taskLockService.runExclusive.mockResolvedValue({ acquired: false });
        await expect(add(NEWER)).rejects.toThrow('stayed locked');
    });

    it('sweeps under the task lock, and not at all with SITE_REBUILD_ON_DATA_CHANGE=false', async () => {
        const { service, taskLockService } = build();
        await service.sweep();
        expect(taskLockService.runExclusive).toHaveBeenCalledWith(
            'site-rebuild:image-waits:sweep',
            expect.any(Function),
            expect.objectContaining({ ttlMs: 5 * 60 * 1000 }),
        );

        taskLockService.runExclusive.mockClear();
        process.env.SITE_REBUILD_ON_DATA_CHANGE = 'false';
        await service.sweep();
        expect(taskLockService.runExclusive).not.toHaveBeenCalled();
    });

    it('ignores a stored list it cannot read', async () => {
        const { service, store, github } = build();
        store.set('site-rebuild:image-waits', '{not json');

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);

        expect(github.getCommitStatus).not.toHaveBeenCalled();
    });
});
