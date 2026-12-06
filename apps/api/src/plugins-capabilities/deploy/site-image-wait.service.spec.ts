jest.mock('@ever-works/agent/cache', () => ({
    CACHE_MANAGER: 'CACHE_MANAGER',
    DistributedTaskLockService: class {},
}));
jest.mock('@ever-works/agent/database', () => ({ WorkRepository: class {} }));
jest.mock('@ever-works/agent/entities', () => ({
    CacheEntry: class {},
    DeploymentTriggerSource: {
        MANUAL: 'manual',
        DATA_CHANGE: 'data-change',
        TEMPLATE_UPDATE: 'template-update',
    },
}));
jest.mock('@ever-works/agent/facades', () => ({ GitFacadeService: class {} }));
jest.mock('@ever-works/agent/plugins', () => ({ PluginRegistryService: class {} }));
jest.mock('./deploy.service', () => ({ DeployService: class {} }));
jest.mock('./tasks/deployment-verifier.service', () => ({ DeploymentVerifierService: class {} }));

import { createHash } from 'node:crypto';
import { Logger } from '@nestjs/common';
import {
    FIRST_CHECK_AFTER_MS,
    GIVE_UP_AFTER_MS,
    SITE_IMAGE_BUILD_CONTEXT,
    SITE_IMAGE_WAIT_KEY_PREFIX,
    SITE_TEMPLATE_WAIT_KEY_PREFIX,
    SiteImageWaitService,
    TEMPLATE_REDEPLOY_LAST_AT_KEY,
    TEMPLATE_REDEPLOY_SPACING_MS,
    siteImageWaitKey,
    siteTemplateWaitKey,
} from './site-image-wait.service';
import { SITE_IMAGE_DATA_LABEL, createImageLabelReader } from './site-image-label';
import { siteRebuildLastRequestedKey } from './site-rebuild.keys';

const DATA = 'a'.repeat(40);
/** A made-up GHCR pull token, never a real credential. */
const PULL_TOKEN = ['fake', 'pull', 'token'].join('-');
const NEWER = 'b'.repeat(40);
const OLDER = 'c'.repeat(40);
const T0 = Date.UTC(2026, 11, 1, 4, 0, 0);
const MIN = 60 * 1000;
const WORK_ID = '0b7e6c1a-5d3f-4c2b-9a8e-1f2d3c4b5a69';
const KEY = siteImageWaitKey(WORK_ID);
const iso = (ms: number) => new Date(ms).toISOString();
const built = (sha: string, state = 'success', at = T0 + 10 * MIN) => ({
    state,
    description: `built by blog-website-main-1234567-9a111 (data ${sha.slice(0, 12)})`,
    updatedAt: iso(at),
});

