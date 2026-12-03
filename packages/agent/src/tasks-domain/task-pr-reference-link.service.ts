import { Injectable, Logger, Optional } from '@nestjs/common';
import { DomainEventPublisher } from '../domain-events/domain-event-publisher.service';
import { TaskRepository } from '../database/repositories/task.repository';
import { WorkRepository } from '../database/repositories/work.repository';
import { Task, TaskStatus } from '../entities/task.entity';
import { TaskChatService } from './task-chat.service';
import { TaskGitLinkService } from './task-git-link.service';
import { TASK_PR_NOT_FOUND_STATE } from './task-open-work';
import { isWorkBaseBranch } from './task-pr-base-branch';
import { extractTaskPrReferences, TASK_PR_REFERENCE_MAX } from './task-pr-reference';
import { TasksService } from './tasks.service';

/** `pull_request` actions that LINK an open pull request to the Task it names. */
export const TASK_PR_LINK_ACTIONS: readonly string[] = ['opened', 'edited', 'reopened'];

/** `tasks.prUrl` is `varchar(512)`. */
const PR_URL_MAX_CHARS = 512;

/**
 * The PR-status cache of the pull request a Task USED to carry. A replacement
 * pull request starts with none of it, so the board never shows the old
 * pull request's state or checks against the new number, and the sweep reads
 * the new one on the usual cadence.
 */
const CLEARED_PR_STATUS_CACHE = Object.freeze({
    prState: null,
    ciState: null,
    ciCheckedAt: null,
    prChecks: null,
    prHeadSha: null,
    prReadRetryAt: null,
    prNotFoundSince: null,
});

/**
 * `prState` values of a linked pull request that will never merge: closed
 * without merging, or gone from the provider. Only these let a new pull
 * request take the Task's link; an open, draft or merged one is never replaced.
 */
const REPLACEABLE_PR_STATES: readonly string[] = ['closed', TASK_PR_NOT_FOUND_STATE];

export interface LinkPullRequestInput {
    /** The platform user the verified delivery was attributed to. */
    userId: string;
    owner: string;
    repo: string;
    /** The delivery's `action` (`opened`, `edited`, `reopened`, `closed`, …). */
    action: string;
    /** The repository's default branch, as the delivery names it. */
    defaultBranch?: string | null;
    /**
     * The pull request's AUTHOR can write to the repository (an owner, member
     * or collaborator, or the platform's own App) and its head branch lives in
     * this repository, as the verified delivery says. Only such a pull request
     * is linked while it is open: on a public repository anyone can put
     * `[T-123]` in a title, and a linked pull request is the one the PR-status
     * sweep, the CI fix loop, the reviewer stage and the merge gate act on. A
     * MERGE needs no such proof, because merging takes write access. Absent
     * means untrusted.
     */
    authorTrusted?: boolean;
    pullRequest: {
        number: number;
        title?: string | null;
        body?: string | null;
        url?: string | null;
        /** `closed` fires for a merge and for an abandonment; only this tells them apart. */
        merged?: boolean;
        mergeCommitSha?: string | null;
        /** The branch the pull request targets. Absent: a merge links only. */
        baseBranch?: string | null;
    };
}

/** What happened to ONE Task a pull request names. */
export type LinkPullRequestOutcome =
    | {
          status: 'ignored';
          reason:
              | 'action'
              | 'untrusted-author'
              | 'error'
              | 'no-reference'
              | 'not-task-repository'
              | 'no-task'
              | 'task-finished'
              | 'different-pull-request'
              | 'pull-request-owned-by-another-task';
      }
    | {
          status: 'linked' | 'merged';
          taskId: string;
          taskSlug: string;
          /** False when the Task already carried this pull request (a redelivery). */
          changed: boolean;
      };

interface LinkContext {
    input: LinkPullRequestInput;
    merging: boolean;
    workIds: readonly string[];
    /** Every slug the pull request names (canonical `T-123`). */
    named: ReadonlySet<string>;
}

