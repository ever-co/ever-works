import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { config } from '../config';
import {
    MemoryFolderRepository,
    OrganizationRepository,
    TenantRepository,
    UserRepository,
} from '../database';
import type { User } from '../entities/user.entity';
// Types only: this file must not load the Work delete path for every importer.
import type {
    AnonymousUserWorkCleanupMode,
    AnonymousUserWorkCleanupOutcome,
} from './anonymous-user-work-cleanup.service';

/**
 * Injection token for the active storage backend (an `IStoragePlugin`).
 * Provided by the API / trigger module that boots the cleanup task.
 * Declared as a string token because `IStoragePlugin` is a TypeScript
 * interface erased at runtime — Nest has nothing else to resolve.
 *
 * Optional in this service: when no provider binds it, storage GC
 * is skipped (the user row still gets deleted; only the file cleanup
 * is suppressed). Tests can leave it unset; cron-driven cleanup in
 * prod / dev / stage should wire it.
 */
export const ANON_CLEANUP_STORAGE_PLUGIN = 'ANON_CLEANUP_STORAGE_PLUGIN';

/**
 * Injection token for the Work clean-up the sweep runs before it removes an account
 * (`AnonymousUserWorkCleanupService`, bound to this token in `WorkModule`). A token rather
 * than the class so that this file does not load the Work delete path, and everything it
 * imports, for every importer of the sweep.
 */
export const ANON_CLEANUP_WORK_CLEANUP = 'ANON_CLEANUP_WORK_CLEANUP';

/** What the sweep needs of the Work clean-up. */
export interface AnonymousUserWorkCleanup {
    cleanUpWorks(
        user: User,
        mode: AnonymousUserWorkCleanupMode,
        now: Date,
    ): Promise<AnonymousUserWorkCleanupOutcome>;
}

export interface StorageGcBackend {
    deleteAllByOwner?(ownerId: string): Promise<{ deleted: number }>;
    readonly providerName?: string;
}

export interface AnonymousUserCleanupSummary {
    scanned: number;
    deleted: number;
    failed: number;
    failures: Array<{ userId: string; error: string }>;
    /** Total number of storage objects removed across all expired users. */
    storageDeleted: number;
    /** Number of users whose storage-GC step errored (separate from row-delete failures). */
    storageFailed: number;
    /**
     * What happened to the expired accounts' Works before the accounts went
     * (`ANONYMOUS_USER_REPO_CLEANUP_ENABLED`). Absent when that switch is off, so the
     * summary of a run with it off is exactly what it was before the switch existed.
     */
    workCleanup?: AnonymousUserWorkCleanupSummary;
}

/** {@link AnonymousUserCleanupSummary.workCleanup}: the mode and the totals of every account. */
export interface AnonymousUserWorkCleanupSummary extends AnonymousUserWorkCleanupOutcome {
    mode: AnonymousUserWorkCleanupMode;
}

/** What {@link AnonymousUserCleanupService.purgeUser} did for one user. */
export interface AnonymousUserPurgeOutcome {
    /** The user row is gone. */
    deleted: boolean;
    /** Storage objects removed. */
    storageDeleted: number;
    /** The storage GC step errored (the row is still deleted). */
    storageFailed: boolean;
    /** Why the user was kept, when `deleted` is false. */
    error?: string;
}

/**
 * EW-617 G2 / EW-637 follow-up — nightly purge of expired anonymous users.
 *
 * The companion `anonymous-user-cleanup` Trigger.dev schedule (in
 * `packages/tasks/src/tasks/trigger/`) calls `purgeExpired()` once a day.
 * Each user row deletion cascades to their Works via the existing
 * `work.user` ON DELETE CASCADE. Their uploaded files are NOT cascaded
 * by the DB — they live in the storage backend — so we ask the active
 * storage plugin to delete every key owned by the user *before* the row
 * goes away. Order matters: row-delete first would lose the userId we
 * need to derive the prefix.
 *
 * Knowledge library — an anonymous account can belong to an Organization
 * and create its shared folders. A shared folder records its creator in
 * `memory_folders.userId`, whose FK is `ON DELETE CASCADE`, so deleting
 * the row would delete the Organization's folders with it. Before the row
 * goes, those folders are handed to another member of the Organization
 * (see {@link handOverSharedFolders}); only when nobody else is left does
 * the cascade take them, along with the Organization's last member.
 *
 * Works — with `ANONYMOUS_USER_REPO_CLEANUP_ENABLED` off (the default) the cascade
 * above is all that happens to them: the repositories the platform made for them
 * and their deployed sites stay. With it `true` (or `dry-run`), each account's
 * Works first go through `AnonymousUserWorkCleanupService` (which says
 * exactly what it removes and what it never touches), then the account goes as
 * before. A failure there is logged and counted, and the account still goes.
 *
 * The service is intentionally idempotent and resilient: a single
 * row-delete or storage-delete failure logs + continues so one stuck
 * user doesn't block the rest of the batch.
 */
