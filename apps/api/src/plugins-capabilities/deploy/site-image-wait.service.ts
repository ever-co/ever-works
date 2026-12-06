import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Like, Repository } from 'typeorm';
import { CACHE_MANAGER, Cache, DistributedTaskLockService } from '@ever-works/agent/cache';
import { WorkRepository } from '@ever-works/agent/database';
import { CacheEntry, DeploymentTriggerSource, type Work } from '@ever-works/agent/entities';
import { GitFacadeService } from '@ever-works/agent/facades';
import { PluginRegistryService } from '@ever-works/agent/plugins';
import { isTemplateSyncRedeployEnabled } from '../../works/tasks/website-template-synced.event';
import { DeployService } from './deploy.service';
import {
    type ImageLabelReader,
    imageDataCommit,
    readSiteImageLabels,
    siteImageRef,
} from './site-image-label';
import {
    SITE_REBUILD_LAST_REQUESTED_TTL_MS,
    isSiteRebuildOnDataChangeEnabled,
    siteRebuildLastRequestedKey,
    workCacheKeyPart,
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

/**
 * One `cache_entries` row per waiting Work, value = the wait (JSON). The key
 * names the Work by a hash of its id, never the id itself: the Work cache
 * invalidation (`deleteUnscopedEntriesLike(workId)`, after many member
 * actions and every generation) deletes every row whose key CONTAINS the id,
 * and would silently drop the wait.
 */
export const SITE_IMAGE_WAIT_KEY_PREFIX = 'site-image-wait:';
export const siteImageWaitKey = (workId: string): string =>
    SITE_IMAGE_WAIT_KEY_PREFIX + workCacheKeyPart(workId);
const SWEEP_LOCK = 'site-rebuild:image-waits:sweep';

/** A build takes minutes and the builder polls every 2: the first look is after 3. */
export const FIRST_CHECK_AFTER_MS = 3 * 60 * 1000;
const FAST_PHASE_MS = 20 * 60 * 1000;
const FAST_EVERY_MS = 2 * 60 * 1000;
const MIDDLE_PHASE_MS = 45 * 60 * 1000;
const MIDDLE_EVERY_MS = 5 * 60 * 1000;
const SLOW_EVERY_MS = 10 * 60 * 1000;
/**
 * No image with the data by then (a long queue, a build that never ends, a
 * site the builder does not rebuild for its data): given up. No earlier
 * "nothing reported" cut-off: a data rebuild posts no status until it ends,
 * so a queued one looks exactly like an unwatched site.
 */
export const GIVE_UP_AFTER_MS = 2 * 60 * 60 * 1000;
/** A row outlives its wait by this much, so a replica that dies mid-sweep leaves nothing behind for long. */
const ROW_TTL_MS = GIVE_UP_AFTER_MS + 60 * 60 * 1000;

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
    /** The builder's data commit (12 hex) for which the data HEAD was already read. */
    headReadFor?: string;
}

/**
 * A managed site waiting for the image of a website commit a template sync
 * left on its production branch: its own rows, under another prefix, so a
 * replica without template waits (during a rolling upgrade) neither reads
 * nor drops them.
 */
export const SITE_TEMPLATE_WAIT_KEY_PREFIX = 'site-template-wait:';
export const siteTemplateWaitKey = (workId: string): string =>
    SITE_TEMPLATE_WAIT_KEY_PREFIX + workCacheKeyPart(workId);
/**
 * Redeploys after template syncs are paced: at most one per sweep, and this
 * long apart (any replica may run the next sweep: the time of the last one is
 * shared through the cache). A template release reaches every managed site
 * within the hour's scheduler run; each redeploy writes the site's build
 * secrets again (about a hundred GitHub REST calls on its owner's token), so
 * at most 20 an hour.
 */
export const TEMPLATE_REDEPLOY_SPACING_MS = 3 * 60 * 1000;
export const TEMPLATE_REDEPLOY_LAST_AT_KEY = 'site-rebuild:template-redeploy:last-at';
/** A template wait whose image is built waits its turn (pacing) this long at most. */
const TEMPLATE_ROW_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * A status older than its wait by more than this is from an earlier build of
 * the same commit (a branch that came back to a commit built before), not
 * from the build the sync's push started.
 */
