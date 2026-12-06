import { Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Cron, CronExpression } from '@nestjs/schedule';
import { isAppWorkKind } from '@ever-works/contracts';
import { DistributedTaskLockService } from '@ever-works/agent/cache';
import { config } from '@ever-works/agent/config';
import { WorkRepository } from '@ever-works/agent/database';
import { User, Work } from '@ever-works/agent/entities';
import { GitFacadeService } from '@ever-works/agent/facades';
import { WebsiteTemplateResolverService, WebsiteUpdateService } from '@ever-works/agent/generators';
import { isTemplateSyncRedeployEnabled } from '../../plugins-capabilities/deploy/site-rebuild.keys';
import { WebsiteTemplateSyncedEvent } from './website-template-synced.event';

/** The head of the website branch a production site is built from. */
interface ProductionHead {
    branch: string;
    sha: string | null;
}

@Injectable()
export class WebsiteTemplateSchedulerService {
    private readonly logger = new Logger(WebsiteTemplateSchedulerService.name);

    constructor(
        private readonly workRepository: WorkRepository,
        private readonly websiteUpdateService: WebsiteUpdateService,
        private readonly taskLockService: DistributedTaskLockService,
        // Only for `SITE_REDEPLOY_AFTER_TEMPLATE_SYNC`: read the production
        // branch head around the sync and announce the change. Appended and
        // optional, so existing positional constructions keep working.
        @Optional() private readonly gitFacade?: GitFacadeService,
        @Optional() private readonly websiteTemplateResolver?: WebsiteTemplateResolverService,
        @Optional() private readonly eventEmitter?: EventEmitter2,
    ) {}

    /**
     * Runs every hour to check for and apply website template updates
     */
    @Cron(CronExpression.EVERY_HOUR)
    async handleScheduledTemplateUpdates() {
        await this.taskLockService.runExclusive(
            'works:website-template-scheduler',
            async () => {
                // Skip if feature is disabled
                if (!config.websiteTemplate.autoUpdateEnabled()) {
                    return;
                }

                try {
                    const works = await this.workRepository.findWithWebsiteAutoUpdateEnabled();

                    if (works.length === 0) {
                        return;
                    }

                    this.logger.log(`Checking ${works.length} works for website template updates`);

                    for (const work of works) {
                        await this.processWorkUpdate(work);
                    }

                    this.logger.log('Website template update check completed');
                } catch (error) {
                    this.logger.error('Error during scheduled template update check', error.stack);
                }
            },
            {
                ttlMs: 60 * 60 * 1000,
                onLocked: () =>
                    this.logger.debug(
                        'Skipping website template scheduler because another instance holds the task lock',
                    ),
            },
        );
    }

    /**
     * Process a single work for template updates
     */
    private async processWorkUpdate(work: Work): Promise<void> {
        // An App Work's `website` role IS its Work Repository — the member's
        // own code — and a template update force-pushes over it. Never asked
        // for, whatever `websiteTemplateAutoUpdate` says; checked before any
        // write so the refusal in `updateRepository` is not recorded as this
        // Work's `websiteTemplateLastError` every hour.
        if (isAppWorkKind(work.kind)) {
            this.logger.debug(
                `Skipping App Work ${work.slug}: its Work Repository is never synced from a website template`,
            );
            return;
        }

        try {
            // Update last checked timestamp
            await this.workRepository.update(work.id, {
                websiteTemplateLastCheckedAt: new Date(),
            });

            // Check if update is available
            const updateCheck = await this.websiteUpdateService.checkForUpdate(work);

            // Handle token/connection errors
            if (updateCheck.error) {
                await this.workRepository.update(work.id, {
                    websiteTemplateLastError: updateCheck.error,
                });
                this.logger.warn(`Cannot check updates for ${work.slug}: ${updateCheck.error}`);
                return;
            }

            if (!updateCheck.updateAvailable) {
                this.logger.debug(
                    `No update available for work ${work.slug} (branch: ${updateCheck.branch})`,
                );
                return;
            }

            this.logger.log(
                `Update available for ${work.slug}: ${updateCheck.currentCommit || 'none'} -> ${updateCheck.latestCommit}`,
            );

            // Get the work owner to perform the update
            const workOwner = work.user;
            if (!workOwner) {
                this.logger.warn(`Work ${work.slug} has no user loaded, skipping update`);
                return;
            }

            // Read before the sync: a managed site is redeployed only when the
            // sync moved the branch its production image is built from.
            const before = await this.readProductionHead(work, workOwner);

            // Perform the update
            const result = await this.websiteUpdateService.updateRepository(work, workOwner, {
                branch: updateCheck.branch,
            });

            // Update work with success status
            await this.workRepository.update(work.id, {
                websiteTemplateLastCommit: result.commitSha || updateCheck.latestCommit,
                websiteTemplateLastUpdatedAt: new Date(),
                websiteTemplateLastError: null,
            });

            this.logger.log(`Successfully updated ${work.slug} using ${result.method} method`);

            if (before) await this.announceSync(work, workOwner, before);
        } catch (error) {
            // Store error for UI display
            const errorMessage =
                error instanceof Error ? error.message : 'Unknown error during template update';

            await this.workRepository.update(work.id, {
                websiteTemplateLastError: errorMessage,
            });

            this.logger.error(`Failed to update template for work ${work.slug}: ${errorMessage}`);
        }
    }

