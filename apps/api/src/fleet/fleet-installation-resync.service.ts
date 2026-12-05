import { Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { GitHubAppInstallationRepository } from '@ever-works/agent/database';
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
 * `GitHubAppSyncService` is looked up lazily (`ModuleRef`, non-strict) so the fleet/tasks
 * module graph does not import the GitHub App module; absent, this step does nothing.
 */
@Injectable()
export class FleetInstallationResyncService implements FleetGitHubInstallationResync {
    private readonly logger = new Logger(FleetInstallationResyncService.name);
    private readonly lastSyncedAt = new Map<string, number>();

    constructor(
        private readonly installations: GitHubAppInstallationRepository,
        @Optional() private readonly moduleRef?: ModuleRef,
    ) {}

    async resyncForUser(userId: string): Promise<boolean> {
        let sync: GitHubAppSyncService | undefined;
        try {
            sync = this.moduleRef?.get(GitHubAppSyncService, { strict: false });
        } catch {
            sync = undefined;
        }
        if (!sync || !userId) return false;

        let synced = false;
        try {
            const owned = await this.installations.listByCreatedByUserId(userId);
            for (const installation of owned) {
                if (installation.deletedAt || installation.suspendedAt) continue;
                if (!this.claimSlot(installation.installationId)) continue;
                try {
                    const result = await sync.syncInstallation(installation.installationId, userId);
                    if (result) synced = true;
                } catch (error) {
                    this.logger.warn(
                        `GitHub App installation ${installation.installationId} re-sync failed: ${
                            error instanceof Error ? error.message : String(error)
                        }`,
                    );
                }
            }
        } catch (error) {
            this.logger.warn(
                `Listing GitHub App installations for a re-sync failed: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
        }
        return synced;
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
