import { GitHubPrTaskLinkService } from './github-pr-task-link.service';
import type { GitHubEventsBinding, GitHubWebhookBody } from './github-pr-review-bridge.service';

const binding: GitHubEventsBinding = {
    userId: 'u1',
    webhookSecret: 's',
    matchedBy: 'binding',
};

function delivery(overrides: Record<string, unknown> = {}, pr: Record<string, unknown> = {}) {
    return {
        action: 'opened',
        repository: { full_name: 'acme/widgets' },
        pull_request: {
            number: 7,
            title: 'fix: guard the empty list [T-42]',
            body: 'Closes T-42',
            html_url: 'https://github.com/acme/widgets/pull/7',
            merged: false,
            merge_commit_sha: null,
            ...pr,
        },
        ...overrides,
    } as unknown as GitHubWebhookBody;
}

describe('GitHubPrTaskLinkService', () => {
    let dispatcher: { registerConsumer: jest.Mock };
    let links: { linkFromPullRequest: jest.Mock };

    function makeSvc(): GitHubPrTaskLinkService {
        const svc = new GitHubPrTaskLinkService(dispatcher as never, links as never);
        jest.spyOn(
            (svc as never as { logger: Record<string, () => void> }).logger,
            'log',
        ).mockImplementation(() => undefined);
        return svc;
    }

    beforeEach(() => {
        dispatcher = { registerConsumer: jest.fn() };
        links = {
            linkFromPullRequest: jest.fn().mockResolvedValue({
                status: 'linked',
                taskId: 'task-42',
                taskSlug: 'T-42',
                changed: true,
            }),
        };
    });

    afterEach(() => jest.restoreAllMocks());

    it('registers itself on the one dispatcher for pull_request deliveries', () => {
        const svc = makeSvc();
        svc.onModuleInit();
        expect(dispatcher.registerConsumer).toHaveBeenCalledWith(svc);
        expect(svc.events).toEqual(['pull_request']);
    });

    it('hands the title, body and the verified owner to the link service', async () => {
        await makeSvc().handle(binding, 'pull_request', delivery());
        expect(links.linkFromPullRequest).toHaveBeenCalledWith({
            userId: 'u1',
            owner: 'acme',
            repo: 'widgets',
            action: 'opened',
            pullRequest: {
                number: 7,
                title: 'fix: guard the empty list [T-42]',
                body: 'Closes T-42',
                url: 'https://github.com/acme/widgets/pull/7',
                merged: false,
                mergeCommitSha: null,
            },
        });
    });

    it('passes a merge through with its commit', async () => {
        await makeSvc().handle(
            binding,
            'pull_request',
            delivery({ action: 'closed' }, { merged: true, merge_commit_sha: 'abc123' }),
        );
        expect(links.linkFromPullRequest.mock.calls[0][0]).toMatchObject({
            action: 'closed',
            pullRequest: { merged: true, mergeCommitSha: 'abc123' },
        });
    });

    it('acts for the binding user, never for a user named in the payload', async () => {
        await makeSvc().handle(
            binding,
            'pull_request',
            delivery({ sender: { login: 'mallory' }, userId: 'someone-else' }),
        );
        expect(links.linkFromPullRequest.mock.calls[0][0].userId).toBe('u1');
    });

    it.each([
        ['another event', 'issues', delivery()],
        ['a delivery with no action', 'pull_request', delivery({ action: undefined })],
        ['a delivery with no repository', 'pull_request', delivery({ repository: undefined })],
        ['a delivery with no pull request', 'pull_request', delivery({ pull_request: undefined })],
        ['a pull request with no number', 'pull_request', delivery({}, { number: undefined })],
    ])('does nothing for %s', async (_label, eventName, body) => {
        await expect(makeSvc().handle(binding, eventName, body)).resolves.toBeNull();
        expect(links.linkFromPullRequest).not.toHaveBeenCalled();
    });

    it('returns the link outcome', async () => {
        await expect(makeSvc().handle(binding, 'pull_request', delivery())).resolves.toEqual({
            status: 'linked',
            taskId: 'task-42',
            taskSlug: 'T-42',
            changed: true,
        });
    });
});
