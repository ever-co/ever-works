import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { CACHE_MANAGER, Cache, DistributedTaskLockService } from '@ever-works/agent/cache';
import { WorkRepository } from '@ever-works/agent/database';
import { DeploymentTriggerSource, type Work } from '@ever-works/agent/entities';
import { GitFacadeService } from '@ever-works/agent/facades';
import { PluginRegistryService } from '@ever-works/agent/plugins';
import { DeployService } from './deploy.service';
import {
    SITE_REBUILD_LAST_REQUESTED_TTL_MS,
    siteRebuildLastRequestedKey,
} from './site-rebuild.keys';
import { DeploymentVerifierService } from './tasks/deployment-verifier.service';

/**
 * The commit status the in-cluster builder (k8s-gitops `apps/ci-builds`)
 * reports a site image build under, on the website repository's commit.
 */
export const SITE_IMAGE_BUILD_CONTEXT = 'ci-builds/k8s-build.yml';

/**
 * How the builder names the data commit an image was built with: the
 * status description ends with `(data <first 12 hex of the commit>)`.
 */
const DATA_NOTE = /\(data ([0-9a-f]{7,64})\)\s*$/;

const WAITS_KEY = 'site-rebuild:image-waits';
const WAITS_WRITE_LOCK = 'site-rebuild:image-waits:write';
const SWEEP_LOCK = 'site-rebuild:image-waits:sweep';
const STORE_TTL_MS = 6 * 60 * 60 * 1000;
const WRITE_TRIES = 10;
const WRITE_PAUSE_MS = 200;

/** A build takes minutes and the builder polls every 2: the first look is after 3. */
export const FIRST_CHECK_AFTER_MS = 3 * 60 * 1000;
const FAST_PHASE_MS = 30 * 60 * 1000;
const FAST_EVERY_MS = 2 * 60 * 1000;
const SLOW_EVERY_MS = 5 * 60 * 1000;
/** No image with the data by then (a queue, a failed build the status did not name): given up, logged. */
export const GIVE_UP_AFTER_MS = 2 * 60 * 60 * 1000;

/** One managed site waiting for its image to be rebuilt with a data commit. */
export interface SiteImageWait {
    workId: string;
    /** Deploys as the Work's owner, as the rebuild does. */
    ownerId: string;
    /** The data commit the rebuild was asked for. */
    dataSha: string;
    /** The website branch the managed deploy runs (`template.branch`). */
    branch: string;
    /** Where the live site is (`deployTarget`); a site moved since is not redeployed. */
    target: string;
    since: number;
    nextCheckAt: number;
    /** The builder's data commit (12 hex) for which the data HEAD was already read once. */
    headReadFor?: string;
}

type CommitStatus = { state: string; description: string | null } | null;

/**
 * Redeploys a managed (server-side) site once its image has been rebuilt
 * with new data.
 *
 * A managed site runs `ghcr.io/<owner>/<site>:<alias>` pinned by digest, so
 * new data reaches it only through a new image and then a new deploy (which
 * pins the new digest). The image is built in-cluster (k8s-gitops
 * `apps/ci-builds`): its poller watches the site's data repository too
 * (`DATA_REPOSITORY_URL`), builds the site's production branch again when
 * the data moves, and ends the commit status of every such build
 * ({@link SITE_IMAGE_BUILD_CONTEXT}) with `(data <sha12>)`, the data commit
 * the build started with (the image holds that one or a newer one).
 *
 * {@link SiteRebuildService} registers a wait per data commit
 * ({@link add}); a sweep every minute (one replica, under the task lock)
 * reads the status on the website branch, one REST call per due wait:
 *
 * - `success` naming the waited data commit, or naming the data
 *   repository's current HEAD (read once per named commit: the builder saw
 *   a newer commit than the data sync): the gates are checked again (still
 *   managed, same target) and the site is redeployed (DATA_CHANGE) and
 *   followed by the deployment verifier;
 * - `failure` naming it: given up (the member's next deploy or data commit
 *   tries again);
 * - anything else (pending, superseded, an older data commit, no status
 *   yet): checked again, every 2 minutes for the first 30, then every 5,
 *   given up after 2 hours;
 * - a token that cannot read commit statuses (401/403): given up, logged.
 *
 * The waits live in the shared cache (one key, read and written under a
 * short distributed lock), so a restart or another replica carries them on.
 * One wait per Work: a newer data commit replaces the older one.
 * `SITE_REBUILD_ON_DATA_CHANGE=false` stops the sweep too.
 */
@Injectable()
export class SiteImageWaitService {
    private readonly logger = new Logger(SiteImageWaitService.name);