const STALE_STATUS_MARGIN_MS = 15 * 60 * 1000;

/** One managed site waiting for the image of the website commit a template sync left on its production branch. */
export interface SiteTemplateWait {
    workId: string;
    /** Deploys as the Work's owner, as the rebuild does. */
    ownerId: string;
    /** The production branch head after the sync. */
    websiteSha: string;
    /** The website branch the managed deploy runs (`template.branch`). */
    branch: string;
    /** Where the live site is (`deployTarget`); a site moved since is not redeployed. */
    target: string;
    since: number;
    nextCheckAt: number;
    /** The build of `websiteSha` was superseded by a newer commit: the branch head's build is waited for. */
    followBranch?: boolean;
}

/** Which kinds of wait the sweep handles (each has its own switch). */
export interface SiteImageWaitKinds {
    /** `SITE_REBUILD_ON_DATA_CHANGE` (on unless `false`). */
    data: boolean;
    /** `SITE_REDEPLOY_AFTER_TEMPLATE_SYNC` (off unless `true`). */
    template: boolean;
}

type CommitStatus = { state: string; description: string | null; updatedAt?: string | null } | null;

/** What a check decided: look again later, forget the wait, or redeploy with this data commit. */
export type SiteImageWaitDecision =
    /** `stop`: GitHub rate-limited this read; the sweep checks no other wait this minute. */
    | { action: 'later'; next: SiteImageWait; stop?: boolean }
    | { action: 'drop' }
    | { action: 'redeploy'; dataSha: string; built: string };

/** The same for a template wait: redeploy once the image of the website commit is built. */
export type SiteTemplateWaitDecision =
    | { action: 'later'; next: SiteTemplateWait; stop?: boolean }
    | { action: 'drop' }
    | { action: 'redeploy'; built: string };

/** What a wait may read with: the Work and its git token, or what to do with the wait instead. */
type WorkAccess =
    | { kind: 'ok'; work: Work; token: string }
    /** `message` absent: dropped without a word (the Work is gone). */
    | { kind: 'drop'; message?: string }
    | { kind: 'later'; stop: boolean };

/** One read of the image build status: the status, or what to do with the wait instead. */
type BuildStatusRead =
    | { kind: 'status'; status: CommitStatus }
    | { kind: 'drop'; message: string }
    | { kind: 'later'; stop: boolean };