    /**
     * The head of the website branch the Work's production site is built
     * from (`template.branch`), read before a sync. `null` (nothing read, and
     * nothing announced after the sync) unless
     * `SITE_REDEPLOY_AFTER_TEMPLATE_SYNC=true`. A failed read gives a head of
     * `null`: the sync applies a newer template, so the site is taken as
     * changed rather than left behind. Never throws.
     */
    private async readProductionHead(work: Work, owner: User): Promise<ProductionHead | null> {
        if (!isTemplateSyncRedeployEnabled()) {
            return null;
        }
        if (!this.gitFacade || !this.websiteTemplateResolver || !this.eventEmitter) {
            this.logger.warn(
                `SITE_REDEPLOY_AFTER_TEMPLATE_SYNC is on, but the git facade, template resolver or event emitter ` +
                    `is not available here: ${work.slug}'s site is not redeployed after the sync`,
            );
            return null;
        }
        let branch: string;
        try {
            branch = (await this.websiteTemplateResolver.resolveForWork(work)).branch;
        } catch (error) {
            this.logger.warn(
                `Cannot resolve the website template of ${work.slug}; its site is not redeployed after the sync: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
            return null;
        }
        return { branch, sha: await this.readHead(work, owner, branch) };
    }

    /**
     * After a successful sync: read the production branch head again and,
     * when it moved, announce the sync ({@link WebsiteTemplateSyncedEvent});
     * whether the site is redeployed is decided by the listener
     * (`SiteRebuildService`: managed sites only). Never throws.
     */
    private async announceSync(work: Work, owner: User, before: ProductionHead): Promise<void> {
        const after = await this.readHead(work, owner, before.branch);
        if (!after) {
            this.logger.warn(
                `Cannot read ${work.slug}'s website branch ${before.branch} after the template sync; its site is not redeployed`,
            );
            return;
        }
        if (after === before.sha) {
            this.logger.debug(
                `The template sync left ${work.slug}'s website branch ${before.branch} unchanged; nothing to redeploy`,
            );
            return;
        }
        try {
            this.eventEmitter?.emit(
                WebsiteTemplateSyncedEvent.EVENT_NAME,
                new WebsiteTemplateSyncedEvent(work.id, before.branch, before.sha, after),
            );
        } catch (error) {
            this.logger.warn(
                `Announcing ${work.slug}'s template sync failed: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
        }
    }

    private async readHead(work: Work, owner: User, branch: string): Promise<string | null> {
        try {
            const commit = await this.gitFacade!.getLatestCommit(
                work.getRepoOwner('website'),
                work.getWebsiteRepo(),
                branch,
                { userId: owner.id, providerId: work.gitProvider, workId: work.id },
            );
            return commit?.sha ?? null;
        } catch (error) {
            this.logger.debug(
                `Reading ${work.slug}'s website branch ${branch} failed: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
            return null;
        }
    }
}