type Row = { key: string; value: string; expiresAt: number | string | null };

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
        // `where: { key: Like('<prefix>%') }`: TypeORM's FindOperator keeps the pattern in `value`.
        find: jest.fn(async ({ where }: { where: { key: { value: string } } }) => {
            const pattern = where.key.value;
            expect(pattern.endsWith('%') && !pattern.slice(0, -1).includes('%')).toBe(true);
            return [...rows.values()]
                .filter((r) => r.key.startsWith(pattern.slice(0, -1)))
                .map((r) => ({ ...r }));
        }),
        /** What the Work cache invalidation does: `DELETE ... WHERE key LIKE '%<workId>%'`. */
        deleteUnscopedEntriesLike: (needle: string) => {
            for (const key of [...rows.keys()]) if (key.includes(needle)) rows.delete(key);
        },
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
            id: WORK_ID,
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
            describeDeploy: jest.fn().mockResolvedValue({
                pluginId: 'k8s',
                prebuiltImage: true,
                target: 'k8s:ever-works',
            }),
            deploy: jest.fn().mockResolvedValue({ dispatched: true, deploymentId: 'deployment-9' }),
            resolveGhcrReadToken: jest.fn().mockResolvedValue(PULL_TOKEN),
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
        // An image without the label (built before the builder set it): the status decides, as before.
        const readImageLabels = jest.fn().mockResolvedValue({});
        service.readImageLabels = readImageLabels;
        const wait = () => (rows.has(KEY) ? JSON.parse(rows.get(KEY)!.value) : undefined);
        const add = (dataSha = DATA, at = T0, workId = WORK_ID) =>
            service.add(
                {
                    workId,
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
            readImageLabels,
        };
    };
    const labelled = (sha: string) => ({ [SITE_IMAGE_DATA_LABEL]: sha });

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
        expect(deployService.describeDeploy).toHaveBeenCalledWith(WORK_ID, 'owner-1');
        expect(deployService.deploy).toHaveBeenCalledWith(WORK_ID, 'owner-1', {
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

    it('keeps waiting while nothing is reported (a queued data rebuild posts no status), until GIVE_UP_AFTER_MS', async () => {
        const { add, service, github, rows, due, gitFacade } = build();
        await add();
        github.getCommitStatus.mockResolvedValue(built(OLDER, 'success', T0 - 60 * MIN));
        let reads = 0;
        while (rows.size && reads < 100) {
            await service.sweepOnce(due());
            reads++;
        }

        expect(reads).toBeGreaterThan(15);
        expect(reads).toBeLessThan(25);
        expect(github.getCommitStatus.mock.calls.length).toBe(reads - 1);
        expect(gitFacade.getLatestCommit).toHaveBeenCalledTimes(1);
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
            workId: WORK_ID,
        });
        expect(deployService.deploy).toHaveBeenCalledTimes(1);
        // the data sync's announcement of NEWER is then "already requested"
        expect(store.get(siteRebuildLastRequestedKey(WORK_ID))).toBe(NEWER);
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

    it('redeploys from the image label alone when it names the waited data commit: no commit status read', async () => {
        const { add, service, github, gitFacade, deployService, readImageLabels, work, rows } =
            build();
        await add();
        // GitHub keeps at most 1000 statuses per commit and context: past that, the status still names an older build
        github.getCommitStatus.mockResolvedValue(built(OLDER));
        readImageLabels.mockResolvedValue(labelled(DATA));

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);

        expect(deployService.resolveGhcrReadToken).toHaveBeenCalledWith(work, 'owner-1', 'token');
        expect(readImageLabels).toHaveBeenCalledWith('ghcr.io/ever-works/blog-website:prod', {
            username: 'ever-works',
            password: PULL_TOKEN,
        });
        expect(github.getCommitStatus).not.toHaveBeenCalled();
        expect(gitFacade.getLatestCommit).not.toHaveBeenCalled(); // the waited commit itself: no data read
        expect(deployService.deploy).toHaveBeenCalledWith(WORK_ID, 'owner-1', {
            triggerSource: 'data-change',
        });
        expect(rows.size).toBe(0);
    });

    it('takes an image labelled with the data head when the builder saw a newer commit than the sync', async () => {
        const { add, service, github, gitFacade, deployService, readImageLabels, store, rows } =
            build();
        await add(DATA);
        readImageLabels.mockResolvedValue(labelled(NEWER));
        gitFacade.getLatestCommit.mockResolvedValue({ sha: NEWER });

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);

        expect(github.getCommitStatus).not.toHaveBeenCalled();
        expect(deployService.deploy).toHaveBeenCalledTimes(1);
        expect(store.get(siteRebuildLastRequestedKey(WORK_ID))).toBe(NEWER);
        expect(rows.size).toBe(0);
    });

    it('believes the label over the status: an image of older data waits, even on a success naming the data', async () => {
        const { add, service, github, gitFacade, deployService, readImageLabels, wait, due } =
            build();
        await add(DATA);
        readImageLabels.mockResolvedValue(labelled(OLDER)); // the head is still DATA
        github.getCommitStatus.mockResolvedValue(built(DATA));

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);
        await service.sweepOnce(due());

        expect(deployService.deploy).not.toHaveBeenCalled();
        expect(gitFacade.getLatestCommit).toHaveBeenCalledTimes(1); // once per labelled commit
        expect(wait()).toMatchObject({ dataSha: DATA, headReadFor: OLDER.slice(0, 12) });

        // ... and the image built with it is taken on the next look
        readImageLabels.mockResolvedValue(labelled(DATA));
        await service.sweepOnce(due());
        expect(deployService.deploy).toHaveBeenCalledTimes(1);
    });

    it('with an image of older data, a failed build of the waited data still ends the wait', async () => {
        const { add, service, github, deployService, readImageLabels, rows } = build();
        await add(DATA);
        readImageLabels.mockResolvedValue(labelled(OLDER));
        github.getCommitStatus.mockResolvedValue(built(DATA, 'failure'));

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);

        expect(deployService.deploy).not.toHaveBeenCalled();
        expect(rows.size).toBe(0);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('failed'));
    });

    it('lets the status decide when the image names no data commit or cannot be read', async () => {
        for (const setup of [
            (b: ReturnType<typeof build>) => b.readImageLabels.mockResolvedValue({}),
            (b: ReturnType<typeof build>) => b.readImageLabels.mockResolvedValue(null),
            (b: ReturnType<typeof build>) => b.readImageLabels.mockResolvedValue(labelled('main')),
            (b: ReturnType<typeof build>) => b.readImageLabels.mockRejectedValue(new Error('boom')),
            (b: ReturnType<typeof build>) =>
                b.deployService.resolveGhcrReadToken.mockRejectedValue(new Error('db down')),
        ]) {
            const b = build();
            await b.add();
            setup(b);
            b.github.getCommitStatus.mockResolvedValue(built(DATA));

            await b.service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);

            expect(b.github.getCommitStatus).toHaveBeenCalledTimes(1);
            expect(b.deployService.deploy).toHaveBeenCalledTimes(1);
        }
    });

    it('reads the image anonymously when the deploy has no GHCR token', async () => {
        const { add, service, deployService, readImageLabels } = build();
        await add();
        deployService.resolveGhcrReadToken.mockResolvedValue('');
        readImageLabels.mockResolvedValue(labelled(DATA));

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);

        expect(readImageLabels).toHaveBeenCalledWith(
            'ghcr.io/ever-works/blog-website:prod',
            undefined,
        );
        expect(deployService.deploy).toHaveBeenCalledTimes(1);
    });

    it('reads the label over the registry API: one token, one manifest, one config blob per look', async () => {
        const config = JSON.stringify({ config: { Labels: labelled(DATA) } });
        const digest = `sha256:${createHash('sha256').update(config).digest('hex')}`;
        const urls: string[] = [];
        const fetchImpl = (async (input: string | URL | Request) => {
            const url = String(input);
            urls.push(url.split('?')[0]);
            if (url.includes('/token?')) return Response.json({ token: 'registry-token' });
            if (url.includes('/manifests/prod')) return Response.json({ config: { digest } });
            if (url.endsWith(`/blobs/${digest}`)) return new Response(config);
            return new Response('not found', { status: 404 });
        }) as typeof fetch;
        const { add, service, github, deployService } = build();
        service.readImageLabels = createImageLabelReader(fetchImpl);
        await add();

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);

        expect(urls).toEqual([
            'https://ghcr.io/token',
            'https://ghcr.io/v2/ever-works/blog-website/manifests/prod',
            `https://ghcr.io/v2/ever-works/blog-website/blobs/${digest}`,
        ]);
        expect(github.getCommitStatus).not.toHaveBeenCalled();
        expect(deployService.deploy).toHaveBeenCalledTimes(1);

        // GHCR refusing the token (a package the token cannot read): the status, as before
        const refused = build();
        refused.service.readImageLabels = createImageLabelReader(
            (async () => new Response('denied', { status: 401 })) as unknown as typeof fetch,
        );
        await refused.add();
        refused.github.getCommitStatus.mockResolvedValue(built(DATA));
        await refused.service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);
        expect(refused.github.getCommitStatus).toHaveBeenCalledTimes(1);
        expect(refused.deployService.deploy).toHaveBeenCalledTimes(1);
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

    it('stops the sweep at the first rate-limited read: the other waits are read the next minute', async () => {
        const { add, service, github } = build();
        await add(DATA, T0, 'work-a');
        await add(DATA, T0, 'work-b');
        github.getCommitStatus.mockRejectedValue(
            Object.assign(new Error('API rate limit exceeded for user ID 1.'), { status: 403 }),
        );

        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);

        expect(github.getCommitStatus).toHaveBeenCalledTimes(1);
    });

    it('two sweeps at once claim a matching wait once (compare and delete)', async () => {
        const { add, service, github, deployService } = build();
        await add();
        github.getCommitStatus.mockResolvedValue(built(DATA));

        await Promise.all([
            service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS),
            service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS),
        ]);

        expect(github.getCommitStatus).toHaveBeenCalledTimes(2); // both read the row and the status
        expect(deployService.deploy).toHaveBeenCalledTimes(1); // one claimed it
    });

    it("survives the Work cache invalidation, which deletes every row whose key contains the Work's id", async () => {
        const { add, repo, rows, wait } = build();
        await add();

        repo.deleteUnscopedEntriesLike(WORK_ID);

        expect(KEY.includes(WORK_ID)).toBe(false);
        expect(rows.size).toBe(1);
        expect(wait().workId).toBe(WORK_ID);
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

    it('drops a row it cannot read, a row under another key than its Work, and an expired row', async () => {
        const { service, rows, github } = build();
        rows.set(KEY, { key: KEY, value: '{not json', expiresAt: null });
        rows.set(`${SITE_IMAGE_WAIT_KEY_PREFIX}x`, {
            key: `${SITE_IMAGE_WAIT_KEY_PREFIX}x`,
            value: JSON.stringify({
                workId: 'work-3',
                ownerId: 'o',
                dataSha: DATA,
                branch: 'main',
                target: 't',
                since: T0,
                nextCheckAt: T0,
            }),
            expiresAt: null,
        });
        rows.set(siteImageWaitKey('work-2'), {
            key: siteImageWaitKey('work-2'),
            value: JSON.stringify({
                workId: 'work-2',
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

    it('reads expiresAt as Postgres returns a bigint (a string)', async () => {
        const { add, service, rows, github } = build();
        await add();
        rows.get(KEY)!.expiresAt = String(T0 + GIVE_UP_AFTER_MS + 60 * MIN);
        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);
        expect(github.getCommitStatus).toHaveBeenCalledTimes(1);
        expect(rows.size).toBe(1);

        rows.get(KEY)!.expiresAt = String(T0 - 1);
        await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);
        expect(rows.size).toBe(0);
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

    describe('template waits (SITE_REDEPLOY_AFTER_TEMPLATE_SYNC)', () => {
        const SITE = 'd'.repeat(40);
        const SITE2 = 'e'.repeat(40);
        const OTHER_WORK = '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
        const TKEY = siteTemplateWaitKey(WORK_ID);
        const ON = { data: true, template: true };
        const buildOf = (state = 'success', at = T0 + 10 * MIN) => ({
            state,
            description: 'built by awesome-website-main-ddddddd-9a111',
            updatedAt: iso(at),
        });
        const setup = () => {
            const built = build();
            const addTemplate = (websiteSha = SITE, at = T0, workId = WORK_ID) =>
                built.service.addTemplateWait(
                    {
                        workId,
                        ownerId: 'owner-1',
                        websiteSha,
                        branch: 'main',
                        target: 'k8s:ever-works',
                    },
                    at,
                );
            const twait = () =>
                built.rows.has(TKEY) ? JSON.parse(built.rows.get(TKEY)!.value) : undefined;
            return { ...built, addTemplate, twait };
        };

        afterEach(() => {
            delete process.env.SITE_REDEPLOY_AFTER_TEMPLATE_SYNC;
        });

        it('stores one row per Work under its own prefix (keyed by a hash); a newer sync replaces it', async () => {
            const { add, addTemplate, twait, wait, rows } = setup();

            await add();
            await addTemplate(SITE);
            await addTemplate(SITE2, T0 + MIN);

            expect([...rows.keys()].sort()).toEqual([KEY, TKEY].sort());
            expect(TKEY.startsWith(SITE_TEMPLATE_WAIT_KEY_PREFIX)).toBe(true);
            expect(TKEY.startsWith(SITE_IMAGE_WAIT_KEY_PREFIX)).toBe(false);
            expect(TKEY).not.toContain(WORK_ID);
            expect(twait()).toMatchObject({
                websiteSha: SITE2,
                since: T0 + MIN,
                nextCheckAt: T0 + MIN + FIRST_CHECK_AFTER_MS,
            });
            expect(wait().dataSha).toBe(DATA);
        });

        it('throws when the wait cannot be stored', async () => {
            const { addTemplate, repo } = setup();
            repo.upsert.mockRejectedValueOnce(new Error('connection reset'));

            await expect(addTemplate()).rejects.toThrow('connection reset');
        });

        it('is neither read nor dropped while the switch is off (the default)', async () => {
            const { addTemplate, service, github, rows, repo } = setup();
            await addTemplate();

            await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS);

            expect(github.getCommitStatus).not.toHaveBeenCalled();
            expect(rows.has(TKEY)).toBe(true);
            // Only the data waits were looked up.
            expect(repo.find).toHaveBeenCalledTimes(1);
            expect(repo.find.mock.calls[0][0].where.key.value).toBe(
                `${SITE_IMAGE_WAIT_KEY_PREFIX}%`,
            );
        });

        it('redeploys once the image of the synced website commit is built, after claiming the wait', async () => {
            const {
                addTemplate,
                service,
                github,
                deployService,
                deploymentVerifier,
                work,
                rows,
                store,
            } = setup();
            await addTemplate();
            github.getCommitStatus.mockResolvedValue(buildOf());
            deployService.deploy.mockImplementation(async () => {
                expect(rows.has(TKEY)).toBe(false); // claimed before the deploy
                return { dispatched: true, deploymentId: 'deployment-9' };
            });

            await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS, ON);

            expect(github.getCommitStatus).toHaveBeenCalledWith(
                {
                    owner: 'ever-works',
                    repo: 'blog-website',
                    ref: SITE,
                    context: SITE_IMAGE_BUILD_CONTEXT,
                },
                'token',
            );
            expect(deployService.describeDeploy).toHaveBeenCalledWith(WORK_ID, 'owner-1');
            expect(deployService.deploy).toHaveBeenCalledTimes(1);
            expect(deployService.deploy).toHaveBeenCalledWith(WORK_ID, 'owner-1', {
                triggerSource: 'template-update',
            });
            expect(deploymentVerifier.startVerification).toHaveBeenCalledWith(
                work,
                'owner-1',
                undefined,
                'deployment-9',
            );
            expect(store.get(TEMPLATE_REDEPLOY_LAST_AT_KEY)).toBe(
                String(T0 + FIRST_CHECK_AFTER_MS),
            );
            // The data-commit entry is not touched.
            expect(store.has(siteRebuildLastRequestedKey(WORK_ID))).toBe(false);

            await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS + TEMPLATE_REDEPLOY_SPACING_MS, ON);
            expect(deployService.deploy).toHaveBeenCalledTimes(1);
        });

        it('waits while the build is pending or not reported yet, and gives up after GIVE_UP_AFTER_MS', async () => {
            const { addTemplate, service, github, deployService, twait, rows } = setup();
            await addTemplate();
            github.getCommitStatus
                .mockResolvedValueOnce(null)
                .mockResolvedValueOnce({
                    state: 'pending',
                    description: 'building as x',
                    updatedAt: iso(T0),
                })
                .mockResolvedValue(null);

            let at = T0 + FIRST_CHECK_AFTER_MS;
            await service.sweepOnce(at, ON);
            expect(twait().nextCheckAt).toBe(at + 2 * MIN);
            at = twait().nextCheckAt;
            await service.sweepOnce(at, ON);
            expect(twait().nextCheckAt).toBe(at + 2 * MIN);

            await service.sweepOnce(T0 + GIVE_UP_AFTER_MS + MIN, ON);
            expect(rows.has(TKEY)).toBe(false);
            expect(warn).toHaveBeenCalledWith(
                expect.stringContaining('no image built from this website commit'),
            );
            expect(deployService.deploy).not.toHaveBeenCalled();
        });

        it('gives up when the image build of the synced commit failed', async () => {
            const { addTemplate, service, github, deployService, rows } = setup();
            await addTemplate();
            github.getCommitStatus.mockResolvedValue({
                state: 'failure',
                description: 'Failed: kubectl -n ci-builds logs x -c main',
                updatedAt: iso(T0 + 8 * MIN),
            });

            await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS, ON);

            expect(rows.has(TKEY)).toBe(false);
            expect(deployService.deploy).not.toHaveBeenCalled();
            expect(warn).toHaveBeenCalledWith(
                expect.stringContaining('the image build of this website commit failed'),
            );
        });

        it('follows the branch head once the build of the synced commit was superseded', async () => {
            const { addTemplate, service, github, deployService, twait } = setup();
            await addTemplate();
            github.getCommitStatus.mockResolvedValueOnce({
                state: 'error',
                description: 'superseded by a newer commit',
                updatedAt: iso(T0 + 2 * MIN),
            });

            await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS, ON);
            expect(twait()).toMatchObject({ websiteSha: SITE, followBranch: true });
            expect(deployService.deploy).not.toHaveBeenCalled();

            github.getCommitStatus.mockResolvedValueOnce(buildOf('success', T0 + 9 * MIN));
            await service.sweepOnce(twait().nextCheckAt, ON);
            expect(github.getCommitStatus).toHaveBeenLastCalledWith(
                expect.objectContaining({ ref: 'main' }),
                'token',
            );
            expect(deployService.deploy).toHaveBeenCalledTimes(1);
        });

        it('takes no status from an earlier build of the same commit', async () => {
            const { addTemplate, service, github, deployService, rows } = setup();
            await addTemplate();

            github.getCommitStatus.mockResolvedValueOnce(buildOf('success', T0 - 60 * MIN));
            await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS, ON);
            github.getCommitStatus.mockResolvedValueOnce(buildOf('failure', T0 - 60 * MIN));
            await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS + 2 * MIN, ON);

            expect(deployService.deploy).not.toHaveBeenCalled();
            expect(rows.has(TKEY)).toBe(true);
        });

        it.each([null, 'not a time'])(
            'takes a status whose time is unreadable (%p) as current',
            async (updatedAt) => {
                const { addTemplate, service, github, deployService, rows } = setup();
                await addTemplate();
                github.getCommitStatus.mockResolvedValueOnce({ ...buildOf(), updatedAt });

                await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS, ON);

                expect(deployService.deploy).toHaveBeenCalledTimes(1);
                expect(rows.has(TKEY)).toBe(false);
            },
        );

        it('paces the redeploys: one per sweep, TEMPLATE_REDEPLOY_SPACING_MS apart, oldest sync first', async () => {
            const { addTemplate, service, github, deployService, workRepository, work, rows } =
                setup();
            const other = { ...work, id: OTHER_WORK };
            workRepository.findById.mockImplementation(async (id: string) =>
                id === OTHER_WORK ? other : work,
            );
            await addTemplate(SITE2, T0 + MIN, OTHER_WORK); // stored first, synced later
            await addTemplate(SITE, T0);
            github.getCommitStatus.mockResolvedValue(buildOf());

            const first = T0 + MIN + FIRST_CHECK_AFTER_MS;
            await service.sweepOnce(first, ON);
            expect(deployService.deploy).toHaveBeenCalledTimes(1);
            expect(deployService.deploy).toHaveBeenLastCalledWith(WORK_ID, 'owner-1', {
                triggerSource: 'template-update',
            });
            expect(github.getCommitStatus).toHaveBeenCalledTimes(1); // the other one is not read

            github.getCommitStatus.mockClear();
            await service.sweepOnce(first + TEMPLATE_REDEPLOY_SPACING_MS - 1, ON);
            expect(github.getCommitStatus).not.toHaveBeenCalled();
            expect(deployService.deploy).toHaveBeenCalledTimes(1);

            await service.sweepOnce(first + TEMPLATE_REDEPLOY_SPACING_MS, ON);
            expect(deployService.deploy).toHaveBeenCalledTimes(2);
            expect(deployService.deploy).toHaveBeenLastCalledWith(OTHER_WORK, 'owner-1', {
                triggerSource: 'template-update',
            });
            expect(rows.size).toBe(0);
        });

        it('does not redeploy a site that no longer deploys where it was waited for', async () => {
            const { addTemplate, service, github, deployService, rows } = setup();
            await addTemplate();
            github.getCommitStatus.mockResolvedValue(buildOf());
            deployService.describeDeploy.mockResolvedValue({
                pluginId: 'vercel',
                prebuiltImage: false,
                target: 'vercel',
            });

            await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS, ON);

            expect(deployService.deploy).not.toHaveBeenCalled();
            expect(rows.has(TKEY)).toBe(false);
        });

        it('gives up when the token cannot read commit statuses', async () => {
            const { addTemplate, service, github, rows } = setup();
            await addTemplate();
            github.getCommitStatus.mockRejectedValue(
                Object.assign(new Error('Resource not accessible by integration'), { status: 403 }),
            );

            await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS, ON);

            expect(rows.has(TKEY)).toBe(false);
            expect(warn).toHaveBeenCalledWith(
                expect.stringContaining(
                    'the managed site is not redeployed after template updates',
                ),
            );
        });

        it('reads no template wait in a minute GitHub rate-limited a data wait read', async () => {
            const { add, addTemplate, service, github, rows } = setup();
            await add();
            await addTemplate();
            github.getCommitStatus.mockRejectedValueOnce(
                Object.assign(new Error('API rate limit exceeded'), { status: 403 }),
            );

            await service.sweepOnce(T0 + FIRST_CHECK_AFTER_MS, ON);

            expect(github.getCommitStatus).toHaveBeenCalledTimes(1);
            expect(github.getCommitStatus.mock.calls[0][0].ref).toBe('main'); // the data wait's read
            expect(rows.has(TKEY)).toBe(true);
        });

        it('sweeps the template waits alone when only SITE_REDEPLOY_AFTER_TEMPLATE_SYNC is on', async () => {
            const { add, addTemplate, service, github, taskLockService, rows } = setup();
            process.env.SITE_REBUILD_ON_DATA_CHANGE = 'false';
            process.env.SITE_REDEPLOY_AFTER_TEMPLATE_SYNC = 'true';
            await add();
            await addTemplate();
            github.getCommitStatus.mockResolvedValue(buildOf());
            jest.spyOn(Date, 'now').mockReturnValue(T0 + FIRST_CHECK_AFTER_MS);

            await service.sweep();

            expect(taskLockService.runExclusive).toHaveBeenCalledTimes(1);
            expect(github.getCommitStatus).toHaveBeenCalledTimes(1);
            expect(github.getCommitStatus.mock.calls[0][0].ref).toBe(SITE);
            expect(rows.has(KEY)).toBe(true); // the data wait is left alone
            expect(rows.has(TKEY)).toBe(false);
        });
    });
});
