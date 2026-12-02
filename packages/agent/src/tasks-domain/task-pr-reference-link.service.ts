import { Injectable, Logger } from '@nestjs/common';
import { TaskRepository } from '../database/repositories/task.repository';
import { Task, TaskStatus } from '../entities/task.entity';
import { TaskChatService } from './task-chat.service';
import { TaskGitLinkService } from './task-git-link.service';
import { extractTaskPrReferences } from './task-pr-reference';
import { TasksService } from './tasks.service';

/** `pull_request` actions that LINK an open pull request to the Task it names. */
export const TASK_PR_LINK_ACTIONS: readonly string[] = ['opened', 'edited', 'reopened'];

/** `tasks.prUrl` is `varchar(512)`. */
const PR_URL_MAX_CHARS = 512;

export interface LinkPullRequestInput {
    /** The platform user the verified delivery was attributed to. */
    userId: string;
    owner: string;
    repo: string;
    /** The delivery's `action` (`opened`, `edited`, `reopened`, `closed`, …). */
    action: string;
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
    };
}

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

/**
 * Link a pull request to the Task its title or body NAMES (`[T-123]`,
 * `Closes T-123`).
 *
 * `TaskGitLinkService` finds a Task from the coordinates the platform's own
 * worktree wrote (`branchRef`, `prNumber`). A pull request opened any other
 * way — by a person, by an agent outside a fleet run, by another tool — has
 * neither, so it never linked and its Task stayed in the backlog after the
 * pull request merged. This is the second, explicit way in.
 *
 * Rules, all of them guards:
 *
 *   * Owner-scoped, exactly as `TaskGitLinkService` is: the repository must be
 *     the TASK repository of one of the delivery owner's Works, and the Task
 *     named must be that user's own Task IN such a Work. A slug of another
 *     Work, or of another account, resolves to nothing.
 *   * A Task that already has a DIFFERENT pull request keeps it, and a pull
 *     request another Task already carries is not taken from it.
 *   * Opened / edited / reopened writes `prNumber` / `prUrl` only (never
 *     `branchRef`, which belongs to the worktree path), so the PR-status
 *     sweep, CI chips and the review flow pick the pull request up — and
 *     only for a pull request whose author can write to the repository
 *     from a branch of it (`authorTrusted`). A merge needs no such proof.
 *   * Merged moves the Task to `done` through `syncTransition` — gated, and
 *     starting no agent work — and posts ONE system line in the Task chat.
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
    ) {}

    async linkFromPullRequest(input: LinkPullRequestInput): Promise<LinkPullRequestOutcome> {
        try {
            return await this.link(input);
        } catch (error) {
            this.logger.warn(
                `Linking ${input.owner}/${input.repo}#${input.pullRequest?.number} to a Task failed: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
            return { status: 'ignored', reason: 'error' };
        }
    }

    private async link(input: LinkPullRequestInput): Promise<LinkPullRequestOutcome> {
        const { userId, owner, repo, action, pullRequest: pr } = input;
        const merging = action === 'closed' && pr.merged === true;
        if (!merging && !TASK_PR_LINK_ACTIONS.includes(action)) {
            return { status: 'ignored', reason: 'action' };
        }
        if (!Number.isSafeInteger(pr.number) || pr.number < 1) {
            return { status: 'ignored', reason: 'action' };
        }
        // An open pull request becomes the Task's only when its author can
        // write to the repository: otherwise a stranger's pull request titled
        // with an open Task's slug would be the one the platform polls, feeds
        // to the CI fix loop and the reviewer stage, and offers to merge.
        if (!merging && input.authorTrusted !== true) {
            return { status: 'ignored', reason: 'untrusted-author' };
        }

        const references = extractTaskPrReferences({ title: pr.title, body: pr.body });
        if (references.length === 0) return { status: 'ignored', reason: 'no-reference' };

        const workIds = await this.taskLinks.findTaskRepositoryWorkIds({ userId, owner, repo });
        if (workIds.length === 0) return { status: 'ignored', reason: 'not-task-repository' };

        // The first reference that is a Task of one of those Works. A slug that
        // is nobody's here — another Work's, another account's, a typo — is
        // skipped, not an error.
        let task: Task | null = null;
        for (const reference of references) {
            const candidate = await this.tasks.findByUserAndSlug(userId, reference.slug);
            if (candidate?.workId && workIds.includes(candidate.workId)) {
                task = candidate;
                break;
            }
        }
        if (!task) return { status: 'ignored', reason: 'no-task' };
        const slug = task.slug;

        if (task.status === TaskStatus.DONE || task.status === TaskStatus.CANCELLED) {
            return { status: 'ignored', reason: 'task-finished' };
        }

        let changed = false;
        if (task.prNumber != null && task.prNumber !== pr.number) {
            this.logger.debug(
                `Task ${slug} already carries pull request #${task.prNumber}; not relinking it to ${owner}/${repo}#${pr.number}`,
            );
            return { status: 'ignored', reason: 'different-pull-request' };
        }
        if (task.prNumber == null) {
            const holder = await this.tasks.findByWorkAndPrNumber(task.workId as string, pr.number);
            if (holder && holder.id !== task.id) {
                this.logger.debug(
                    `Pull request ${owner}/${repo}#${pr.number} already belongs to Task ${holder.slug}; not linking it to ${slug}`,
                );
                return { status: 'ignored', reason: 'pull-request-owned-by-another-task' };
            }
            const url = typeof pr.url === 'string' ? pr.url.trim() : '';
            await this.tasks.updateById(task.id, {
                prNumber: pr.number,
                prUrl: url.startsWith('https://') && url.length <= PR_URL_MAX_CHARS ? url : null,
            });
            changed = true;
        }

        if (!merging) return { status: 'linked', taskId: task.id, taskSlug: slug, changed };

        const moved = await this.markDone(userId, task.id, slug);
        if (moved) {
            changed = true;
            await this.postMerged(userId, task.id, pr.number, pr.mergeCommitSha);
        }
        return { status: 'merged', taskId: task.id, taskSlug: slug, changed };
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