@Injectable()
export class AnonymousUserCleanupService {
    private readonly logger = new Logger(AnonymousUserCleanupService.name);

    constructor(
        private readonly userRepository: UserRepository,
        @Optional()
        @Inject(ANON_CLEANUP_STORAGE_PLUGIN)
        private readonly storage?: StorageGcBackend,
        // Optional so every existing wiring (and the unit specs) still
        // constructs; `DatabaseModule` provides all three in production.
        @Optional() private readonly memoryFolders?: MemoryFolderRepository,
        @Optional() private readonly organizations?: OrganizationRepository,
        @Optional() private readonly tenants?: TenantRepository,
        // Optional for the same reason; `WorkModule` binds it. Only called when
        // `ANONYMOUS_USER_REPO_CLEANUP_ENABLED` is `true` or `dry-run`.
        @Optional()
        @Inject(ANON_CLEANUP_WORK_CLEANUP)
        private readonly workCleanup?: AnonymousUserWorkCleanup,
    ) {}

    async purgeExpired(now: Date = new Date()): Promise<AnonymousUserCleanupSummary> {
        const expired = await this.userRepository.findExpiredAnonymous(now);
        const summary: AnonymousUserCleanupSummary = {
            scanned: expired.length,
            deleted: 0,
            failed: 0,
            failures: [],
            storageDeleted: 0,
            storageFailed: 0,
        };

        const workCleanupMode = config.anonymousUsers.repoCleanupMode();
        const workCleanup = workCleanupMode === 'off' ? undefined : this.workCleanup;
        if (workCleanupMode !== 'off') {
            summary.workCleanup = {
                mode: workCleanupMode,
                worksDeleted: 0,
                reposDeleted: 0,
                worksKept: 0,
                failed: 0,
            };
        }

        if (expired.length === 0) {
            return summary;
        }

        this.logger.log(`anonymous-user-cleanup found ${expired.length} expired user(s)`);
        if (!this.storageGcAvailable()) {
            this.logger.warn(
                `anonymous-user-cleanup: no storage plugin wired (or plugin lacks deleteAllByOwner) — user rows will be deleted but uploaded files will not be GC'd. Wire ANON_CLEANUP_STORAGE_PLUGIN to fix.`,
            );
        }
        if (workCleanupMode !== 'off' && !workCleanup) {
            this.logger.warn(
                `anonymous-user-cleanup: ANONYMOUS_USER_REPO_CLEANUP_ENABLED asks for ${workCleanupMode}, but no Work clean-up is wired here; the Works go with their accounts as before (repositories and sites stay)`,
            );
        }

        for (const user of expired) {
            if (workCleanup && summary.workCleanup && workCleanupMode !== 'off') {
                // Never throws out of the sweep: a failure is logged and counted, and the
                // account is still purged below (its Works then go by the cascade, as with
                // the switch off), so the TTL contract holds.
                try {
                    addWorkOutcome(
                        summary.workCleanup,
                        await workCleanup.cleanUpWorks(user, workCleanupMode, now),
                    );
                } catch (cause) {
                    summary.workCleanup.failed += 1;
                    this.logger.error(
                        `anonymous-user-cleanup: the Works of ${user.id} could not be cleaned up (the account still goes; its Works go by the cascade): ${
                            cause instanceof Error ? cause.message : String(cause)
                        }`,
                    );
                }
            }
            const outcome = await this.purgeUser(user);
            summary.storageDeleted += outcome.storageDeleted;
            if (outcome.storageFailed) summary.storageFailed += 1;
            if (outcome.deleted) {
                summary.deleted += 1;
            } else {
                summary.failed += 1;
                summary.failures.push({ userId: user.id, error: outcome.error ?? 'unknown' });
            }
        }

        this.logger.log(
            `anonymous-user-cleanup deleted=${summary.deleted} failed=${summary.failed} of ${summary.scanned}; storageDeleted=${summary.storageDeleted} storageFailed=${summary.storageFailed}`,
        );
        if (summary.workCleanup) {
            const works = summary.workCleanup;
            this.logger.log(
                `anonymous-user-cleanup works (${works.mode}${works.mode === 'dry-run' ? ', nothing deleted' : ''}): worksDeleted=${works.worksDeleted} reposDeleted=${works.reposDeleted} worksKept=${works.worksKept} failed=${works.failed}`,
            );
        }

        return summary;
    }