/**
 * Redeploys a managed (server-side) site once its image has been rebuilt
 * with new data.
 *
 * A managed site runs `ghcr.io/<owner>/<site>:<alias>` pinned by digest, so
 * new data reaches it only through a new image and then a new deploy (which
 * pins the new digest). The image is built in-cluster (k8s-gitops
 * `apps/ci-builds`): its poller watches the site's data repository too
 * (`DATA_REPOSITORY_URL`), builds the site's production branch again when
 * the data moves (one build of a branch at a time), and ends the commit
 * status of every such build ({@link SITE_IMAGE_BUILD_CONTEXT}) with
 * `(data <sha12>)`, the data commit the build started with (the image holds
 * that one or a newer one).
 *
 * {@link SiteRebuildService} registers a wait per data commit ({@link add});
 * a sweep every minute (one replica, under the task lock) first reads the
 * data commit the site's newest image names (label
 * `co.ever.works.data-sha` on `ghcr.io/<owner>/<site>:<alias>`, which the
 * builder sets with the commit its status names; one GHCR token, one manifest
 * and one config blob read, with the token the deploy pulls that image with):
 *
 * - the waited data commit, or the data repository's current HEAD (read once
 *   per named commit): redeployed as below, without reading the status. This
 *   needs no commit status, of which GitHub keeps at most 1000 per commit and
 *   context (a site with that many data-only rebuilds on one site commit gets
 *   no newer one);
 * - another commit: the image is not ready; the status is still read, but
 *   only a `failure` naming the waited commit counts (given up, as below);
 * - no label (an image built before the builder set it, or a builder that
 *   does not), or the image could not be read: the status decides, as below.
 *
 * The status on the website branch, one REST call per due wait:
 *
 * - `success` naming the waited data commit, or naming the data
 *   repository's current HEAD (read once per named commit: the builder saw a
 *   newer commit than the data sync): the wait is claimed (deleted, compare
 *   and delete), then the gates are checked again (still managed, same
 *   target) and the site is redeployed (DATA_CHANGE) and followed by the
 *   deployment verifier. A claimed wait is never redeployed twice, whatever
 *   happens after;
 * - `failure` naming it: given up (the member's next deploy or data commit
 *   tries again); `error` is the builder's "superseded by a newer build":
 *   waited on;
 * - anything else (pending, an older data commit, no status yet): checked
 *   again (every 2 min for 20 min, every 5 until 45, then every 10), given
 *   up after 2 h (about 22 reads; a site the builder does not rebuild for
 *   its data costs that per data commit);
 * - a GitHub rate limit: checked again later, and the sweep stops for this
 *   minute (no read for the other waits); a token that cannot read
 *   commit statuses (401/403), a Work not on GitHub, no token: given up,
 *   logged.
 *
 * Each wait is its own `cache_entries` row, changed only by compare and set
 * (a newer data commit replaces the row; a sweep writes back only the row
 * it read), so replicas and restarts carry the waits on and a database
 * error throws instead of losing them. `SITE_REBUILD_ON_DATA_CHANGE=false`
 * stops the sweep of these waits too.
 *
 * The same holds for a template sync that changed a managed site's website
 * repository (`SITE_REDEPLOY_AFTER_TEMPLATE_SYNC=true`): the in-cluster
 * builder builds the pushed commit like any push, and {@link SiteRebuildService}
 * registers a template wait for it ({@link addTemplateWait}, one row per
 * Work, `site-template-wait:`). The sweep reads that commit's build status:
 * `success` redeploys (TEMPLATE_UPDATE), `failure` gives up, `error`
 * (superseded by a newer commit) waits for the branch head's build instead,
 * anything else is checked again on the same schedule and given up after
 * 2 h without a build. These redeploys are paced
 * ({@link TEMPLATE_REDEPLOY_SPACING_MS}), so a template release does not
 * redeploy every managed site in the same minute.
 */
@Injectable()
export class SiteImageWaitService {
    private readonly logger = new Logger(SiteImageWaitService.name);
    /** Reads an image's labels from its registry (a test seam). */
    readImageLabels: ImageLabelReader = readSiteImageLabels;

    constructor(
        private readonly workRepository: WorkRepository,
        private readonly gitFacade: GitFacadeService,
        private readonly pluginRegistry: PluginRegistryService,
        private readonly deployService: DeployService,
        private readonly deploymentVerifier: DeploymentVerifierService,
        private readonly taskLockService: DistributedTaskLockService,
        @Inject(CACHE_MANAGER) private readonly cache: Cache,
        @InjectRepository(CacheEntry) private readonly rows: Repository<CacheEntry>,
    ) {}

    /** Wait for an image of this Work with `dataSha`; replaces the Work's earlier wait. Throws when it could not be stored. */
    async add(
        wait: Pick<SiteImageWait, 'workId' | 'ownerId' | 'dataSha' | 'branch' | 'target'>,
        now = Date.now(),
    ): Promise<void> {
        const value: SiteImageWait = {
            ...wait,
            since: now,
            nextCheckAt: now + FIRST_CHECK_AFTER_MS,
        };
        await this.rows.upsert(
            {
                key: siteImageWaitKey(wait.workId),
                value: JSON.stringify(value),
                expiresAt: now + ROW_TTL_MS,
            },
            ['key'],
        );
    }

    /**
     * Wait for the image of the website commit a template sync left on the
     * production branch; replaces the Work's earlier template wait. Throws
     * when it could not be stored.
     */
    async addTemplateWait(
        wait: Pick<SiteTemplateWait, 'workId' | 'ownerId' | 'websiteSha' | 'branch' | 'target'>,
        now = Date.now(),
    ): Promise<void> {
        const value: SiteTemplateWait = {
            ...wait,
            since: now,
            nextCheckAt: now + FIRST_CHECK_AFTER_MS,
        };
        await this.rows.upsert(
            {
                key: siteTemplateWaitKey(wait.workId),
                value: JSON.stringify(value),
                expiresAt: now + TEMPLATE_ROW_TTL_MS,
            },
            ['key'],
        );
    }

