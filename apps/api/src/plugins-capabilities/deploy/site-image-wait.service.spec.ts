jest.mock('@ever-works/agent/cache', () => ({
    CACHE_MANAGER: 'CACHE_MANAGER',
    DistributedTaskLockService: class {},
}));
jest.mock('@ever-works/agent/database', () => ({ WorkRepository: class {} }));
jest.mock('@ever-works/agent/entities', () => ({
    CacheEntry: class {},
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
    NO_BUILD_GIVE_UP_MS,
    SITE_IMAGE_BUILD_CONTEXT,
    SITE_IMAGE_WAIT_KEY_PREFIX,
    SiteImageWaitService,
} from './site-image-wait.service';

const DATA = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);
const OLDER = 'c'.repeat(40);
const T0 = Date.UTC(2026, 11, 1, 4, 0, 0);
const MIN = 60 * 1000;
const KEY = `${SITE_IMAGE_WAIT_KEY_PREFIX}work-1`;
const iso = (ms: number) => new Date(ms).toISOString();
const built = (sha: string, state = 'success', at = T0 + 10 * MIN) => ({
    state,
    description: `built by blog-website-main-1234567-9a111 (data ${sha.slice(0, 12)})`,
    updatedAt: iso(at),
});

type Row = { key: string; value: string; expiresAt: number | null };

/** `cache_entries` in memory: upsert, find (by prefix), and compare-and-set update/delete. */
const fakeRows = () => {
    const rows = new Map<string, Row>();
    const queryBuilder = () => {
        const st: { op?: 'update' | 'delete'; set?: Partial<Row>; params: Record<string, string> } =
            {
                params: {},
            };
        const chain = {
            update: () => ((st.op = 'update'), chain),
            delete: () => ((st.op = 'delete'), chain),
            from: () => chain,
            set: (v: Partial<Row>) => ((st.set = v), chain),
            where: (_sql: string, p: Record<string, string>) => (
                Object.assign(st.params, p),
                chain
            ),
            andWhere: (_sql: string, p: Record<string, string>) => (
                Object.assign(st.params, p),
                chain
            ),
            execute: async () => {
                const row = rows.get(st.params.key);
                if (!row || row.value !== st.params.value) return { affected: 0 };
                if (st.op === 'delete') rows.delete(st.params.key);
                else Object.assign(row, st.set);
                return { affected: 1 };
            },
        };
        return chain;
    };
    const repo = {
        upsert: jest.fn(async (row: Row) => void rows.set(row.key, { ...row })),
        find: jest.fn(async () =>
            [...rows.values()]
                .filter((r) => r.key.startsWith(SITE_IMAGE_WAIT_KEY_PREFIX))
                .map((r) => ({ ...r })),
        ),
        createQueryBuilder: jest.fn(queryBuilder),
    };
    return { rows, repo };
};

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
        const pluginRegistry = {
            get: jest.fn((): unknown => ({ state: 'loaded', plugin: github })),
        };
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
        const { rows, repo } = fakeRows();
        const service = new SiteImageWaitService(
            workRepository as any,
            gitFacade as any,
            pluginRegistry as any,
            deployService as any,
            deploymentVerifier as any,
            taskLockService as any,
            cache as any,
            repo as any,
        );
        const wait = () => (rows.has(KEY) ? JSON.parse(rows.get(KEY)!.value) : undefined);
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
        const due = () => wait().nextCheckAt as number;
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
            rows,
            repo,
            wait,
            add,
            due,
        };
    };

    it('stores one row per Work, first checked after FIRST_CHECK_AFTER_MS; a newer data commit replaces it', async () => {
        const { add, wait, rows } = build();

        await add(DATA);
        expect(wait()).toMatchObject({
            dataSha: DATA,
            since: T0,
            nextCheckAt: T0 + FIRST_CHECK_AFTER_MS,
        });
        expect(rows.get(KEY)!.expiresAt).toBeGreaterThan(T0 + GIVE_UP_AFTER_MS);
        await add(NEWER, T0 + MIN);
        expect([...rows.keys()]).toEqual([KEY]);
        expect(wait().dataSha).toBe(NEWER);
    });

    it('throws when the wait cannot be stored (a database error is never swallowed)', async () => {
        const { add, repo } = build();
        repo.upsert.mockRejectedValueOnce(new Error('connection reset'));

        await expect(add()).rejects.toThrow('connection reset');
    });

    it('reads nothing before a wait is due', async () => {
        const { add, service, github } = build();
        await add();

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS - 1);

        expect(github.getCommitStatus).not.toHaveBeenCalled();
    });

    it('redeploys once the build status names the data commit, after claiming the wait', async () => {
        const { add, service, github, deployService, deploymentVerifier, work, rows } = build();
        await add();
        github.getCommitStatus.mockResolvedValue(built(DATA));
        deployService.deploy.mockImplementation(async () => {
            expect(rows.has(KEY)).toBe(false); // claimed before the deploy
            return { dispatched: true, deploymentId: 'deployment-9' };
        });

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
        expect(rows.size).toBe(0);
    });

    it('never redeploys twice: a second sweep (another replica, a crash after the deploy) finds nothing', async () => {
        const { add, service, github, deployService } = build();
        await add();
        github.getCommitStatus.mockResolvedValue(built(DATA));

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);
        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS + 10 * MIN);

        expect(deployService.deploy).toHaveBeenCalledTimes(1);
    });

    it('does not redeploy when a newer request replaced the wait while it was checked', async () => {
        const { add, service, github, deployService, wait } = build();
        await add(DATA);
        github.getCommitStatus.mockImplementation(async () => {
            await add(NEWER, T0 + 2 * MIN); // the data sync asks again meanwhile
            return built(DATA);
        });

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);

        expect(deployService.deploy).not.toHaveBeenCalled();
        expect(wait()).toMatchObject({ dataSha: NEWER, since: T0 + 2 * MIN });
    });

    it('keeps a newer request when the older one is rescheduled', async () => {
        const { add, service, github, wait } = build();
        await add(DATA);
        github.getCommitStatus.mockImplementation(async () => {
            await add(NEWER, T0 + 2 * MIN);
            return built(OLDER, 'pending');
        });

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);

        expect(wait()).toMatchObject({
            dataSha: NEWER,
            nextCheckAt: T0 + 2 * MIN + FIRST_CHECK_AFTER_MS,
        });
    });

    it('keeps waiting while the build is pending, superseded, of older data or not there yet', async () => {
        const { add, service, github, deployService, wait, due, gitFacade } = build();
        await add();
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
            await service.sweepOnce(due());
        }

        expect(deployService.deploy).not.toHaveBeenCalled();
        expect(gitFacade.getLatestCommit).not.toHaveBeenCalled();
        expect(wait().dataSha).toBe(DATA);
    });

    it('checks every 2 minutes for 20 minutes, every 5 until 45, then every 10', async () => {
        const { add, service, github, due } = build();
        await add();
        github.getCommitStatus.mockResolvedValue(built(DATA, 'pending', T0 + MIN));

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);
        expect(due()).toBe(T0 + FIRST_CHECK_AFTER_MS + 2 * MIN);
        await service.sweepOnce(T0 + 21 * MIN);
        expect(due()).toBe(T0 + 26 * MIN);
        await service.sweepOnce(T0 + 46 * MIN);
        expect(due()).toBe(T0 + 56 * MIN);
    });

    it('gives up after NO_BUILD_GIVE_UP_MS when nothing was reported on the branch since the wait began', async () => {
        for (const status of [null, built(OLDER, 'success', T0 - 60 * MIN)]) {
            const { add, service, github, rows, due } = build();
            await add();
            github.getCommitStatus.mockResolvedValue(status);

            await service.sweepOnce(T0 + NO_BUILD_GIVE_UP_MS - MIN);
            expect(rows.size).toBe(1);
            expect(due()).toBeGreaterThan(T0 + NO_BUILD_GIVE_UP_MS);
            await service.sweepOnce(due());
            expect(rows.size).toBe(0);
        }
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('does not rebuild this site'));
    });

    it('keeps waiting past NO_BUILD_GIVE_UP_MS while the builder reports builds, until GIVE_UP_AFTER_MS', async () => {
        const { add, service, github, rows, gitFacade } = build();
        await add();
        github.getCommitStatus.mockResolvedValue(built(OLDER, 'pending', T0 + 30 * MIN));

        await service.sweepOnce(T0 + NO_BUILD_GIVE_UP_MS + MIN);
        expect(rows.size).toBe(1);
        await service.sweepOnce(T0 + GIVE_UP_AFTER_MS + 1);
        expect(rows.size).toBe(0);
        expect(gitFacade.getLatestCommit).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('no image built with this data'));
    });

    it('takes an image of the data repository head when the builder saw a newer commit than the sync', async () => {
        const { add, service, github, gitFacade, deployService, store, rows } = build();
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
        expect(rows.size).toBe(0);
    });

    it('reads the data head once per named commit; a failed read is tried again', async () => {
        const { add, service, github, gitFacade, deployService, wait, due } = build();
        await add(DATA);
        github.getCommitStatus.mockResolvedValue(built(OLDER)); // an older image; the head is still DATA
        gitFacade.getLatestCommit.mockRejectedValueOnce(new Error('timeout'));

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);
        expect(wait().headReadFor).toBeUndefined();
        await service.sweepOnce(due());
        await service.sweepOnce(due());

        expect(gitFacade.getLatestCommit).toHaveBeenCalledTimes(2);
        expect(deployService.deploy).not.toHaveBeenCalled();
        expect(wait().headReadFor).toBe(OLDER.slice(0, 12));
    });

    it('gives up when the build with the data failed', async () => {
        const { add, service, github, deployService, rows } = build();
        await add();
        github.getCommitStatus.mockResolvedValue(built(DATA, 'failure'));

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);

        expect(deployService.deploy).not.toHaveBeenCalled();
        expect(rows.size).toBe(0);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('failed'));
    });

    it('gives up after GIVE_UP_AFTER_MS without reading anything', async () => {
        const { add, service, github, rows } = build();
        await add();

        await service.sweepOnce(T0 + GIVE_UP_AFTER_MS + 1);

        expect(github.getCommitStatus).not.toHaveBeenCalled();
        expect(rows.size).toBe(0);
    });

    it('gives up on a token that cannot read statuses (403); looks again on a rate limit or any other failure', async () => {
        const forbidden = build();
        await forbidden.add();
        forbidden.github.getCommitStatus.mockRejectedValue(
            Object.assign(new Error('Resource not accessible by integration'), { status: 403 }),
        );
        await forbidden.service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);
        expect(forbidden.rows.size).toBe(0);

        for (const failure of [
            Object.assign(new Error('API rate limit exceeded for user ID 1.'), { status: 403 }),
            Object.assign(new Error('Forbidden'), {
                status: 403,
                response: { headers: { 'x-ratelimit-remaining': '0' } },
            }),
            Object.assign(new Error('You have exceeded a secondary rate limit'), { status: 403 }),
            Object.assign(new Error('Too Many Requests'), { status: 429 }),
            Object.assign(new Error('Bad Gateway'), { status: 502 }),
            new Error('The operation was aborted due to timeout'),
        ]) {
            const flaky = build();
            await flaky.add();
            flaky.github.getCommitStatus.mockRejectedValue(failure);
            await flaky.service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);
            expect(flaky.wait().nextCheckAt).toBeGreaterThan(T0 + FIRST_CHECK_AFTER_MS);
        }
    });

    it('gives up without a git token, on another git provider, without a GitHub plugin that reads statuses, or when the Work is gone', async () => {
        const noToken = build();
        await noToken.add();
        noToken.gitFacade.getAccessToken.mockResolvedValue(null);
        await noToken.service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);
        expect(noToken.rows.size).toBe(0);

        const gitlab = build();
        await gitlab.add();
        (gitlab.work as { gitProvider: string }).gitProvider = 'gitlab';
        await gitlab.service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);
        expect(gitlab.rows.size).toBe(0);
        expect(gitlab.github.getCommitStatus).not.toHaveBeenCalled();

        const oldPlugin = build();
        await oldPlugin.add();
        oldPlugin.pluginRegistry.get.mockReturnValue({ state: 'loaded', plugin: {} });
        await oldPlugin.service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);
        expect(oldPlugin.rows.size).toBe(0);

        const gone = build();
        await gone.add();
        gone.workRepository.findById.mockResolvedValue(null);
        await gone.service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);
        expect(gone.rows.size).toBe(0);
        expect(gone.github.getCommitStatus).not.toHaveBeenCalled();
    });

    it('does not redeploy a site that moved (no longer managed, or another target) while it waited', async () => {
        for (const next of [
            { pluginId: 'k8s', prebuiltImage: false, target: 'k8s:custom-kubeconfig:0123456789ab' },
            { pluginId: 'k8s', prebuiltImage: true, target: 'k8s:k8s-works-shared' },
        ]) {
            const { add, service, github, deployService, rows } = build();
            await add();
            github.getCommitStatus.mockResolvedValue(built(DATA));
            deployService.describeDeploy.mockResolvedValue(next);

            await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);

            expect(deployService.deploy).not.toHaveBeenCalled();
            expect(rows.size).toBe(0);
        }
    });

    it("does not try a failed redeploy again (it is the member's to look at)", async () => {
        const { add, service, github, deployService, rows } = build();
        await add();
        github.getCommitStatus.mockResolvedValue(built(DATA));
        deployService.deploy.mockRejectedValue(new Error('kube apply failed'));

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);
        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS + 10 * MIN);

        expect(deployService.deploy).toHaveBeenCalledTimes(1);
        expect(rows.size).toBe(0);
        expect(error).toHaveBeenCalledWith(expect.stringContaining('kube apply failed'));
    });

    it('drops a row it cannot read and an expired row', async () => {
        const { service, rows, github } = build();
        rows.set(KEY, { key: KEY, value: '{not json', expiresAt: null });
        rows.set(`${SITE_IMAGE_WAIT_KEY_PREFIX}work-2`, {
            key: `${SITE_IMAGE_WAIT_KEY_PREFIX}work-2`,
            value: JSON.stringify({
                ownerId: 'o',
                dataSha: DATA,
                branch: 'main',
                target: 't',
                since: T0,
                nextCheckAt: T0,
            }),
            expiresAt: T0 - 1,
        });

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);

        expect(rows.size).toBe(0);
        expect(github.getCommitStatus).not.toHaveBeenCalled();
    });

    it('sweeps under the task lock (bounded), logs a failed sweep, and does nothing with SITE_REBUILD_ON_DATA_CHANGE=false', async () => {
        const { service, taskLockService, repo } = build();
        repo.find.mockRejectedValueOnce(new Error('db down'));

        await service.sweep();

        expect(taskLockService.runExclusive).toHaveBeenCalledWith(
            'site-rebuild:image-waits:sweep',
            expect.any(Function),
            expect.objectContaining({ ttlMs: 5 * 60 * 1000, maxLifetimeMs: 15 * 60 * 1000 }),
        );
        expect(error).toHaveBeenCalledWith(expect.stringContaining('db down'));

        taskLockService.runExclusive.mockClear();
        process.env.SITE_REBUILD_ON_DATA_CHANGE = 'false';
        await service.sweep();
        expect(taskLockService.runExclusive).not.toHaveBeenCalled();
    });
});