/**
 * Link a pull request to the Tasks its title or body NAMES (`[T-123]`,
 * `Closes T-123`) — every one of them, up to {@link TASK_PR_REFERENCE_MAX}.
 *
 * `TaskGitLinkService` finds a Task from the coordinates the platform's own
 * worktree wrote (`branchRef`, `prNumber`). A pull request opened any other
 * way — by a person, by an agent outside a fleet run, by another tool — has
 * neither, so it never linked and its Task stayed in the backlog after the
 * pull request merged. This is the second, explicit way in.
 *
 * Rules, all of them guards, each checked separately for every Task named:
 *
 *   * Owner-scoped, exactly as `TaskGitLinkService` is: the repository must be
 *     the TASK repository of one of the delivery owner's Works, and the Task
 *     named must be that user's own Task IN such a Work. A slug of another
 *     Work, or of another account, resolves to nothing.
 *   * A Task whose pull request is still alive (open, draft, merged, or not
 *     yet read) keeps it, and a pull request another Task already carries is
 *     not taken from it. A Task whose pull request was closed without merging
 *     (or is gone from the provider) takes the new one in its place, but only
 *     from a trusted author (`authorTrusted`), on a merge too.
 *   * One pull request is linked to ONE Task of a Work (review, approval and
 *     CI routing read it back by number). When it names several Tasks of the
 *     same Work, the first takes the link; the others are not linked, but its
 *     merge into the base completes each of them too.
 *   * Opened / edited / reopened writes `prNumber` / `prUrl` only (never
 *     `branchRef`, which belongs to the worktree path), so the PR-status
 *     sweep, CI chips and the review flow pick the pull request up — and
 *     only for a pull request whose author can write to the repository
 *     from a branch of it (`authorTrusted`). A merge needs no such proof.
 *     The board is told through `task.runtime_updated`.
 *   * Merged moves the Task to `done` through `syncTransition` — gated, and
 *     starting no agent work — and posts ONE system line in the Task chat,
 *     but only when the pull request merged into the Work's base branch or the
 *     repository's default branch. A merge into any other branch (a stacked or
 *     feature branch) has not reached the base yet: the link is recorded with
 *     `prState = 'merged'` (so the PR-status sweep, which completes a Task
 *     whose pull request it newly reads as merged, leaves it alone too) and
 *     the Task keeps its status. A later pull request that names it and
 *     merges into the base (the stack landing) completes it, keeping the
 *     merged link.
 *   * Closed without merging changes nothing. A `done` or `cancelled` Task is
 *     left alone.
 *   * Idempotent: a redelivery finds the pull request already linked and the
 *     Task already done, and writes and posts nothing.
 *
 * Never dispatches an agent run. Never throws: the caller is a webhook.
 */
@Injectable()
export class TaskPullRequestReferenceService {
    private readonly logger = new Logger(TaskPullRequestReferenceService.name);

    constructor(
        private readonly taskLinks: TaskGitLinkService,
        private readonly tasks: TaskRepository,
        private readonly tasksService: TasksService,
        private readonly chat: TaskChatService,
        private readonly works: WorkRepository,
        @Optional() private readonly domainEvents?: DomainEventPublisher,
    ) {}

    /** One outcome per Task the pull request names (a single `ignored` when it names none usable). */
    async linkFromPullRequest(input: LinkPullRequestInput): Promise<LinkPullRequestOutcome[]> {
        try {
            return await this.link(input);
        } catch (error) {
            this.logger.warn(
                `Linking ${input.owner}/${input.repo}#${input.pullRequest?.number} to a Task failed: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
            return [{ status: 'ignored', reason: 'error' }];
        }
    }

    private async link(input: LinkPullRequestInput): Promise<LinkPullRequestOutcome[]> {
        const { userId, owner, repo, action, pullRequest: pr } = input;
        const merging = action === 'closed' && pr.merged === true;
        if (!merging && !TASK_PR_LINK_ACTIONS.includes(action)) {
            return [{ status: 'ignored', reason: 'action' }];
        }
        if (!Number.isSafeInteger(pr.number) || pr.number < 1) {
            return [{ status: 'ignored', reason: 'action' }];
        }
        // An open pull request becomes the Task's only when its author can
        // write to the repository: otherwise a stranger's pull request titled
        // with an open Task's slug would be the one the platform polls, feeds
        // to the CI fix loop and the reviewer stage, and offers to merge.
        if (!merging && input.authorTrusted !== true) {
            return [{ status: 'ignored', reason: 'untrusted-author' }];
        }

        const references = extractTaskPrReferences({ title: pr.title, body: pr.body });
        if (references.length === 0) return [{ status: 'ignored', reason: 'no-reference' }];
        if (references.length >= TASK_PR_REFERENCE_MAX) {
            this.logger.log(
                `Pull request ${owner}/${repo}#${pr.number} names at least ${TASK_PR_REFERENCE_MAX} Tasks; only the first ${TASK_PR_REFERENCE_MAX} are read`,
            );
        }

        const workIds = await this.taskLinks.findTaskRepositoryWorkIds({ userId, owner, repo });
        if (workIds.length === 0) return [{ status: 'ignored', reason: 'not-task-repository' }];

        const named = new Set(references.map((reference) => reference.slug));
        const ctx: LinkContext = { input, merging, workIds, named };
        const outcomes: LinkPullRequestOutcome[] = [];
        for (const reference of references) {
            try {
                const outcome = await this.linkTask(ctx, reference.slug);
                if (outcome) outcomes.push(outcome);
            } catch (error) {
                // One Task failing must not stop the others the pull request names.
                this.logger.warn(
                    `Linking ${owner}/${repo}#${pr.number} to Task ${reference.slug} failed: ${
                        error instanceof Error ? error.message : String(error)
                    }`,
                );
                outcomes.push({ status: 'ignored', reason: 'error' });
            }
        }
        // A slug that is nobody's here — another Work's, another account's, a
        // typo — is skipped, not an error.
        return outcomes.length > 0 ? outcomes : [{ status: 'ignored', reason: 'no-task' }];
    }

