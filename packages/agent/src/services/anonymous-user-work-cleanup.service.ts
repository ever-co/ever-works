import { Injectable, Logger } from '@nestjs/common';
import { isAppWorkKind, isProjectWorkKind } from '@ever-works/contracts';
import { config } from '../config';
import {
    OrganizationMemberRepository,
    OrganizationRepository,
    UserRepository,
    WorkMemberRepository,
    WorkRepository,
} from '../database';
import { WorkInvitationRepository } from '../database/repositories/work-invitation.repository';
import { DEMO_REGISTRATION_PROVIDER } from '../demo/demo-work-policy';
import { INVITATION_ROLE_OWNER_CLAIM, WorkInvitationStatus } from '../entities/types';
import type { User } from '../entities/user.entity';
import type { Work } from '../entities/work.entity';
import { GitFacadeService } from '../facades/git.facade';
import { isRepositoryWork } from '../works/repository-work-guard';
import { WorkLifecycleService } from './work-lifecycle.service';

/** The storage choice whose repository the platform makes in its own GitHub org. */
const EVER_WORKS_GIT_STORAGE = 'ever-works-git';

/** GitHub's numeric repository id as the platform stores it (`sourceRepository.repositoryId`). */
const GITHUB_REPOSITORY_ID = /^[1-9][0-9]*$/;

/** The modes that act; `off` never reaches this service. */
export type AnonymousUserWorkCleanupMode = 'dry-run' | 'on';

/** What {@link AnonymousUserWorkCleanupService.cleanUpWorks} did for one account. */
export interface AnonymousUserWorkCleanupOutcome {
    /** Works that went through the Work delete path (in a dry run: that would have). */
    worksDeleted: number;
    /** Repositories deleted with them (in a dry run: that would have been). */
    reposDeleted: number;
    /** Works left exactly as they are: shared, claimed, or not the platform's to remove. */
    worksKept: number;
    /** Works (or repositories) whose clean-up failed; the sweep went on. */
    failed: number;
}

/** The decision for one Work. */
type WorkPlan =
    | { readonly action: 'keep'; readonly reason: string }
    | {
          readonly action: 'delete';
          /** `<owner>/<repo>` to delete with the Work, or `null` to keep every repository. */
          readonly repository: string | null;
          /** Why no repository is deleted, when `repository` is `null`. */
          readonly repositoryKept?: string;
      };

type RepositoryPlan = { repository: string } | { repository: null; repositoryKept: string };

/**
 * Handover C4b ("start without sign-up") — the Works of an expired anonymous account,
 * handled before `AnonymousUserCleanupService` removes the account, when
 * `ANONYMOUS_USER_REPO_CLEANUP_ENABLED` asks for it (`config.anonymousUsers.repoCleanupMode()`;
 * off by default, and then this service is never called).
 *
 * Off, the account row goes and its Works with it (the `works.userId` cascade): every
 * repository the platform made for them in its GitHub org stays, and so does every deployed
 * site and its DNS record. On, each Work that nobody else shares goes through the NORMAL
 * Work delete (`WorkLifecycleService.deleteWork`), which takes down its site and DNS record
 * the way a person's own delete does, with ONE repository at most marked for deletion:
 *
 *   (a) the repository the platform created for this Work (`EverWorksGitProvider`, "Ever Works
 *       Git" storage), recorded as its source and `data` repository WITH the GitHub id the
 *       create answered;
 *   (b) in the platform-owned org (`EVER_WORKS_CUSTOMERS_GITHUB_ORG`), never a person's own
 *       account;
 *   (c) of a Work no signed-up account was given: no other member, no accepted invitation or
 *       repository transfer, no pending owner-claim offer, no other member in its
 *       Organization or workspace; and no other Work of this database naming it;
 *
 * and only when GitHub still answers that name with the recorded id (not renamed,
 * transferred, or replaced by another repository of the same name).
 *
 * Never deleted: the website repository. Its name is derived (`<slug>-website`), not recorded,
 * and creating it hands back an existing repository of that name, so another Work with the
 * same slug — of any account, on any environment sharing the org — may use the same one.
 * Nor the `work` role, which for this storage is the same repository as `data`.
 *
 * `dry-run` makes the same decisions (the GitHub lookup is a read) and deletes nothing.
 * Every decision is logged. A failure on one Work is logged and counted, and the next Work
 * goes on; this service throws only when the account's Works cannot be listed at all.
 */
@Injectable()
export class AnonymousUserWorkCleanupService {
    private readonly logger = new Logger(AnonymousUserWorkCleanupService.name);

    constructor(
        private readonly works: WorkRepository,
        private readonly lifecycle: WorkLifecycleService,
        private readonly gitFacade: GitFacadeService,
        private readonly users: UserRepository,
        private readonly workMembers: WorkMemberRepository,
        private readonly invitations: WorkInvitationRepository,
        private readonly organizationMembers: OrganizationMemberRepository,
        private readonly organizations: OrganizationRepository,
    ) {}

