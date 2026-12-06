import { Inject, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { CACHE_MANAGER, Cache, DistributedTaskLockService } from '@ever-works/agent/cache';
import { WorkDeploymentRepository, WorkRepository } from '@ever-works/agent/database';
import {
    DeploymentEnvironment,
    DeploymentTriggerSource,
    GenerateStatusType,
    type Work,
} from '@ever-works/agent/entities';
import { WorkGenerationCompletedEvent } from '@ever-works/agent/events';
import { GitFacadeService } from '@ever-works/agent/facades';
import {
    WebsiteTemplateResolverService,
    isSiteContentProfile,
    isWebTemplate,
    resolveGenerationProfile,
} from '@ever-works/agent/generators';
import { DataRepositoryChangedEvent } from '../../data-sync/data-repository-changed.event';
import {
    WebsiteTemplateSyncedEvent,
    isTemplateSyncRedeployEnabled,
} from '../../works/tasks/website-template-synced.event';
import { DeployService } from './deploy.service';
import {
    CUSTOM_KUBECONFIG_TARGET,
    isCustomClusterTarget,
    isSameDeployTarget,
} from './deploy-target';
import { SiteImageWaitService } from './site-image-wait.service';
import {
    SITE_REBUILD_ENV,
    SITE_REBUILD_LAST_REQUESTED_TTL_MS,
    isSiteRebuildOnDataChangeEnabled,
    legacySiteRebuildLastRequestedKey,
    siteRebuildLastRequestedKey,
    siteRebuildLastWebsiteShaKey,
    siteRebuildTargetUnknownLoggedKey,
} from './site-rebuild.keys';
import { DeploymentVerifierService } from './tasks/deployment-verifier.service';

/** What started a rebuild request. */
export type SiteRebuildReason = 'generation' | 'data-change';

export type SiteRebuildSkipReason =
    | 'disabled'
    | 'work-not-found'
    | 'not-a-content-kind'
    | 'not-web-template'
    | 'generation-not-finished'
    | 'never-deployed'
    | 'provider-changed'
    | 'target-changed'
    | 'target-unknown'
    | 'no-data-commit'
    | 'already-requested'
    | 'in-progress'
    | 'failed';

export type SiteRebuildOutcome =
    | { status: 'requested'; dataSha: string; deploymentId: string; dispatched: boolean }
    /** A managed site: redeployed by {@link SiteImageWaitService} once its image is rebuilt with this data. */
    | { status: 'awaiting-image'; dataSha: string }
    | { status: 'skipped'; reason: SiteRebuildSkipReason };

/** Why a live site is not rebuilt or redeployed automatically (the checks both triggers share). */
type LiveSiteSkipReason =
    'never-deployed' | 'provider-changed' | 'target-unknown' | 'target-changed';

export type TemplateSyncRedeploySkipReason =
    | 'disabled'
    | 'website-unchanged'
    | 'work-not-found'
    | 'not-production-branch'
    | LiveSiteSkipReason
    | 'not-managed'
    | 'already-requested'
    | 'failed';

export type TemplateSyncRedeployOutcome =
    /** Redeployed by {@link SiteImageWaitService} once the image of this website commit is built. */
    | { status: 'awaiting-image'; websiteSha: string }
    | { status: 'skipped'; reason: TemplateSyncRedeploySkipReason };

/** Kill switch: `SITE_REBUILD_ON_DATA_CHANGE=false` turns automatic rebuilds off. */
export { SITE_REBUILD_ENV };
/** One rebuild request per data commit: the last commit a rebuild was requested for. */
const LAST_REQUESTED_KEY = siteRebuildLastRequestedKey;
/** The live deployment whose unknown target was last logged (logged once per row). */
const TARGET_UNKNOWN_LOGGED_KEY = siteRebuildTargetUnknownLoggedKey;
const LAST_REQUESTED_TTL_MS = SITE_REBUILD_LAST_REQUESTED_TTL_MS;
const LOCK_TTL_MS = 5 * 60 * 1000;

/**
 * Rebuilds a site whose BUILD reads its data repository, after the data
 * changed.
 *
 * The `web` template reads its copy, posts and pages from the data
 * repository while it builds (all its pages are static), so new data reaches
 * the site only through a new build. Until now the only thing that started
 * one was the website renderer's push to the website repository after a
 * generation; a data pull request that merges, or a commit the member makes
 * to the data repository, started nothing. This asks for the build itself:
 *
 * - after a generation of a content-kind Work completes
 *   ({@link WorkGenerationCompletedEvent}, fired by both runtimes), and
 * - when the data sync sees the data repository's default branch at a new
 *   commit ({@link DataRepositoryChangedEvent}: a merged data pull request,
 *   a member's commit, a generation's own push).
 *
 * It redeploys through {@link DeployService.deploy}, which pushes the site's
 * build credentials again and runs the provider's workflow in the website
 * repository; that workflow builds the site from the data repository. A
 * managed site is redeployed later, once its image is rebuilt (below).
 *
 * It does nothing (and says why) unless all of these hold:
 *
 * - the Work is a content kind (blog, website, knowledge base, landing page)
 *   on the `web` template: other templates read their data at run time;
 * - its production site is live: it has a `READY` production deployment
 *   made with the provider its next deploy would use, to the same target
 *   (`deployTarget`: which cluster or account), so a member who never
 *   deployed (or just switched provider, or moved the site from the managed
 *   tier to their own cluster, or from one of their clusters to another) is
 *   never deployed for. A live deployment written before targets were
 *   recorded has none: on a provider with more than one place (k8s
 *   clusters, Cloudflare accounts) such a site waits for its member's next
 *   deploy, which records one. So does one on the member's own cluster
 *   without a cluster fingerprint (`deploy-target.ts`);
 * - a managed (server-side) site applies an image that is already built
 *   (digest-pinned), so a redeploy alone cannot bring new data: for such a
 *   site this registers a wait instead ({@link SiteImageWaitService}): the
 *   in-cluster builder rebuilds its image when the data repository moves,
 *   and the site is redeployed once that build reports the data commit;
 * - this data commit was not handled already: the generation and the data
 *   sync that follows it ask for one build, not two. While the renderer
 *   still runs, a provider that also builds on a website push may build once
 *   more after a generation; that goes away with the renderer.
 *
 * It deploys as the Work's owner, as the Deploy button does for every member.
 * Never throws: a failed request is logged, and that data commit counts as
 * handled (the next data commit tries again; a broken site is not redeployed
 * on every sync). `SITE_REBUILD_ON_DATA_CHANGE=false` turns it off.
 *
 * A managed site is also left behind by a website template release: the
 * hourly template sync pushes the new template to its website repository,
 * the in-cluster builder builds a new image from it, and the site keeps the
 * digest of its last deploy. With `SITE_REDEPLOY_AFTER_TEMPLATE_SYNC=true`
 * (off by default), a sync that moved the production branch
 * ({@link WebsiteTemplateSyncedEvent}) of a live managed site, any template
 * and kind, registers a template wait ({@link SiteImageWaitService}): the site
 * is redeployed once the image of that website commit is built, paced so a
 * template release does not redeploy every site at once. One request per
 * website commit. Other sites need nothing: their provider builds on the
 * push itself.
 */
@Injectable()
export class SiteRebuildService {
    private readonly logger = new Logger(SiteRebuildService.name);

    constructor(
        private readonly workRepository: WorkRepository,
        private readonly deploymentRepository: WorkDeploymentRepository,
        private readonly websiteTemplateResolver: WebsiteTemplateResolverService,
        private readonly gitFacade: GitFacadeService,
        private readonly deployService: DeployService,
        private readonly deploymentVerifier: DeploymentVerifierService,
        private readonly taskLockService: DistributedTaskLockService,
        @Inject(CACHE_MANAGER) private readonly cache: Cache,
        private readonly imageWait: SiteImageWaitService,
    ) {}

    @OnEvent(WorkGenerationCompletedEvent.EVENT_NAME, { async: true })
    async onGenerationCompleted(event: WorkGenerationCompletedEvent): Promise<void> {
        const workId = event?.work?.id;
        if (workId) await this.requestRebuild(workId, 'generation');
    }

    @OnEvent(DataRepositoryChangedEvent.EVENT_NAME, { async: true })
    async onDataRepositoryChanged(event: DataRepositoryChangedEvent): Promise<void> {
        if (event?.workId) await this.requestRebuild(event.workId, 'data-change', event.headSha);
    }

    @OnEvent(WebsiteTemplateSyncedEvent.EVENT_NAME, { async: true })
    async onWebsiteTemplateSynced(event: WebsiteTemplateSyncedEvent): Promise<void> {
        if (event?.workId) await this.requestRedeployAfterTemplateSync(event);
    }

    /**
     * Redeploy a live managed site once the image of the website commit a
     * template sync left on its production branch is built. Never throws.
     */
    async requestRedeployAfterTemplateSync(
        sync: Pick<WebsiteTemplateSyncedEvent, 'workId' | 'branch' | 'headBefore' | 'headAfter'>,
    ): Promise<TemplateSyncRedeployOutcome> {
        try {
            const outcome = await this.decideTemplateRedeploy(sync);
            if (outcome.status === 'awaiting-image') {
                this.logger.log(
                    `Site redeploy for work ${sync.workId} after a template update: managed site, redeployed ` +
                        `once the image of website commit ${outcome.websiteSha.slice(0, 12)} is built`,
                );
            } else if (outcome.reason !== 'disabled' && outcome.reason !== 'not-managed') {
                this.logger.debug(
                    `Site redeploy for work ${sync.workId} after a template update skipped: ${outcome.reason}`,
                );
            }
            return outcome;
        } catch (error: unknown) {
            this.logger.error(
                `Site redeploy for work ${sync.workId} after a template update failed: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
            return { status: 'skipped', reason: 'failed' };
        }
    }

    /**
     * Rebuild the Work's site if its data moved past what the site was built
     * from. `headSha`, when the caller knows the data repository's HEAD, lets
     * a repeat of an already handled commit stop before any other read (the
     * data sync announces a landing page's HEAD on every poll).
     */
    async requestRebuild(
        workId: string,
        reason: SiteRebuildReason,
        headSha?: string,
    ): Promise<SiteRebuildOutcome> {
        try {
            const outcome = await this.decideAndRebuild(workId, reason, headSha);
            if (outcome.status === 'requested') {
                this.logger.log(
                    `Site rebuild requested for work ${workId} after a ${reason} (data ${outcome.dataSha.slice(0, 12)}, ` +
                        `deployment ${outcome.deploymentId}, ${outcome.dispatched ? 'dispatched' : 'not dispatched'})`,
                );
            } else if (outcome.status === 'awaiting-image') {
                this.logger.log(
                    `Site rebuild for work ${workId} after a ${reason}: managed site, redeployed once its image is ` +
                        `built with data ${outcome.dataSha.slice(0, 12)}`,
                );
            } else if (
                outcome.reason !== 'not-a-content-kind' &&
                outcome.reason !== 'not-web-template'
            ) {
                this.logger.debug(
                    `Site rebuild for work ${workId} (${reason}) skipped: ${outcome.reason}`,
                );
            }
            return outcome;
        } catch (error: unknown) {
            this.logger.error(
                `Site rebuild for work ${workId} (${reason}) failed: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
            return { status: 'skipped', reason: 'failed' };
        }
    }

    private async decideAndRebuild(
        workId: string,
        reason: SiteRebuildReason,
        headSha?: string,
    ): Promise<SiteRebuildOutcome> {
        if (!isSiteRebuildOnDataChangeEnabled()) {
            return { status: 'skipped', reason: 'disabled' };
        }
        if (headSha && (await this.lastRequested(workId)) === headSha) {
            return { status: 'skipped', reason: 'already-requested' };
        }
        const work = await this.workRepository.findById(workId);
        if (!work) {
            return { status: 'skipped', reason: 'work-not-found' };
        }
        if (!isSiteContentProfile(resolveGenerationProfile(work.kind))) {
            return { status: 'skipped', reason: 'not-a-content-kind' };
        }
        const template = await this.websiteTemplateResolver.resolveForWork(work);
        if (!isWebTemplate(template)) {
            return { status: 'skipped', reason: 'not-web-template' };
        }
        // A failed or cancelled run is not built on its own account (what it
        // pushed to the default branch is built by the data sync's request).
        if (
            reason === 'generation' &&
            work.generateStatus?.status !== GenerateStatusType.GENERATED
        ) {
            return { status: 'skipped', reason: 'generation-not-finished' };
        }
        const ownerId = work.user?.id ?? work.userId;
        const live = await this.checkLiveSite(work, ownerId);
        if ('skip' in live) {
            return { status: 'skipped', reason: live.skip };
        }
        const next = live.next;

        // A managed site's next deploy applies a prebuilt image: it waits for
        // the in-cluster rebuild with this data, then redeploys.
        const managed = next.prebuiltImage
            ? { branch: template.branch, target: next.target }
            : null;
        const lock = await this.taskLockService.runExclusive(
            `site-rebuild:${work.id}`,
            () => this.rebuildIfDataMoved(work, ownerId, managed),
            { ttlMs: LOCK_TTL_MS },
        );
        return lock.acquired
            ? (lock.result as SiteRebuildOutcome)
            : { status: 'skipped', reason: 'in-progress' };
    }

    /**
     * The checks both triggers share: the Work's production site is live (a
     * `READY` production deployment), made with the provider and to the
     * target its next deploy would use. Answers why not, or that next deploy.
     */
    private async checkLiveSite(
        work: Work,
        ownerId: string,
    ): Promise<
        | { skip: LiveSiteSkipReason }
        | { next: Awaited<ReturnType<DeployService['describeDeploy']>> }
    > {
        const live = await this.deploymentRepository.findLatestReadyForWorks(
            [work.id],
            DeploymentEnvironment.PRODUCTION,
        );
        const lastLive = live.get(work.id);
        if (!lastLive) {
            // Not recorded: a first deploy may be building right now from
            // older data, and this commit must still be built after it.
            return { skip: 'never-deployed' };
        }
        const next = await this.deployService.describeDeploy(work.id, ownerId);
        if (lastLive.provider && lastLive.provider !== next.pluginId) {
            // Not recorded either: the first deploy on the new provider may be
            // building right now from older data.
            return { skip: 'provider-changed' };
        }
        // The provider alone (`k8s` for every cluster) does not say where the
        // site went: compare the target too. Neither skip is recorded, for the
        // provider-changed reason: the member's first deploy to the new (or
        // first recorded) target may be building right now from older data.
        // A managed site goes through the same checks.
        const liveTarget = lastLive.deployTarget || null;
        if (!liveTarget && next.target !== next.pluginId) {
            // A row from before targets were recorded, for a provider with
            // more than one place (k8s clusters, Cloudflare accounts). For a
            // provider whose target is its plugin id (Vercel), the provider
            // check above already said all a target would.
            await this.logTargetUnknownOnce(work.id, lastLive.id);
            return { skip: 'target-unknown' };
        }
        // A live row that matches the unkeyed fingerprint of the cluster the
        // next deploy uses names that cluster, even when the next target is
        // bare (no key to fingerprint with): `isSameDeployTarget` below
        // rebuilds it.
        const matchesLegacy = !!next.legacyTarget && liveTarget === next.legacyTarget;
        if (
            !matchesLegacy &&
            isCustomClusterTarget(liveTarget) &&
            isCustomClusterTarget(next.target) &&
            (liveTarget === CUSTOM_KUBECONFIG_TARGET || next.target === CUSTOM_KUBECONFIG_TARGET)
        ) {
            // The member's own cluster, on a side without a fingerprint (a
            // row from before fingerprints, or a kubeconfig that gives none):
            // which of their clusters it is cannot be compared.
            await this.logTargetUnknownOnce(work.id, lastLive.id, 'no-cluster-fingerprint');
            return { skip: 'target-unknown' };
        }
        // A row written before cluster fingerprints were keyed still matches
        // its cluster (`next.legacyTarget`).
        if (liveTarget && !isSameDeployTarget(liveTarget, next)) {
            return { skip: 'target-changed' };
        }
        return { next };
    }

    private async decideTemplateRedeploy(
        sync: Pick<WebsiteTemplateSyncedEvent, 'workId' | 'branch' | 'headBefore' | 'headAfter'>,
    ): Promise<TemplateSyncRedeployOutcome> {
        if (!isTemplateSyncRedeployEnabled()) {
            return { status: 'skipped', reason: 'disabled' };
        }
        if (!sync.headAfter || sync.headAfter === sync.headBefore) {
            return { status: 'skipped', reason: 'website-unchanged' };
        }
        const work = await this.workRepository.findById(sync.workId);
        if (!work) {
            return { status: 'skipped', reason: 'work-not-found' };
        }
        const template = await this.websiteTemplateResolver.resolveForWork(work);
        if (sync.branch !== template.branch) {
            // Not the branch the managed deploy runs (and builds `:prod` from).
            return { status: 'skipped', reason: 'not-production-branch' };
        }
        const ownerId = work.user?.id ?? work.userId;
        const live = await this.checkLiveSite(work, ownerId);
        if ('skip' in live) {
            return { status: 'skipped', reason: live.skip };
        }
        if (!live.next.prebuiltImage) {
            // Its provider builds the site from the pushed website itself.
            return { status: 'skipped', reason: 'not-managed' };
        }
        // No per-Work lock: this path writes only its own row and key, and
        // the scheduler syncs one Work at a time (a lock held by a data
        // rebuild would drop this one request for good).
        const lastKey = siteRebuildLastWebsiteShaKey(work.id);
        if ((await this.cache.get<string>(lastKey)) === sync.headAfter) {
            return { status: 'skipped', reason: 'already-requested' };
        }
        // Stored first, then claimed: a wait that could not be stored leaves
        // the commit unclaimed.
        await this.imageWait.addTemplateWait({
            workId: work.id,
            ownerId,
            websiteSha: sync.headAfter,
            branch: template.branch,
            target: live.next.target,
        });
        await this.cache.set(lastKey, sync.headAfter, LAST_REQUESTED_TTL_MS);
        return { status: 'awaiting-image', websiteSha: sync.headAfter };
    }

    /**
     * The data commit a rebuild was last requested for. An entry written under
     * the raw Work id (before the key was hashed) is honoured once and moved to
     * the hashed key, so an upgrade does not rebuild every live site again.
     */
    private async lastRequested(workId: string): Promise<string | undefined> {
        const current = await this.cache.get<string>(LAST_REQUESTED_KEY(workId));
        if (current) return current;
        const legacyKey = legacySiteRebuildLastRequestedKey(workId);
        const legacy = await this.cache.get<string>(legacyKey);
        if (!legacy) return undefined;
        await this.cache.set(LAST_REQUESTED_KEY(workId), legacy, LAST_REQUESTED_TTL_MS);
        await this.cache.del(legacyKey);
        return legacy;
    }

    /**
     * Say once per live deployment (not on every data-sync poll) that its
     * target is unknown, so the site waits for its member's next deploy.
     */
    private async logTargetUnknownOnce(
        workId: string,
        deploymentId: string,
        why: 'no-target' | 'no-cluster-fingerprint' = 'no-target',
    ): Promise<void> {
        const key = TARGET_UNKNOWN_LOGGED_KEY(workId);
        if ((await this.cache.get<string>(key)) === deploymentId) return;
        await this.cache.set(key, deploymentId, LAST_REQUESTED_TTL_MS);
        this.logger.log(
            why === 'no-target'
                ? `Work ${workId}: its live deployment ${deploymentId} predates recorded deploy targets, so ` +
                      `where it went is unknown; no automatic rebuild until its next deploy records one.`
                : `Work ${workId}: its live deployment ${deploymentId} or its next deploy is on the member's ` +
                      `own cluster without a cluster fingerprint, so whether it is the same cluster is ` +
                      `unknown; no automatic rebuild until a deploy records one.`,
        );
    }

    private async rebuildIfDataMoved(
        work: Work,
        ownerId: string,
        managed: { branch: string; target: string } | null,
    ): Promise<SiteRebuildOutcome> {
        const gitOptions = { userId: ownerId, providerId: work.gitProvider, workId: work.id };
        const dataOwner = work.getRepoOwner('data');
        const dataRepo = work.getDataRepo();
        const dataRepository = await this.gitFacade.getRepository(dataOwner, dataRepo, gitOptions);
        const data = await this.gitFacade.getLatestCommit(
            dataOwner,
            dataRepo,
            dataRepository?.defaultBranch ?? 'main',
            gitOptions,
        );
        if (!data?.sha) {
            return { status: 'skipped', reason: 'no-data-commit' };
        }
        const lastKey = LAST_REQUESTED_KEY(work.id);
        if ((await this.lastRequested(work.id)) === data.sha) {
            return { status: 'skipped', reason: 'already-requested' };
        }

        if (managed) {
            // Stored first, then claimed: a wait that could not be stored
            // leaves the commit unclaimed (a repeat announcement tries again).
            await this.imageWait.add({
                workId: work.id,
                ownerId,
                dataSha: data.sha,
                branch: managed.branch,
                target: managed.target,
            });
            await this.cache.set(lastKey, data.sha, LAST_REQUESTED_TTL_MS);
            return { status: 'awaiting-image', dataSha: data.sha };
        }

        // Claimed before the deploy: one request per data commit, even when
        // the deploy fails (the next data commit tries again; a broken
        // site is not redeployed on every sync).
        await this.cache.set(lastKey, data.sha, LAST_REQUESTED_TTL_MS);
        const { dispatched, deploymentId } = await this.deployService.deploy(work.id, ownerId, {
            triggerSource: DeploymentTriggerSource.DATA_CHANGE,
        });
        if (dispatched) {
            // As the Deploy button does: follow the deployment to READY / ERROR.
            await this.deploymentVerifier.startVerification(work, ownerId, undefined, deploymentId);
        }
        return { status: 'requested', dataSha: data.sha, deploymentId, dispatched };
    }
}