    /** One named Task. Null when the slug is not a Task of the Works of this repository. */
    private async linkTask(ctx: LinkContext, slug: string): Promise<LinkPullRequestOutcome | null> {
        const { input, merging, workIds, named } = ctx;
        const { userId, owner, repo, pullRequest: pr } = input;

        const task = await this.tasks.findByUserAndSlug(userId, slug);
        if (!task?.workId || !workIds.includes(task.workId)) return null;

        if (task.status === TaskStatus.DONE || task.status === TaskStatus.CANCELLED) {
            return { status: 'ignored', reason: 'task-finished' };
        }

        // A merge that has not reached the base links only (see `mergedIntoBase`).
        const intoBase = merging && (await this.mergedIntoBase(task, input));
        const mergedElsewhere = merging && !intoBase;

        let changed = false;
        // Whether this Task carries the pull request once this step is done.
        let carries = task.prNumber === pr.number;
        // Whether it may take the pull request: it has none, or one that will never merge.
        let mayLink = !carries;
        const replacing = task.prNumber != null && !carries;
        if (replacing && !this.isReplaceable(task)) {
            // Its own pull request already merged — into a stacked or feature
            // branch, or into the base behind a gate that held the Task. It
            // keeps that link, and a merge into the base that names it
            // completes it: the change has now reached the base.
            if (!(intoBase && task.prState === 'merged')) {
                this.logger.debug(
                    `Task ${slug} already carries pull request #${task.prNumber}; not relinking it to ${owner}/${repo}#${pr.number}`,
                );
                return { status: 'ignored', reason: 'different-pull-request' };
            }
            mayLink = false;
        }
        // Taking a Task's link over needs a trusted author on EVERY action, a
        // merge included: a maintainer can merge a fork's pull request that
        // names a Task whose own pull request was only closed for a rebase.
        if (replacing && mayLink && input.authorTrusted !== true) {
            this.logger.debug(
                `Task ${slug}: an untrusted author's pull request ${owner}/${repo}#${pr.number} does not replace #${task.prNumber}`,
            );
            return { status: 'ignored', reason: 'untrusted-author' };
        }
        if (mayLink) {
            const holder = await this.tasks.findByWorkAndPrNumber(task.workId, pr.number);
            if (holder && holder.id !== task.id) {
                // One pull request is ONE Task's in a Work. When the holder is
                // another Task this same pull request names, this Task is not
                // linked, but a merge into the base still completes it below.
                if (!intoBase || !named.has(holder.slug)) {
                    this.logger.debug(
                        `Pull request ${owner}/${repo}#${pr.number} already belongs to Task ${holder.slug}; not linking it to ${slug}`,
                    );
                    return { status: 'ignored', reason: 'pull-request-owned-by-another-task' };
                }
            } else {
                const url = typeof pr.url === 'string' ? pr.url.trim() : '';
                await this.tasks.updateById(task.id, {
                    prNumber: pr.number,
                    prUrl:
                        url.startsWith('https://') && url.length <= PR_URL_MAX_CHARS ? url : null,
                    ...(replacing ? CLEARED_PR_STATUS_CACHE : {}),
                    // The sweep never re-reads a merged pull request, so it never
                    // completes the Task for a merge that has not reached the base.
                    ...(mergedElsewhere ? { prState: 'merged' } : {}),
                });
                if (replacing) {
                    this.logger.log(
                        `Task ${slug}: pull request #${task.prNumber} (${task.prState}) replaced by ${owner}/${repo}#${pr.number}`,
                    );
                }
                await this.recordLinked(task);
                carries = true;
                changed = true;
            }
        } else if (carries && mergedElsewhere && task.prState !== 'merged') {
            // Linked earlier (on open): record the merge for the same reason.
            await this.tasks.updateById(task.id, { prState: 'merged' });
            await this.recordLinked(task);
            changed = true;
        }

        if (!merging) return { status: 'linked', taskId: task.id, taskSlug: slug, changed };

        if (mergedElsewhere) {
            this.logger.debug(
                `Pull request ${owner}/${repo}#${pr.number} merged into ${
                    pr.baseBranch?.trim() || 'an unknown branch'
                }, not the base of the Work; Task ${slug} is linked and keeps its status`,
            );
            return { status: 'linked', taskId: task.id, taskSlug: slug, changed };
        }
        if (!carries) {
            this.logger.log(
                `Pull request ${owner}/${repo}#${pr.number} merged into the base; completing Task ${slug} without linking it`,
            );
        }

        const moved = await this.markDone(userId, task.id, slug);
        if (moved) {
            changed = true;
            await this.postMerged(userId, task.id, pr.number, pr.mergeCommitSha);
        }
        return { status: 'merged', taskId: task.id, taskSlug: slug, changed };
    }