    /**
     * Purge ONE anonymous user — the per-user body of {@link purgeExpired}, public for the
     * platform demo sweeper, which removes an expired demo sandbox's Works, content,
     * Organization and Tenant first and then the user through here. Never throws: a failure
     * is answered (and logged) so a batch carries on.
     *
     *   0. Hand the user's shared folders to another member of each Organization. A failure
     *      keeps the user (deleting the row would cascade the folders away) for the next run.
     *   1. GC the user's uploaded files, best effort: a failure is counted, and the row still
     *      goes so the TTL contract holds. Skipped when no storage plugin is wired.
     *   2. Delete the user row (cascades work / refresh tokens / etc).
     */
    async purgeUser(user: Pick<User, 'id'>): Promise<AnonymousUserPurgeOutcome> {
        const outcome: AnonymousUserPurgeOutcome = {
            deleted: false,
            storageDeleted: 0,
            storageFailed: false,
        };

        try {
            await this.handOverSharedFolders(user.id);
        } catch (cause) {
            outcome.error = cause instanceof Error ? cause.message : String(cause);
            this.logger.error(
                `anonymous-user-cleanup: shared-folder hand-over failed for ${user.id} (user kept for the next run): ${outcome.error}`,
            );
            return outcome;
        }

        if (this.storageGcAvailable()) {
            try {
                const out = await this.storage!.deleteAllByOwner!(user.id);
                outcome.storageDeleted = out.deleted;
            } catch (cause) {
                outcome.storageFailed = true;
                const error = cause instanceof Error ? cause.message : String(cause);
                this.logger.error(
                    `anonymous-user-cleanup: storage GC failed for ${user.id} (will still delete user row): ${error}`,
                );
            }
        }

        try {
            await this.userRepository.deleteAnonymous(user.id);
            outcome.deleted = true;
        } catch (cause) {
            outcome.error = cause instanceof Error ? cause.message : String(cause);
            this.logger.error(
                `Failed to delete expired anonymous user ${user.id}: ${outcome.error}`,
            );
        }
        return outcome;
    }

    private storageGcAvailable(): boolean {
        return typeof this.storage?.deleteAllByOwner === 'function';
    }

    /**
     * Re-attribute every shared folder `userId` created to another member of
     * the same Organization, so the `memory_folders.userId` cascade does not
     * delete it with the account.
     *
     * The successor is the Organization's Tenant owner — the account the
     * Organization lives under, and the only elevated role the schema has
     * (`OrganizationMembershipService.ensureAdmin` is membership today) —
     * unless that is the user being deleted; then another member of the
     * Tenant (`UserRepository.findOtherTenantMember`). With no other member
     * the folders are left to the cascade: the Organization has lost its
     * last member too.
     *
     * A no-op when the folder repositories are not wired.
     */
    private async handOverSharedFolders(userId: string): Promise<void> {
        if (!this.memoryFolders || !this.organizations || !this.tenants) return;

        const organizationIds =
            await this.memoryFolders.listOrganizationIdsWithFoldersCreatedBy(userId);
        for (const organizationId of organizationIds) {
            const successorId = await this.findSharedFolderSuccessor(organizationId, userId);
            if (!successorId) {
                this.logger.log(
                    `anonymous-user-cleanup: ${userId} was the last member of organization ${organizationId}; its shared folders go with the account`,
                );
                continue;
            }
            const moved = await this.memoryFolders.reassignOrganizationFolders(
                organizationId,
                userId,
                successorId,
            );
            this.logger.log(
                `anonymous-user-cleanup: handed ${moved} shared folder(s) of organization ${organizationId} from ${userId} to ${successorId}`,
            );
        }
    }

    private async findSharedFolderSuccessor(
        organizationId: string,
        userId: string,
    ): Promise<string | null> {
        const organization = await this.organizations!.findById(organizationId);
        if (!organization?.tenantId) return null;

        const tenant = await this.tenants!.findById(organization.tenantId);
        if (tenant && tenant.ownerUserId !== userId) {
            const owner = await this.userRepository.findById(tenant.ownerUserId);
            if (owner && owner.tenantId === organization.tenantId) {
                return owner.id;
            }
        }

        const member = await this.userRepository.findOtherTenantMember(
            organization.tenantId,
            userId,
        );
        return member?.id ?? null;
    }
}

/** Adds one account's Work clean-up to the sweep's totals. */
function addWorkOutcome(
    totals: AnonymousUserWorkCleanupSummary,
    outcome: AnonymousUserWorkCleanupOutcome,
): void {
    totals.worksDeleted += outcome.worksDeleted;
    totals.reposDeleted += outcome.reposDeleted;
    totals.worksKept += outcome.worksKept;
    totals.failed += outcome.failed;
}