    async cleanUpWorks(
        user: User,
        mode: AnonymousUserWorkCleanupMode,
        now: Date = new Date(),
    ): Promise<AnonymousUserWorkCleanupOutcome> {
        const outcome: AnonymousUserWorkCleanupOutcome = {
            worksDeleted: 0,
            reposDeleted: 0,
            worksKept: 0,
            failed: 0,
        };

        // Read again: the account may have been saved (claimed) since the sweep listed it.
        if (!(await this.isExpiredAnonymous(user.id, now))) {
            this.logger.log(
                `anonymous-user-cleanup: ${user.id} is no longer an expired anonymous account; its Works are kept`,
            );
            return outcome;
        }

        const works = (await this.works.findAll({ userId: user.id })).filter(
            (work) => work.userId === user.id,
        );
        for (const work of works) {
            try {
                await this.cleanUpWork(user, work, mode, now, outcome);
            } catch (cause) {
                outcome.failed += 1;
                this.logger.error(
                    `anonymous-user-cleanup: ${describe(work, user)} was not cleaned up: ${errorMessage(cause)}`,
                );
            }
        }
        return outcome;
    }

    private async cleanUpWork(
        user: User,
        work: Work,
        mode: AnonymousUserWorkCleanupMode,
        now: Date,
        outcome: AnonymousUserWorkCleanupOutcome,
    ): Promise<void> {
        const label = describe(work, user);
        const plan = await this.plan(user, work);
        if (plan.action === 'keep') {
            outcome.worksKept += 1;
            this.logger.log(`anonymous-user-cleanup: kept ${label} as it is: ${plan.reason}`);
            return;
        }

        const repositories = plan.repository
            ? `deleting repository ${plan.repository}`
            : `keeping its repositories (${plan.repositoryKept})`;
        if (mode === 'dry-run') {
            outcome.worksDeleted += 1;
            if (plan.repository) outcome.reposDeleted += 1;
            this.logger.log(
                `anonymous-user-cleanup: dry run, nothing deleted: would delete ${label} through the Work delete path (its site and DNS record go), ${repositories}`,
            );
            return;
        }

        // Read again right before the delete, for the same reason as at the start.
        if (!(await this.isExpiredAnonymous(user.id, now))) {
            outcome.worksKept += 1;
            this.logger.log(
                `anonymous-user-cleanup: kept ${label} as it is: the account is no longer an expired anonymous account`,
            );
            return;
        }

        const result = await this.lifecycle.deleteWork(
            work.id,
            {
                delete_data_repository: plan.repository !== null,
                delete_markdown_repository: false,
                delete_website_repository: false,
                delete_stored_data: false,
            },
            user,
        );
        outcome.worksDeleted += 1;
        this.logger.log(
            `anonymous-user-cleanup: deleted ${label} through the Work delete path (its site and DNS record go), ${repositories}`,
        );

        if (!plan.repository) return;
        const target = plan.repository.toLowerCase();
        const deleted = (result?.deleted_repositories ?? []).some(
            (name) => name.toLowerCase() === target,
        );
        if (deleted) {
            outcome.reposDeleted += 1;
            this.logger.log(`anonymous-user-cleanup: deleted repository ${plan.repository}`);
        } else {
            outcome.failed += 1;
            this.logger.error(
                `anonymous-user-cleanup: repository ${plan.repository} of ${label} was not deleted (the Work delete logged why); it stays`,
            );
        }
    }

    /** Whether this Work is touched at all and, if so, which repository goes with it. */
    private async plan(user: User, work: Work): Promise<WorkPlan> {
        if (isAppWorkKind(work.kind)) {
            return {
                action: 'keep',
                reason: 'an App Work (its App runtime removes its workloads)',
            };
        }
        if (isRepositoryWork(work)) {
            return {
                action: 'keep',
                reason: 'a Repository Work (it wraps a repository the platform did not create)',
            };
        }
        if (isProjectWorkKind(work.kind)) {
            return { action: 'keep', reason: 'a Project Work (no repository, no site)' };
        }
        if (work.generationStartedAt && !work.generationFinishedAt) {
            return { action: 'keep', reason: 'its generation is still running' };
        }

        const shared = await this.sharedBecause(user, work);
        if (shared) {
            return { action: 'keep', reason: shared };
        }

        const repository = await this.repositoryToDelete(user, work);
        return 'repositoryKept' in repository
            ? { action: 'delete', repository: null, repositoryKept: repository.repositoryKept }
            : { action: 'delete', repository: repository.repository };
    }