    /** The kinds of wait whose switch is on now. */
    static enabledKinds(): SiteImageWaitKinds {
        return {
            data: isSiteRebuildOnDataChangeEnabled(),
            template: isTemplateSyncRedeployEnabled(),
        };
    }

    @Cron(CronExpression.EVERY_MINUTE)
    async sweep(): Promise<void> {
        const kinds = SiteImageWaitService.enabledKinds();
        if (!kinds.data && !kinds.template) {
            return;
        }
        await this.taskLockService.runExclusive(
            SWEEP_LOCK,
            async () => {
                try {
                    await this.sweepOnce(Date.now(), kinds);
                } catch (error: unknown) {
                    this.logger.error(
                        `Managed site image wait sweep failed: ${error instanceof Error ? error.message : String(error)}`,
                    );
                }
            },
            {
                ttlMs: 5 * 60 * 1000,
                // A sweep that hangs (a GitHub or cluster call that never
                // answers) must not hold every other wait for a day.
                maxLifetimeMs: 15 * 60 * 1000,
                onLocked: () =>
                    this.logger.debug(
                        'Skipping the managed site image wait sweep: another instance holds the lock',
                    ),
            },
        );
    }

    /**
     * Check every due wait once and store what became of each: the data
     * waits, then (unless GitHub rate-limited a data read) the template waits.
     */
    async sweepOnce(
        now = Date.now(),
        kinds: SiteImageWaitKinds = SiteImageWaitService.enabledKinds(),
    ): Promise<void> {
        const rateLimited = kinds.data ? await this.sweepDataWaits(now) : false;
        if (kinds.template && !rateLimited) await this.sweepTemplateWaits(now);
    }

    /** The data waits; `true` when GitHub rate-limited a read (nothing else is read this minute). */
    private async sweepDataWaits(now: number): Promise<boolean> {
        const stored = await this.rows.find({
            where: { key: Like(`${SITE_IMAGE_WAIT_KEY_PREFIX}%`) },
        });
        for (const row of stored) {
            const wait = SiteImageWaitService.parse(row);
            if (!wait || SiteImageWaitService.expired(row, now)) {
                await this.deleteIfUnchanged(row);
                continue;
            }
            if (wait.nextCheckAt > now) continue;
            const decision = await this.check(wait, now);
            if (decision.action === 'later') {
                await this.updateIfUnchanged(row, decision.next);
                if (decision.stop) return true; // rate-limited: the other waits wait for the next minute
            } else if (decision.action === 'drop') {
                await this.deleteIfUnchanged(row);
            } else if (await this.deleteIfUnchanged(row)) {
                // Claimed: this replica and this sweep alone redeploy it.
                await this.redeploy(wait, decision.dataSha, decision.built);
            }
        }
        return false;
    }

    /**
     * The template waits, paced: nothing is read until
     * {@link TEMPLATE_REDEPLOY_SPACING_MS} passed since the last redeploy
     * after a template sync; then the due waits are checked oldest first, and
     * the first whose image is built is redeployed (the waits after it are
     * checked by a later sweep).
     */
    private async sweepTemplateWaits(now: number): Promise<void> {
        const stored = await this.rows.find({
            where: { key: Like(`${SITE_TEMPLATE_WAIT_KEY_PREFIX}%`) },
        });
        const due: Array<{ row: CacheEntry; wait: SiteTemplateWait }> = [];
        for (const row of stored) {
            const wait = SiteImageWaitService.parseTemplate(row);
            if (!wait || SiteImageWaitService.expired(row, now)) {
                await this.deleteIfUnchanged(row);
                continue;
            }
            if (wait.nextCheckAt <= now) due.push({ row, wait });
        }
        if (due.length === 0) return;
        const lastAt = Number(await this.cache.get<string>(TEMPLATE_REDEPLOY_LAST_AT_KEY));
        if (Number.isFinite(lastAt) && lastAt > 0 && now - lastAt < TEMPLATE_REDEPLOY_SPACING_MS) {
            return;
        }
        due.sort((a, b) => a.wait.since - b.wait.since);
        for (const { row, wait } of due) {
            const decision = await this.checkTemplate(wait, now);
            if (decision.action === 'later') {
                await this.updateIfUnchanged(row, decision.next);
                if (decision.stop) return;
            } else if (decision.action === 'drop') {
                await this.deleteIfUnchanged(row);
            } else if (await this.deleteIfUnchanged(row)) {
                // Claimed, and the pace is taken before the deploy: a deploy
                // that hangs or fails still counts.
                await this.cache.set(
                    TEMPLATE_REDEPLOY_LAST_AT_KEY,
                    String(now),
                    TEMPLATE_REDEPLOY_SPACING_MS,
                );
                await this.redeployManaged(
                    `Work ${wait.workId} (website ${wait.websiteSha.slice(0, 12)})`,
                    wait,
                    DeploymentTriggerSource.TEMPLATE_UPDATE,
                    decision.built,
                );
                return; // one per sweep
            }
        }
    }

