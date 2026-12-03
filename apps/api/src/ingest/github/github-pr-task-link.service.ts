import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { TaskPullRequestReferenceService } from '@ever-works/agent/tasks-domain';
import type { LinkPullRequestOutcome } from '@ever-works/agent/tasks-domain';
import { config } from '../../config/constants';
import {
    pullRequestReviewTrust,
    type GitHubEventsBinding,
    type GitHubWebhookBody,
} from './github-pr-review-bridge.service';
import type { ReviewBotPolicy } from './github-review-bots';
import {
    GitHubWebhookDispatcherService,
    type GitHubWebhookConsumer,
} from './github-webhook-dispatcher.service';

/** The subset of a `pull_request` delivery the link reads (title and body included). */
interface GitHubPullRequestLinkBody {
    action?: string;
    repository?: { full_name?: string; default_branch?: string | null };
    pull_request?: {
        number?: number;
        title?: string | null;
        body?: string | null;
        html_url?: string;
        /** The branch the pull request targets. */
        base?: { ref?: string | null } | null;
        merged?: boolean;
        merge_commit_sha?: string | null;
    };
}

/**
 * Link a pull request to the Task its title or body names (`[T-123]`,
 * `Closes T-123`).
 *
 * A registered {@link GitHubWebhookConsumer} on the ONE GitHub receiver, so it
 * sees a `pull_request` delivery only after the signature verified and the
 * install binding attributed it to a platform user — the same footing as the
 * review bridge and the other intakes. All the rules (Task repository,
 * owner scope, replace only a dead pull request, merged into the base → done,
 * every Task the pull request names) live in
 * `TaskPullRequestReferenceService`; this class only reads the delivery.
 *
 * It starts no agent work and ingests nothing: redelivery is idempotent on the
 * Task's own state (the pull request already linked, the Task already done).
 */
@Injectable()
export class GitHubPrTaskLinkService implements OnModuleInit, GitHubWebhookConsumer {
    private readonly logger = new Logger(GitHubPrTaskLinkService.name);

    readonly events: readonly string[] = ['pull_request'];

    constructor(
        private readonly dispatcher: GitHubWebhookDispatcherService,
        private readonly links: TaskPullRequestReferenceService,
    ) {}

    onModuleInit(): void {
        this.dispatcher.registerConsumer(this);
    }

    /** Same operator allow-lists the review bridge classifies with. */
    private reviewBotPolicy(): ReviewBotPolicy {
        return {
            trusted: new Set(config.githubReviewBots.trustedLogins()),
            self: new Set(config.githubReviewBots.selfLogins()),
        };
    }

    async handle(
        binding: GitHubEventsBinding,
        eventName: string,
        body: GitHubWebhookBody,
    ): Promise<LinkPullRequestOutcome[] | null> {
        if (eventName !== 'pull_request') return null;
        const delivery = body as unknown as GitHubPullRequestLinkBody;
        const pr = delivery.pull_request;
        const [owner, repo] = (delivery.repository?.full_name ?? '').split('/');
        if (!delivery.action || !owner || !repo || !pr || typeof pr.number !== 'number') {
            return null;
        }
        const outcomes = await this.links.linkFromPullRequest({
            userId: binding.userId,
            owner,
            repo,
            action: delivery.action,
            defaultBranch: delivery.repository?.default_branch ?? null,
            // Linking an OPEN pull request needs an author who can write to
            // the repository, from a branch of it — the rule that gates the
            // automatic AI review. On a public repository anyone can open a
            // pull request titled `[T-123]`.
            authorTrusted: pullRequestReviewTrust(body, this.reviewBotPolicy()) === 'trusted',
            pullRequest: {
                number: pr.number,
                title: pr.title,
                body: pr.body,
                url: pr.html_url,
                merged: pr.merged === true,
                mergeCommitSha: pr.merge_commit_sha,
                baseBranch: pr.base?.ref ?? null,
            },
        });
        for (const outcome of outcomes) {
            if (outcome.status === 'ignored') continue;
            this.logger.log(
                `Pull request ${owner}/${repo}#${pr.number} ${outcome.status} Task ${outcome.taskSlug}${
                    outcome.changed ? '' : ' (already recorded)'
                }`,
            );
        }
        return outcomes;
    }
}