    /**
     * Why another account has a claim on this Work, or `null` when none has. Any doubt keeps
     * the Work: the cost of a kept Work is a repository nobody removes, the cost of a wrong
     * delete is somebody's Work.
     */
    private async sharedBecause(user: User, work: Work): Promise<string | null> {
        const members = await this.workMembers.findByWork(work.id);
        if (members.some((member) => member.userId !== user.id)) {
            return 'another account is a member of it';
        }

        const invitations = await this.invitations.listForWork(work.id);
        if (
            invitations.some(
                (invitation) =>
                    invitation.status === WorkInvitationStatus.ACCEPTED ||
                    invitation.acceptedByUserId ||
                    invitation.transferState,
            )
        ) {
            return 'another account accepted an invitation to it, or its repository was handed over';
        }
        if (
            invitations.some(
                (invitation) =>
                    invitation.role === INVITATION_ROLE_OWNER_CLAIM &&
                    invitation.status === WorkInvitationStatus.PENDING,
            )
        ) {
            return 'it is offered to another account (an owner-claim invitation is open)';
        }

        if (work.organizationId) {
            const organizationMembers = await this.organizationMembers.listForOrganization(
                work.organizationId,
            );
            if (organizationMembers.some((member) => member.userId !== user.id)) {
                return 'its Organization has another member';
            }
            const organization = await this.organizations.findById(work.organizationId);
            if (organization?.tenantId) {
                const other = await this.users.findOtherTenantMember(
                    organization.tenantId,
                    user.id,
                );
                if (other) {
                    return 'its workspace has another account';
                }
            }
        }
        return null;
    }

    /** The one repository rules (a)–(c) let go with the Work, or why none does. */
    private async repositoryToDelete(user: User, work: Work): Promise<RepositoryPlan> {
        const keep = (repositoryKept: string): RepositoryPlan => ({
            repository: null,
            repositoryKept,
        });

        if (work.storageProvider !== EVER_WORKS_GIT_STORAGE) {
            return keep('its storage is not Ever Works Git, so the platform did not create them');
        }
        if (!config.everWorks.git.isEnabled()) {
            return keep('Ever Works Git storage is switched off (STORAGE_EVER_WORKS_GIT_ENABLED)');
        }
        // The lookup below and the delete it allows both resolve their credential in
        // `GitFacadeService.resolvePluginAndToken`, which answers the platform token for an
        // `ever-works-git` Work (given its `workId`) BEFORE any lookup of the user's own
        // credential. Without that token they would fall through to the anonymous account,
        // which has no GitHub connection: say so here instead of failing on every Work.
        if (!config.everWorks.git.getPat()) {
            return keep('the platform token EVER_WORKS_CUSTOMERS_GITHUB_PAT is not set');
        }

        const org = config.everWorks.git.getOrg();
        const source = work.sourceRepository;
        const data = source?.relatedRepositories?.data;
        if (!source || !data?.owner || !data.repo) {
            return keep('no data repository is recorded for it');
        }
        const fullName = `${data.owner}/${data.repo}`;
        if (!org || data.owner.toLowerCase() !== org.toLowerCase()) {
            return keep(`${fullName} is not in the platform org ${org || '(unset)'}`);
        }
        if (
            source.owner?.toLowerCase() !== data.owner.toLowerCase() ||
            source.repo?.toLowerCase() !== data.repo.toLowerCase()
        ) {
            return keep(`${fullName} is not the repository the Work was created with`);
        }
        const recordedId = source.repositoryId;
        if (typeof recordedId !== 'string' || !GITHUB_REPOSITORY_ID.test(recordedId)) {
            return keep(`no GitHub id was recorded for ${fullName} when it was created`);
        }

        const others = await this.works.findOtherWorksNamingRepository(
            data.owner,
            data.repo,
            work.id,
        );
        if (others.length > 0) {
            return keep(`${others.length} other Work(s) name ${fullName}`);
        }

        // A read, with the credential the delete would use: `workId` is what routes both to
        // the platform token for this storage (`GitFacadeService.resolvePluginAndToken`);
        // `userId` is only the scope the git plugin is checked as enabled for.
        const identity = await this.gitFacade.getRepositoryIdentity(data.owner, data.repo, {
            userId: user.id,
            providerId: work.gitProvider || 'github',
            workId: work.id,
        });
        if (!identity) {
            return keep(`GitHub does not answer ${fullName} (already gone, or not readable)`);
        }
        if (
            identity.id !== recordedId ||
            identity.fullName.toLowerCase() !== fullName.toLowerCase()
        ) {
            return keep(
                `GitHub answers ${identity.fullName} (id ${identity.id}) for ${fullName}, not the recorded repository: renamed, transferred or replaced`,
            );
        }
        return { repository: fullName };
    }

    /** Still anonymous, not a demo sandbox, and past its expiry, as stored right now. */
    private async isExpiredAnonymous(userId: string, now: Date): Promise<boolean> {
        const current = await this.users.findById(userId);
        if (!current || current.isAnonymous !== true) return false;
        if (current.registrationProvider === DEMO_REGISTRATION_PROVIDER) return false;
        if (!current.anonymousExpiresAt) return false;
        const expiresAt = new Date(current.anonymousExpiresAt).getTime();
        return Number.isFinite(expiresAt) && expiresAt < now.getTime();
    }
}

function describe(work: Pick<Work, 'id' | 'slug'>, user: Pick<User, 'id'>): string {
    return `Work ${work.id} (${work.slug}) of ${user.id}`;
}

function errorMessage(cause: unknown): string {
    return cause instanceof Error ? cause.message : String(cause);
}