    /** Write the wait back when the row still holds what was read (not replaced by a newer request). */
    private async updateIfUnchanged(
        row: CacheEntry,
        next: SiteImageWait | SiteTemplateWait,
    ): Promise<void> {
        await this.rows
            .createQueryBuilder()
            .update(CacheEntry)
            .set({ value: JSON.stringify(next) })
            .where('key = :key', { key: row.key })
            .andWhere('value = :value', { value: row.value })
            .execute();
    }

    private static expired(row: CacheEntry, now: number): boolean {
        return row.expiresAt !== null && Number(row.expiresAt) < now;
    }

    /** Delete the row when it still holds what was read (not replaced by a newer request); `true` when deleted. */
    private async deleteIfUnchanged(row: CacheEntry): Promise<boolean> {
        const result = await this.rows
            .createQueryBuilder()
            .delete()
            .from(CacheEntry)
            .where('key = :key', { key: row.key })
            .andWhere('value = :value', { value: row.value })
            .execute();
        return (result.affected ?? 0) > 0;
    }

    /** What one wait comes to now. Never throws. */
    async check(wait: SiteImageWait, now = Date.now()): Promise<SiteImageWaitDecision> {
        const label = `Work ${wait.workId} (data ${wait.dataSha.slice(0, 12)})`;
        const age = now - wait.since;
        const later = (
            extra: Partial<SiteImageWait> = {},
            stop = false,
        ): SiteImageWaitDecision => ({
            action: 'later',
            stop,
            next: {
                ...wait,
                ...extra,
                nextCheckAt: now + SiteImageWaitService.checkEvery(age),
            },
        });
        const drop = (message: string, level: 'warn' | 'log' = 'warn'): SiteImageWaitDecision => {
            this.logger[level](`${label}: ${message}`);
            return { action: 'drop' };
        };
        if (age > GIVE_UP_AFTER_MS) {
            return drop(
                `no image built with this data within ${GIVE_UP_AFTER_MS / 60000} minutes; the managed site ` +
                    `was not redeployed (its next deploy or data commit tries again).`,
            );
        }
        const access = await this.workAccess(wait, label);
        if (access.kind === 'drop')
            return access.message ? drop(access.message) : { action: 'drop' };
        if (access.kind === 'later') return later({}, access.stop);
        const { work, token } = access;

        let extra: Partial<SiteImageWait> = {};
        const image = await this.imageData(work, wait, token);
        if (image) {
            const named = `${image.ref} labelled with data ${image.dataSha.slice(0, 12)}`;
            if (image.dataSha === wait.dataSha) {
                return { action: 'redeploy', dataSha: image.dataSha, built: named };
            }
            const short = image.dataSha.slice(0, 12);
            if (wait.headReadFor !== short) {
                // A newer data commit than the sync announced is just as good,
                // when it is the data repository's current HEAD.
                const head = await this.dataHead(work, wait.ownerId);
                if (head) {
                    extra = { headReadFor: short };
                    if (head === image.dataSha) {
                        return { action: 'redeploy', dataSha: head, built: named };
                    }
                }
            }
        }

        const read = await this.readBuildStatus(work, token, wait.branch, label, 'data changes');
        if (read.kind === 'drop') return drop(read.message);
        if (read.kind === 'later') return later(extra, read.stop);
        const { status } = read;

        const built = status?.description?.match(DATA_NOTE)?.[1];
        if (!status || !built) return later(extra);
        if (image) {
            // The image names the data it holds, and it is not the waited
            // data: only a failed build of the waited data ends the wait.
            if (status.state === 'failure' && wait.dataSha.startsWith(built)) {
                return drop(
                    `the image build with this data failed (${status.description}); the managed site was not redeployed.`,
                );
            }
            return later(extra);
        }
        let dataSha = wait.dataSha;
        let matches = dataSha.startsWith(built);
        if (!matches && status.state === 'success' && wait.headReadFor !== built) {
            // The builder may have seen a newer data commit than the data sync
            // announced so far: an image of the CURRENT head is what we want.
            const head = await this.dataHead(work, wait.ownerId);
            if (head) {
                extra = { ...extra, headReadFor: built };
                if (head.startsWith(built)) {
                    matches = true;
                    dataSha = head;
                }
            }
        }
        if (!matches) return later(extra);
        if (status.state === 'failure') {
            return drop(
                `the image build with this data failed (${status.description}); the managed site was not redeployed.`,
            );
        }
        // `error` = superseded by a newer build of the branch; `pending` = building.
        if (status.state !== 'success') return later(extra);
        return { action: 'redeploy', dataSha, built: status.description ?? '' };
    }