    /** The Task's current pull request will never merge: closed unmerged, or not found. */
    private isReplaceable(task: Task): boolean {
        return typeof task.prState === 'string' && REPLACEABLE_PR_STATES.includes(task.prState);
    }

    /**
     * The pull request merged into the branch the Work's pull requests target
     * (`taskIsolationBaseBranch`) or the repository's default branch. Fails
     * closed: an unknown base is not the base.
     */
    private async mergedIntoBase(task: Task, input: LinkPullRequestInput): Promise<boolean> {
        const base = input.pullRequest.baseBranch?.trim();
        if (!base) return false;
        const defaultBranch = input.defaultBranch?.trim();
        if (isWorkBaseBranch(base, { defaultBranch })) return true;
        const work = await this.works.findById(task.workId as string);
        return isWorkBaseBranch(base, { configured: work?.taskIsolationBaseBranch });
    }

    /** `task.runtime_updated`, so the board shows the link without a reload. Best-effort. */
    private async recordLinked(before: Task): Promise<void> {
        const publisher = this.domainEvents;
        if (!publisher) return;
        try {
            await publisher.transaction((manager) =>
                publisher.runtime(manager, before.id, {
                    changedFields: ['runtime'],
                    previous: {
                        runtime: { prUrl: before.prUrl ?? null, prState: before.prState ?? null },
                    },
                    actor: { type: 'system', id: 'pr-task-link', label: null },
                }),
            );
        } catch (error) {
            this.logger.warn(
                `Could not record task.runtime_updated for task ${before.id}: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
        }
    }

    /** Move the Task to done, mirroring the status only. True when a hop landed. */
    private async markDone(userId: string, taskId: string, slug: string): Promise<boolean> {
        try {
            const result = await this.tasksService.syncTransition(userId, taskId, TaskStatus.DONE, {
                force: false,
            });
            return result.path.length > 0;
        } catch (error) {
            // A gate that stays closed (open blockers, a required approver) is
            // an answer, not a failure: the pull request stays linked and the
            // Task keeps its status for a person to resolve.
            this.logger.warn(
                `Task ${slug}: its pull request merged but it could not be moved to done: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
            return false;
        }
    }

    private async postMerged(
        userId: string,
        taskId: string,
        prNumber: number,
        mergeCommitSha?: string | null,
    ): Promise<void> {
        const sha = typeof mergeCommitSha === 'string' ? mergeCommitSha.trim().slice(0, 7) : '';
        try {
            await this.chat.post(userId, {
                taskId,
                authorType: 'system',
                authorId: null,
                body: `Pull request #${prNumber} was merged${sha ? ` (commit ${sha})` : ''}; moved this Task to Done.`,
            });
        } catch (error) {
            this.logger.warn(
                `Task ${taskId}: the pull-request-merged post failed: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
        }
    }
}