    constructor(
        private readonly workRepository: WorkRepository,
        private readonly gitFacade: GitFacadeService,
        private readonly pluginRegistry: PluginRegistryService,
        private readonly deployService: DeployService,
        private readonly deploymentVerifier: DeploymentVerifierService,
        private readonly taskLockService: DistributedTaskLockService,
        @Inject(CACHE_MANAGER) private readonly cache: Cache,
    ) {}

    /** Wait for an image of this Work with `dataSha`; replaces the Work's earlier wait. Throws when it could not be stored. */
    async add(
        wait: Pick<SiteImageWait, 'workId' | 'ownerId' | 'dataSha' | 'branch' | 'target'>,
        now = Date.now(),
    ): Promise<void> {
        await this.update((waits) => {
            waits[wait.workId] = { ...wait, since: now, nextCheckAt: now + FIRST_CHECK_AFTER_MS };
        });
    }

    @Cron(CronExpression.EVERY_MINUTE)
    async sweep(): Promise<void> {
        if ((process.env.SITE_REBUILD_ON_DATA_CHANGE || '').trim().toLowerCase() === 'false') {
            return;
        }
        await this.taskLockService.runExclusive(
            SWEEP_LOCK,
            async () => {
                try {
                    await this.sweepOnce();
                } catch (error: unknown) {
                    // A throw out of a @Cron handler is an unhandled rejection.
                    this.logger.error(
                        `Managed site image wait sweep failed: ${error instanceof Error ? error.message : String(error)}`,
                    );
                }
            },
            {
                ttlMs: 5 * 60 * 1000,
                onLocked: () =>
                    this.logger.debug(
                        'Skipping the managed site image wait sweep: another instance holds the lock',
                    ),
            },
        );
    }

    /** Check every due wait once and store what became of each. */
    async sweepOnce(now = Date.now()): Promise<void> {
        const due = Object.values(await this.read()).filter((w) => w.nextCheckAt <= now);
        if (due.length === 0) return;
        const outcomes: Array<{ before: SiteImageWait; after: SiteImageWait | null }> = [];
        for (const wait of due) {
            outcomes.push({ before: wait, after: await this.check(wait, now) });
        }
        await this.update((waits) => {
            for (const { before, after } of outcomes) {
                const current = waits[before.workId];
                // Replaced by a newer request while this one was checked: keep the newer.
                if (
                    !current ||
                    current.dataSha !== before.dataSha ||
                    current.since !== before.since
                )
                    continue;
                if (after) waits[before.workId] = after;
                else delete waits[before.workId];
            }
        });
    }

    /** What became of one wait: its next state, or `null` when it is over. Never throws. */
    async check(wait: SiteImageWait, now = Date.now()): Promise<SiteImageWait | null> {
        const label = `Work ${wait.workId} (data ${wait.dataSha.slice(0, 12)})`;
        const later: SiteImageWait = {
            ...wait,
            nextCheckAt: now + (now - wait.since < FAST_PHASE_MS ? FAST_EVERY_MS : SLOW_EVERY_MS),
        };
        if (now - wait.since > GIVE_UP_AFTER_MS) {
            this.logger.warn(
                `${label}: no image built with this data within ${GIVE_UP_AFTER_MS / 60000} minutes; ` +
                    `the managed site was not redeployed (its next deploy or data commit tries again).`,
            );
            return null;
        }
        let work: Work | null;
        let status: CommitStatus;
        try {
            work = await this.workRepository.findById(wait.workId);
            if (!work) return null;
            const token = await this.gitFacade.getAccessToken({
                userId: wait.ownerId,
                providerId: work.gitProvider,
                workId: work.id,
            });
            if (!token) {
                this.logger.warn(
                    `${label}: no git token to read the image build status; not redeployed.`,
                );
                return null;
            }
            const github = this.githubPlugin();
            if (typeof github?.getCommitStatus !== 'function') {
                this.logger.warn(
                    `${label}: the loaded GitHub plugin cannot read commit statuses; not redeployed.`,
                );
                return null;
            }
            try {
                status = await github.getCommitStatus(
                    {
                        owner: work.getRepoOwner('website'),
                        repo: work.getWebsiteRepo(),
                        ref: wait.branch,
                        context: SITE_IMAGE_BUILD_CONTEXT,
                    },
                    token,
                );
            } catch (error: unknown) {
                const code = (error as { status?: number })?.status;
                if (code === 401 || code === 403) {
                    this.logger.warn(
                        `${label}: the Work's git token cannot read the website repository's commit statuses ` +
                            `(HTTP ${code}); the managed site is not redeployed after data changes.`,
                    );
                    return null;
                }
                throw error;
            }
        } catch (error: unknown) {
            this.logger.warn(
                `${label}: reading the image build status failed (${error instanceof Error ? error.message : String(error)}); tried again later.`,
            );
            return later;
        }

        const built = status?.description?.match(DATA_NOTE)?.[1];
        if (!status || !built) return later;
        let next = later;
        let dataSha = wait.dataSha;
        let matches = dataSha.startsWith(built);
        if (!matches && status.state === 'success' && wait.headReadFor !== built) {
            // The builder may have seen a newer data commit than the data sync
            // announced so far: an image of the CURRENT head is what we want.
            next = { ...later, headReadFor: built };
            const head = await this.dataHead(work, wait.ownerId);
            if (head && head.startsWith(built)) {
                matches = true;
                dataSha = head;
            }
        }
        if (!matches) return next;
        if (status.state === 'failure') {
            this.logger.warn(
                `${label}: the image build with this data failed (${status.description}); the managed site was not redeployed.`,
            );
            return null;
        }
        if (status.state !== 'success') return next;
        return this.redeploy(work, wait, dataSha, status.description ?? '');
    }