    /**
     * What one template wait comes to now: the build status of the website
     * commit the sync left (or, once that build was superseded, of the
     * branch head). Never throws.
     */
    async checkTemplate(
        wait: SiteTemplateWait,
        now = Date.now(),
    ): Promise<SiteTemplateWaitDecision> {
        const label = `Work ${wait.workId} (website ${wait.websiteSha.slice(0, 12)})`;
        const age = now - wait.since;
        const later = (
            extra: Partial<SiteTemplateWait> = {},
            stop = false,
        ): SiteTemplateWaitDecision => ({
            action: 'later',
            stop,
            next: { ...wait, ...extra, nextCheckAt: now + SiteImageWaitService.checkEvery(age) },
        });
        const drop = (message: string): SiteTemplateWaitDecision => {
            this.logger.warn(`${label}: ${message}`);
            return { action: 'drop' };
        };
        const ref = wait.followBranch ? wait.branch : wait.websiteSha;
        const access = await this.workAccess(wait, label);
        if (access.kind === 'drop')
            return access.message ? drop(access.message) : { action: 'drop' };
        if (access.kind === 'later') return later({}, access.stop);
        const read = await this.readBuildStatus(
            access.work,
            access.token,
            ref,
            label,
            'template updates',
        );
        if (read.kind === 'drop') return drop(read.message);
        if (read.kind === 'later') return later({}, read.stop);
        // A status from before this wait is from an earlier build of the same
        // commit: not the image of this sync. GitHub always sends a status's
        // `updated_at`; one without a readable time is taken as current, so a
        // missing or malformed time never leaves the site waiting to the 2 h
        // give-up.
        const updatedMs = Date.parse(read.status?.updatedAt ?? '');
        const stale = Number.isFinite(updatedMs) && updatedMs < wait.since - STALE_STATUS_MARGIN_MS;
        const status = stale ? null : read.status;
        if (status?.state === 'success') {
            return { action: 'redeploy', built: status.description ?? '' };
        }
        if (status?.state === 'failure') {
            return drop(
                `the image build of this website commit failed (${status.description}); the managed site was ` +
                    `not redeployed (its next deploy or template update tries again).`,
            );
        }
        if (age > GIVE_UP_AFTER_MS) {
            return drop(
                `no image built from this website commit within ${GIVE_UP_AFTER_MS / 60000} minutes; the ` +
                    `managed site was not redeployed (its next deploy or template update tries again).`,
            );
        }
        // `error` = superseded by a newer commit of the branch: the site needs
        // the image of the newest one, so its build is waited for instead.
        if (status?.state === 'error' && !wait.followBranch) {
            return later({ followBranch: true });
        }
        return later(); // pending, no status yet, or one from an earlier build
    }

