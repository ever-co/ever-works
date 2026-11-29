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
import { DeployService } from './deploy.service';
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
    | 'prebuilt-image'
    | 'no-data-commit'
    | 'already-requested'
    | 'website-newer'
    | 'in-progress'
    | 'failed';

export type SiteRebuildOutcome =
    | { status: 'requested'; dataSha: string; deploymentId: string; dispatched: boolean }
    | { status: 'skipped'; reason: SiteRebuildSkipReason };

/** Kill switch: `SITE_REBUILD_ON_DATA_CHANGE=false` turns automatic rebuilds off. */
export const SITE_REBUILD_ENV = 'SITE_REBUILD_ON_DATA_CHANGE';
/** One rebuild request per data commit: the last commit a rebuild was requested for. */
const LAST_REQUESTED_KEY = (workId: string) => `site-rebuild:data-sha:${workId}`;
const LAST_REQUESTED_TTL_MS = 30 * 24 * 60 * 60 * 1000;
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
 * repository; that workflow builds the site from the data repository.
 *
 * It does nothing (and says why) unless all of these hold:
 *
 * - the Work is a content kind (blog, website, knowledge base, landing page)
 *   on the `web` template: other templates read their data at run time;
 * - its production site is live: it has a `READY` production deployment, so
 *   a member who never deployed is never deployed for;
 * - its deploys build in the website repository's workflow. A managed
 *   (server-side) deploy applies an image that is already built, so a
 *   redeploy cannot bring new data; those sites need their image rebuilt
 *   first;
 * - this data commit was not handled already, and the website repository has
 *   not changed since it. A push to the website repository builds the site
 *   by itself (the `deploy_prod.yaml` contract the platform's templates
 *   follow), and that build reads the data as it is: while the renderer
 *   still runs, it pushes after every generation, so the generation needs no
 *   second build.
 *
 * Never throws: a failed request is logged and the next data commit tries
 * again. `SITE_REBUILD_ON_DATA_CHANGE=false` turns it off.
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
    ) {}

    @OnEvent(WorkGenerationCompletedEvent.EVENT_NAME, { async: true })
    async onGenerationCompleted(event: WorkGenerationCompletedEvent): Promise<void> {
        const workId = event?.work?.id;
        if (workId) await this.requestRebuild(workId, 'generation');
    }

    @OnEvent(DataRepositoryChangedEvent.EVENT_NAME, { async: true })
    async onDataRepositoryChanged(event: DataRepositoryChangedEvent): Promise<void> {
        if (event?.workId) await this.requestRebuild(event.workId, 'data-change');
    }

    /** Rebuild the Work's site if its data moved past what the site was built from. */
    async requestRebuild(workId: string, reason: SiteRebuildReason): Promise<SiteRebuildOutcome> {
        try {
            const outcome = await this.decideAndRebuild(workId, reason);
            if (outcome.status === 'requested') {
                this.logger.log(
                    `Site rebuild requested for work ${workId} after a ${reason} (data ${outcome.dataSha.slice(0, 12)}, ` +
                        `deployment ${outcome.deploymentId}, ${outcome.dispatched ? 'dispatched' : 'not dispatched'})`,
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
    ): Promise<SiteRebuildOutcome> {
        if ((process.env[SITE_REBUILD_ENV] || '').trim().toLowerCase() === 'false') {
            return { status: 'skipped', reason: 'disabled' };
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
        // A failed or cancelled run wrote nothing worth building.
        if (
            reason === 'generation' &&
            work.generateStatus?.status !== GenerateStatusType.GENERATED
        ) {
            return { status: 'skipped', reason: 'generation-not-finished' };
        }
        const live = await this.deploymentRepository.findLatestReadyForWorks(
            [work.id],
            DeploymentEnvironment.PRODUCTION,
        );
        if (!live.get(work.id)) {
            return { status: 'skipped', reason: 'never-deployed' };
        }
        const ownerId = work.user?.id ?? work.userId;
        if (await this.deployService.appliesPrebuiltImage(work.id, ownerId)) {
            this.logger.warn(
                `Work ${work.id}: its site deploys a prebuilt image (managed tier), so a redeploy cannot ` +
                    `show its new data; the image must be rebuilt first. No rebuild requested.`,
            );
            return { status: 'skipped', reason: 'prebuilt-image' };
        }

        const lock = await this.taskLockService.runExclusive(
            `site-rebuild:${work.id}`,
            () => this.rebuildIfDataMoved(work, ownerId, template.branch),
            { ttlMs: LOCK_TTL_MS },
        );
        return lock.acquired
            ? (lock.result as SiteRebuildOutcome)
            : { status: 'skipped', reason: 'in-progress' };
    }

    private async rebuildIfDataMoved(
        work: Work,
        ownerId: string,
        websiteBranch: string,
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
        if ((await this.cache.get<string>(lastKey)) === data.sha) {
            return { status: 'skipped', reason: 'already-requested' };
        }

        // The website repository changed after the data did: its own push
        // build already reads this data.
        const website = await this.gitFacade.getLatestCommit(
            work.getRepoOwner('website'),
            work.getWebsiteRepo(),
            websiteBranch,
            gitOptions,
        );
        const websiteTime = Date.parse(website?.date ?? '');
        const dataTime = Date.parse(data.date ?? '');
        if (Number.isFinite(websiteTime) && Number.isFinite(dataTime) && websiteTime >= dataTime) {
            await this.cache.set(lastKey, data.sha, LAST_REQUESTED_TTL_MS);
            return { status: 'skipped', reason: 'website-newer' };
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