    private async redeploy(
        work: Work,
        wait: SiteImageWait,
        dataSha: string,
        built: string,
    ): Promise<null> {
        const label = `Work ${wait.workId} (data ${dataSha.slice(0, 12)})`;
        try {
            const next = await this.deployService.describeDeploy(work.id, wait.ownerId);
            if (!next.prebuiltImage || next.target !== wait.target) {
                this.logger.log(
                    `${label}: the site no longer deploys where it was waited for; not redeployed.`,
                );
                return null;
            }
            if (dataSha !== wait.dataSha) {
                // The data sync will announce this commit too: one rebuild per commit.
                await this.cache.set(
                    siteRebuildLastRequestedKey(work.id),
                    dataSha,
                    SITE_REBUILD_LAST_REQUESTED_TTL_MS,
                );
            }
            const { dispatched, deploymentId } = await this.deployService.deploy(
                work.id,
                wait.ownerId,
                {
                    triggerSource: DeploymentTriggerSource.DATA_CHANGE,
                },
            );
            if (dispatched) {
                await this.deploymentVerifier.startVerification(
                    work,
                    wait.ownerId,
                    undefined,
                    deploymentId,
                );
            }
            this.logger.log(
                `${label}: image built (${built}); managed site redeployed (deployment ${deploymentId}, ` +
                    `${dispatched ? 'applied' : 'not applied'}).`,
            );
        } catch (error: unknown) {
            // Not tried again: a deploy that failed half way is the member's to look at.
            this.logger.error(
                `${label}: redeploy after the image build failed: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
        return null;
    }

    private async dataHead(work: Work, ownerId: string): Promise<string | null> {
        try {
            const options = { userId: ownerId, providerId: work.gitProvider, workId: work.id };
            const owner = work.getRepoOwner('data');
            const repo = work.getDataRepo();
            const repository = await this.gitFacade.getRepository(owner, repo, options);
            const commit = await this.gitFacade.getLatestCommit(
                owner,
                repo,
                repository?.defaultBranch ?? 'main',
                options,
            );
            return commit?.sha ?? null;
        } catch {
            return null;
        }
    }

    private githubPlugin(): {
        getCommitStatus?: (
            data: { owner: string; repo: string; ref: string; context: string },
            token: string,
        ) => Promise<CommitStatus>;
    } | null {
        const registered = this.pluginRegistry.get('github');
        return registered && registered.state === 'loaded' ? (registered.plugin as never) : null;
    }

    private async read(): Promise<Record<string, SiteImageWait>> {
        const raw = await this.cache.get<string>(WAITS_KEY);
        if (!raw) return {};
        try {
            const parsed = JSON.parse(raw) as Record<string, SiteImageWait>;
            const out: Record<string, SiteImageWait> = {};
            for (const [workId, w] of Object.entries(parsed ?? {})) {
                if (
                    w &&
                    typeof w.dataSha === 'string' &&
                    typeof w.ownerId === 'string' &&
                    typeof w.branch === 'string' &&
                    typeof w.target === 'string' &&
                    typeof w.since === 'number' &&
                    typeof w.nextCheckAt === 'number'
                ) {
                    out[workId] = { ...w, workId };
                }
            }
            return out;
        } catch {
            return {};
        }
    }

    /** Read, change and write the stored waits under a short lock (tried {@link WRITE_TRIES} times). */
    private async update(change: (waits: Record<string, SiteImageWait>) => void): Promise<void> {
        for (let attempt = 0; attempt < WRITE_TRIES; attempt++) {
            const outcome = await this.taskLockService.runExclusive(
                WAITS_WRITE_LOCK,
                async () => {
                    const waits = await this.read();
                    change(waits);
                    await this.cache.set(WAITS_KEY, JSON.stringify(waits), STORE_TTL_MS);
                },
                { ttlMs: 30_000 },
            );
            if (outcome.acquired) return;
            await new Promise((resolve) => setTimeout(resolve, WRITE_PAUSE_MS));
        }
        throw new Error('the managed site image waits stayed locked');
    }
}