    /**
     * The Work and its git token, which every read of a wait needs. Never
     * throws: a failed lookup is "later", a Work that is gone, not on GitHub
     * or without a token is "drop".
     */
    private async workAccess(
        wait: { workId: string; ownerId: string },
        label: string,
    ): Promise<WorkAccess> {
        try {
            const work = await this.workRepository.findById(wait.workId);
            if (!work) return { kind: 'drop' };
            if (work.gitProvider && work.gitProvider !== 'github') {
                return {
                    kind: 'drop',
                    message: `its git provider is not GitHub; the image build status cannot be read.`,
                };
            }
            const token = await this.gitFacade.getAccessToken({
                userId: wait.ownerId,
                providerId: work.gitProvider,
                workId: work.id,
            });
            if (!token) {
                return {
                    kind: 'drop',
                    message: `no git token to read the image build status; not redeployed.`,
                };
            }
            return { kind: 'ok', work, token };
        } catch (error: unknown) {
            this.logger.warn(
                `${label}: reading the image build status failed (${
                    error instanceof Error ? error.message : String(error)
                }); tried again later.`,
            );
            return { kind: 'later', stop: false };
        }
    }

    /**
     * One read of the image build status on `ref` of the Work's website
     * repository, with the Work's git token. Never throws: a failed read is
     * "later" (a rate limit stops the sweep for this minute), a token that
     * cannot read statuses is "drop".
     */
    private async readBuildStatus(
        work: Work,
        token: string,
        ref: string,
        label: string,
        notRedeployedAfter: 'data changes' | 'template updates',
    ): Promise<BuildStatusRead> {
        try {
            const github = this.githubPlugin();
            if (typeof github?.getCommitStatus !== 'function') {
                return {
                    kind: 'drop',
                    message: `the loaded GitHub plugin cannot read commit statuses; not redeployed.`,
                };
            }
            try {
                const status = await github.getCommitStatus(
                    {
                        owner: work.getRepoOwner('website'),
                        repo: work.getWebsiteRepo(),
                        ref,
                        context: SITE_IMAGE_BUILD_CONTEXT,
                    },
                    token,
                );
                return { kind: 'status', status };
            } catch (error: unknown) {
                const code = (error as { status?: number })?.status;
                if (SiteImageWaitService.isRateLimit(error)) {
                    this.logger.warn(
                        `${label}: GitHub rate limit on the image build status read; tried again later.`,
                    );
                    return { kind: 'later', stop: true };
                }
                if (code === 401 || code === 403) {
                    return {
                        kind: 'drop',
                        message:
                            `the Work's git token cannot read the website repository's commit statuses (HTTP ${code}); ` +
                            `the managed site is not redeployed after ${notRedeployedAfter}.`,
                    };
                }
                throw error;
            }
        } catch (error: unknown) {
            this.logger.warn(
                `${label}: reading the image build status failed (${
                    error instanceof Error ? error.message : String(error)
                }); tried again later.`,
            );
            return { kind: 'later', stop: false };
        }
    }

    /**
     * The data commit the site's newest image names (`co.ever.works.data-sha`
     * on the tag the deploy runs), read from GHCR with the credential the
     * deploy pulls that image with (`resolveGhcrReadToken`: no other token,
     * no new scope), else anonymously. `null` when the image names none or
     * could not be read: the status decides then. Never throws.
     */
    private async imageData(
        work: Work,
        wait: SiteImageWait,
        gitToken: string,
    ): Promise<{ ref: string; dataSha: string } | null> {
        try {
            const owner = work.getRepoOwner('website');
            const ref = siteImageRef(owner, work.getWebsiteRepo(), wait.branch);
            const password = await this.deployService.resolveGhcrReadToken(
                work,
                wait.ownerId,
                gitToken,
            );
            const dataSha = imageDataCommit(
                await this.readImageLabels(
                    ref,
                    password ? { username: owner, password } : undefined,
                ),
            );
            return dataSha ? { ref, dataSha } : null;
        } catch (error: unknown) {
            this.logger.debug(
                `Work ${wait.workId}: the image labels could not be read (${
                    error instanceof Error ? error.message : String(error)
                }); the build status decides.`,
            );
            return null;
        }
    }

