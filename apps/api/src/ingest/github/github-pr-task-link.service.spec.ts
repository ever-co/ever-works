// The same heavy-tree doubles as `github-pr-intake.service.spec.ts`: the review bridge imports the
// webhook dispatcher, which imports the GitHub App sync service, whose module graph reaches the
// API's NotificationsModule → AuthModule → the ESM-only `better-auth`, which this CJS Jest cannot
// parse (this spec, added in #3480, never loaded).
jest.mock('@ever-works/agent/ingest', () => ({
    EventIngestService: class {},
    IngestInstallBindingRepository: class {},
}));
jest.mock('@ever-works/agent/pr-review', () => ({ PrReviewService: class {} }));
jest.mock('@ever-works/agent/plugins', () => ({
    PluginSettingsService: class {},
    UserPluginRepository: class {},
}));
jest.mock('@ever-works/agent/database', () => ({
    GitHubAppInstallationRepository: class {},
    GitHubAppUserLinkRepository: class {},
}));
jest.mock('../../integrations/github-app/github-app-sync.service', () => ({
    GitHubAppSyncService: class {},
}));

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
        repository: { full_name: 'acme/widgets', default_branch: 'main' },
        pull_request: {
            number: 7,
            base: { ref: 'develop' },
            title: 'fix: guard the empty list [T-42]',
            body: 'Closes T-42',
            html_url: 'https://github.com/acme/widgets/pull/7',
            merged: false,
            merge_commit_sha: null,
            user: { login: 'octocat', type: 'User' },
            author_association: 'MEMBER',
            head: { ref: 'fix/empty-list', repo: { full_name: 'acme/widgets' } },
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
            linkFromPullRequest: jest
                .fn()
                .mockResolvedValue([
                    { status: 'linked', taskId: 'task-42', taskSlug: 'T-42', changed: true },
                ]),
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
            defaultBranch: 'main',
            authorTrusted: true,
            pullRequest: {
                number: 7,
                title: 'fix: guard the empty list [T-42]',
                body: 'Closes T-42',
                url: 'https://github.com/acme/widgets/pull/7',
                merged: false,
                mergeCommitSha: null,
                baseBranch: 'develop',
            },
        });
    });

    it('hands the base branch of the pull request and the default branch of the repository', async () => {
        await makeSvc().handle(
            binding,
            'pull_request',
            delivery(
                { repository: { full_name: 'acme/widgets', default_branch: 'trunk' } },
                { base: { ref: 'feature/stack-1' } },
            ),
        );
        expect(links.linkFromPullRequest.mock.calls[0][0]).toMatchObject({
            defaultBranch: 'trunk',
            pullRequest: { baseBranch: 'feature/stack-1' },
        });
    });

    it('hands over no base branch when the delivery has none', async () => {
        await makeSvc().handle(binding, 'pull_request', delivery({}, { base: undefined }));
        expect(links.linkFromPullRequest.mock.calls[0][0].pullRequest.baseBranch).toBeNull();
    });

    it.each(['OWNER', 'MEMBER', 'COLLABORATOR'])(
        'trusts a %s whose branch lives in this repository',
        async (association) => {
            await makeSvc().handle(
                binding,
                'pull_request',
                delivery({}, { author_association: association }),
            );
            expect(links.linkFromPullRequest.mock.calls[0][0].authorTrusted).toBe(true);
        },
    );

    it.each([
        ['an outside contributor', { author_association: 'CONTRIBUTOR' }],
        ['a first-time contributor', { author_association: 'FIRST_TIME_CONTRIBUTOR' }],
        ['an author with no association', { author_association: 'NONE' }],
        ['a delivery with no association', { author_association: undefined }],
        [
            'a member whose branch lives in a fork',
            { head: { ref: 'fix/empty-list', repo: { full_name: 'mallory/widgets' } } },
        ],
        ['a pull request whose fork was deleted', { head: { ref: 'fix/empty-list', repo: null } }],
    ])('does not trust %s', async (_label, pr) => {
        await makeSvc().handle(binding, 'pull_request', delivery({}, pr));
        expect(links.linkFromPullRequest.mock.calls[0][0].authorTrusted).toBe(false);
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

    it('returns the link outcome of every Task the pull request names', async () => {
        const outcomes = [
            { status: 'linked', taskId: 'task-42', taskSlug: 'T-42', changed: true },
            { status: 'merged', taskId: 'task-43', taskSlug: 'T-43', changed: true },
        ];
        links.linkFromPullRequest.mockResolvedValue(outcomes);
        await expect(makeSvc().handle(binding, 'pull_request', delivery())).resolves.toEqual(
            outcomes,
        );
    });
});
