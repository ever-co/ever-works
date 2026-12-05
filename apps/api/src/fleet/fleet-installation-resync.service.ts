import { Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { GitHubAppInstallationRepository } from '@ever-works/agent/database';
import { getOptionalProvider } from '@ever-works/agent/utils';
import type { FleetGitHubInstallationResync } from './fleet-agent-task-planner.service';
import { GitHubAppSyncService } from '../integrations/github-app/github-app-sync.service';

/** An installation is re-synced at most once per this window, so a stuck run cannot hammer GitHub. */
export const FLEET_INSTALLATION_RESYNC_MIN_INTERVAL_MS = 10 * 60_000;

/** Bound on the throttle map; stale entries are dropped first, then the oldest. */
const MAX_TRACKED_INSTALLATIONS = 1_000;

/**
 * A repository rename or transfer leaves the installation snapshot
 * (`github_app_installation_repositories`) listing the OLD name, so every fleet run on the
 * Work is refused until someone re-syncs by hand. This re-reads the owner's installations
 * from GitHub, throttled per installation. It never throws: a failure only means the
 * original refusal stands.
 *
 * Concurrent dispatches share one sync per installation: a caller that finds a sync of
 * the same installation still running waits for it instead of starting a second one (or
 * giving up while the first one is about to fix the snapshot).
 *
 * `GitHubAppSyncService` is looked up lazily (`ModuleRef`, non-strict) so the fleet/tasks
 * module graph does not import the GitHub App module; absent, this step does nothing.
 */
@Injectable()
export class FleetInstallationResyncService implements FleetGitHubInstallationResync {
    private readonly logger = new Logger(FleetInstallationResyncService.name);
    private readonly lastSyncedAt = new Map<string, number>();
    private readonly inFlight = new Map<string, Promise<boolean>>();

    constructor(
        private readonly installations: GitHubAppInstallationRepository,
        @Optional() private readonly moduleRef?: ModuleRef,
    ) {}

    async resyncForUser(userId: string): Promise<boolean> {
        if (!userId || !this.moduleRef) return false;
        let sync: GitHubAppSyncService | undefined;
        try {
            sync = getOptionalProvider<GitHubAppSyncService>(this.moduleRef, GitHubAppSyncService);
        } catch (error) {
            this.logger.warn(
                `GitHub App sync service could not be resolved for a re-sync: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
            return false;
        }
        if (!sync) return false;

        const pending: Promise<boolean>[] = [];
        try {
            const owned = await this.installations.listByCreatedByUserId(userId);
            for (const installation of owned) {
                if (installation.deletedAt || installation.suspendedAt) continue;
                const installationId = installation.installationId;
                const running = this.inFlight.get(installationId);
                if (running) {
                    pending.push(running);
                    continue;
                }
                if (!this.claimSlot(installationId)) continue;
                const run = sync
                    .syncInstallation(installationId, userId)
                    .then(
                        (result) => Boolean(result),
                        (error: unknown) => {
                            this.logger.warn(
                                `GitHub App installation ${installationId} re-sync failed: ${
                                    error instanceof Error ? error.message : String(error)
                                }`,
                            );
                            return false;
                        },
                    )
                    .finally(() => this.inFlight.delete(installationId));
                this.inFlight.set(installationId, run);
                pending.push(run);
            }
        } catch (error) {
            this.logger.warn(
                `Listing GitHub App installations for a re-sync failed: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
        }
        const results = await Promise.all(pending);
        return results.some(Boolean);
    }

    /** Take this installation's slot when its window has passed; the slot is spent even if the sync fails. */
    private claimSlot(installationId: string): boolean {
        const now = Date.now();
        const last = this.lastSyncedAt.get(installationId);
        if (last !== undefined && now - last < FLEET_INSTALLATION_RESYNC_MIN_INTERVAL_MS) {
            return false;
        }
        if (this.lastSyncedAt.size >= MAX_TRACKED_INSTALLATIONS) {
            for (const [key, at] of this.lastSyncedAt) {
                if (now - at >= FLEET_INSTALLATION_RESYNC_MIN_INTERVAL_MS) {
                    this.lastSyncedAt.delete(key);
                }
            }
            if (this.lastSyncedAt.size >= MAX_TRACKED_INSTALLATIONS) {
                const oldest = this.lastSyncedAt.keys().next().value;
                if (oldest !== undefined) this.lastSyncedAt.delete(oldest);
            }
        }
        this.lastSyncedAt.set(installationId, now);
        return true;
    }
}