    /** Every 2 min for 20 min, every 5 until 45, then every 10. */
    private static checkEvery(age: number): number {
        return age < FAST_PHASE_MS
            ? FAST_EVERY_MS
            : age < MIDDLE_PHASE_MS
              ? MIDDLE_EVERY_MS
              : SLOW_EVERY_MS;
    }

    private async redeploy(wait: SiteImageWait, dataSha: string, built: string): Promise<void> {
        await this.redeployManaged(
            `Work ${wait.workId} (data ${dataSha.slice(0, 12)})`,
            wait,
            DeploymentTriggerSource.DATA_CHANGE,
            built,
            async (work) => {
                if (dataSha !== wait.dataSha) {
                    // The data sync will announce this commit too: one rebuild per commit.
                    await this.cache.set(
                        siteRebuildLastRequestedKey(work.id),
                        dataSha,
                        SITE_REBUILD_LAST_REQUESTED_TTL_MS,
                    );
                }
            },
        );
    }

    /**
     * Redeploy a claimed wait's managed site, unless it no longer deploys
     * where it was waited for, and follow the deployment. Never throws, and
     * never tried again: a deploy that failed half way is the member's to
     * look at.
     */
    private async redeployManaged(
        label: string,
        wait: { workId: string; ownerId: string; target: string },
        triggerSource: DeploymentTriggerSource,
        built: string,
        beforeDeploy?: (work: Work) => Promise<void>,
    ): Promise<void> {
        try {
            const work = await this.workRepository.findById(wait.workId);
            if (!work) {
                this.logger.log(`${label}: the Work is gone; not redeployed.`);
                return;
            }
            const next = await this.deployService.describeDeploy(work.id, wait.ownerId);
            if (!next.prebuiltImage || next.target !== wait.target) {
                this.logger.log(
                    `${label}: the site no longer deploys where it was waited for; not redeployed.`,
                );
                return;
            }
            await beforeDeploy?.(work);
            const { dispatched, deploymentId } = await this.deployService.deploy(
                work.id,
                wait.ownerId,
                { triggerSource },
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
            this.logger.error(
                `${label}: redeploy after the image build failed: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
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

    /** GitHub answers its rate limits with 403 (primary and secondary) or 429: those are "later", not "no access". */
    private static isRateLimit(error: unknown): boolean {
        const err = error as {
            status?: number;
            message?: unknown;
            response?: { headers?: Record<string, string | undefined> };
        };
        if (err?.status === 429) return true;
        const headers = err?.response?.headers ?? {};
        return (
            headers['x-ratelimit-remaining'] === '0' ||
            headers['retry-after'] !== undefined ||
            /rate limit/i.test(String(err?.message ?? ''))
        );
    }

    private static parse(row: CacheEntry): SiteImageWait | null {
        try {
            const w = JSON.parse(row.value) as SiteImageWait;
            if (
                w &&
                typeof w.dataSha === 'string' &&
                typeof w.ownerId === 'string' &&
                typeof w.branch === 'string' &&
                typeof w.target === 'string' &&
                typeof w.since === 'number' &&
                typeof w.nextCheckAt === 'number' &&
                typeof w.workId === 'string' &&
                row.key === siteImageWaitKey(w.workId)
            ) {
                return w;
            }
        } catch {
            // not ours to read: dropped
        }
        return null;
    }

    private static parseTemplate(row: CacheEntry): SiteTemplateWait | null {
        try {
            const w = JSON.parse(row.value) as SiteTemplateWait;
            if (
                w &&
                typeof w.websiteSha === 'string' &&
                typeof w.ownerId === 'string' &&
                typeof w.branch === 'string' &&
                typeof w.target === 'string' &&
                typeof w.since === 'number' &&
                typeof w.nextCheckAt === 'number' &&
                typeof w.workId === 'string' &&
                row.key === siteTemplateWaitKey(w.workId)
            ) {
                return w;
            }
        } catch {
            // not ours to read: dropped
        }
        return null;
    }
}
