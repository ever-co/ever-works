import { TaskStatus } from '../../entities/task.entity';
import {
    TaskPullRequestReferenceService,
    type LinkPullRequestInput,
} from '../task-pr-reference-link.service';

/**
 * A pull request that NAMES a Task (`[T-123]` in the title, `Closes T-123` in
 * the body) links to it, and its merge moves the Task to done — with no agent
 * run, only in the Work whose Task repository this is, and idempotently.
 */
describe('TaskPullRequestReferenceService', () => {
    let taskLinks: { findTaskRepositoryWorkIds: jest.Mock };
    let tasks: {
        findByUserAndSlug: jest.Mock;
        findByWorkAndPrNumber: jest.Mock;
        updateById: jest.Mock;
    };
    let tasksService: { syncTransition: jest.Mock };
    let chat: { post: jest.Mock };
    let works: { findById: jest.Mock };
    let domainEvents: { transaction: jest.Mock; runtime: jest.Mock };

    /** The Task `T-42` of Work `work-1`, not yet linked to any pull request. */
    let task: Record<string, unknown>;

    const PR_URL = 'https://github.com/acme/widgets/pull/7';

    function input(overrides: Partial<LinkPullRequestInput> = {}): LinkPullRequestInput {
        return {
            userId: 'u1',
            owner: 'acme',
            repo: 'widgets',
            action: 'opened',
            defaultBranch: 'main',
            authorTrusted: true,
            pullRequest: {
                number: 7,
                title: 'fix: guard the empty list [T-42]',
                body: '',
                url: PR_URL,
                merged: false,
            },
            ...overrides,
        };
    }

    function merged(pullRequest: Partial<LinkPullRequestInput['pullRequest']> = {}) {
        return input({
            action: 'closed',
            pullRequest: {
                number: 7,
                title: 'fix: guard the empty list [T-42]',
                body: '',
                url: PR_URL,
                merged: true,
                mergeCommitSha: 'abcdef0123456789',
                baseBranch: 'develop',
                ...pullRequest,
            },
        });
    }

    function makeSvc(): TaskPullRequestReferenceService {
        const svc = new TaskPullRequestReferenceService(
            taskLinks as never,
            tasks as never,
            tasksService as never,
            chat as never,
            works as never,
            domainEvents as never,
        );
        for (const level of ['warn', 'log', 'debug'] as const) {
            jest.spyOn(
                (svc as never as { logger: Record<string, () => void> }).logger,
                level,
            ).mockImplementation(() => undefined);
        }
        return svc;
    }

    /** The outcome for the first Task the pull request names. */
    async function linkOne(i: LinkPullRequestInput) {
        return (await makeSvc().linkFromPullRequest(i))[0];
    }

    beforeEach(() => {
        task = {
            id: 'task-42',
            slug: 'T-42',
            userId: 'u1',
            workId: 'work-1',
            status: TaskStatus.IN_REVIEW,
            prNumber: null,
            prUrl: null,
        };
        taskLinks = { findTaskRepositoryWorkIds: jest.fn().mockResolvedValue(['work-1']) };
        tasks = {
            findByUserAndSlug: jest.fn(async (_user: string, slug: string) =>
                slug === 'T-42' ? { ...task } : null,
            ),
            findByWorkAndPrNumber: jest.fn().mockResolvedValue(null),
            updateById: jest.fn().mockResolvedValue(undefined),
        };
        tasksService = {
            syncTransition: jest.fn().mockResolvedValue({
                task: {},
                from: TaskStatus.IN_REVIEW,
                path: [TaskStatus.DONE],
            }),
        };
        chat = { post: jest.fn().mockResolvedValue({}) };
        works = { findById: jest.fn().mockResolvedValue({ taskIsolationBaseBranch: 'develop' }) };
        domainEvents = {
            transaction: jest.fn(async (fn: (m: unknown) => Promise<void>) => fn({})),
            runtime: jest.fn().mockResolvedValue(undefined),
        };
    });

    afterEach(() => jest.restoreAllMocks());

    describe('linking', () => {
        it('links a pull request whose TITLE names the Task', async () => {
            await expect(linkOne(input())).resolves.toEqual({
                status: 'linked',
                taskId: 'task-42',
                taskSlug: 'T-42',
                changed: true,
            });
            expect(tasks.updateById).toHaveBeenCalledWith('task-42', {
                prNumber: 7,
                prUrl: PR_URL,
            });
        });

        it('links a pull request whose BODY has a closing keyword line', async () => {
            const outcome = await linkOne(
                input({
                    pullRequest: {
                        number: 7,
                        title: 'fix: guard the empty list',
                        body: 'Guards it.\n\nfixes T-42\n',
                        url: PR_URL,
                    },
                }),
            );
            expect(outcome).toMatchObject({ status: 'linked', taskSlug: 'T-42' });
            expect(tasks.updateById).toHaveBeenCalledWith('task-42', {
                prNumber: 7,
                prUrl: PR_URL,
            });
        });

        it.each(['opened', 'edited', 'reopened'])('links on %s', async (action) => {
            const outcome = await linkOne(input({ action }));
            expect(outcome).toMatchObject({ status: 'linked' });
        });

        it('writes the pull request only: never the branch, never a status', async () => {
            await linkOne(input());
            const patch = tasks.updateById.mock.calls[0][1];
            expect(Object.keys(patch).sort()).toEqual(['prNumber', 'prUrl']);
            expect(tasksService.syncTransition).not.toHaveBeenCalled();
            expect(chat.post).not.toHaveBeenCalled();
        });

        it('skips a reference that is not a Task here and links the next one', async () => {
            const outcome = await linkOne(
                input({
                    pullRequest: {
                        number: 7,
                        title: 'fix [T-999]',
                        body: 'Closes T-42',
                        url: PR_URL,
                    },
                }),
            );
            expect(outcome).toMatchObject({ status: 'linked', taskSlug: 'T-42' });
        });

        it('stores no prUrl that is not an https URL', async () => {
            await linkOne(
                input({
                    pullRequest: {
                        number: 7,
                        title: '[T-42]',
                        url: 'javascript:alert(1)',
                    },
                }),
            );
            expect(tasks.updateById).toHaveBeenCalledWith('task-42', {
                prNumber: 7,
                prUrl: null,
            });
        });
    });

    describe('who opened the pull request', () => {
        // On a public repository anyone can open a pull request titled with an
        // open Task's slug. A linked pull request is the one the PR-status sweep,
        // the CI fix loop, the reviewer stage and the merge gate act on, so an
        // OPEN one links only when its author can write to the repository.
        it.each(['opened', 'edited', 'reopened'])(
            'does not link an untrusted author on %s, and reads nothing',
            async (action) => {
                await expect(linkOne(input({ action, authorTrusted: false }))).resolves.toEqual({
                    status: 'ignored',
                    reason: 'untrusted-author',
                });
                expect(taskLinks.findTaskRepositoryWorkIds).not.toHaveBeenCalled();
                expect(tasks.findByUserAndSlug).not.toHaveBeenCalled();
                expect(tasks.updateById).not.toHaveBeenCalled();
            },
        );

        it('treats a missing trust answer as untrusted (fails closed)', async () => {
            const unanswered = input();
            delete unanswered.authorTrusted;
            await expect(linkOne(unanswered)).resolves.toEqual({
                status: 'ignored',
                reason: 'untrusted-author',
            });
            expect(tasks.updateById).not.toHaveBeenCalled();
        });

        it("still completes the Task when an outside author's pull request is MERGED", async () => {
            // Merging takes write access: the person who merged is the authority.
            await expect(linkOne({ ...merged(), authorTrusted: false })).resolves.toMatchObject({
                status: 'merged',
                taskSlug: 'T-42',
                changed: true,
            });
            expect(tasksService.syncTransition).toHaveBeenCalledTimes(1);
        });
    });

    describe('scope', () => {
        it('ignores a slug that exists in no Work of this repository (another Work)', async () => {
            task.workId = 'work-OTHER';
            await expect(linkOne(input())).resolves.toEqual({
                status: 'ignored',
                reason: 'no-task',
            });
            expect(tasks.updateById).not.toHaveBeenCalled();
        });

        it('looks a slug up for the delivery owner only (another account)', async () => {
            tasks.findByUserAndSlug.mockResolvedValue(null);
            await expect(linkOne(input())).resolves.toEqual({
                status: 'ignored',
                reason: 'no-task',
            });
            expect(tasks.findByUserAndSlug).toHaveBeenCalledWith('u1', 'T-42');
            expect(tasks.updateById).not.toHaveBeenCalled();
        });

        it('ignores a Task that has no Work at all', async () => {
            task.workId = null;
            await expect(linkOne(input())).resolves.toMatchObject({
                status: 'ignored',
                reason: 'no-task',
            });
        });

        it('does nothing in a repository that is not a Task repository of the owner', async () => {
            taskLinks.findTaskRepositoryWorkIds.mockResolvedValue([]);
            await expect(linkOne(input())).resolves.toEqual({
                status: 'ignored',
                reason: 'not-task-repository',
            });
            expect(tasks.findByUserAndSlug).not.toHaveBeenCalled();
            expect(tasks.updateById).not.toHaveBeenCalled();
        });

        it('asks for the Works of exactly the owner and repository of the delivery', async () => {
            await linkOne(input());
            expect(taskLinks.findTaskRepositoryWorkIds).toHaveBeenCalledWith({
                userId: 'u1',
                owner: 'acme',
                repo: 'widgets',
            });
        });

        it('does nothing for a pull request that names no Task', async () => {
            await expect(
                linkOne(
                    input({ pullRequest: { number: 7, title: 'chore: bump', body: 'See T-42' } }),
                ),
            ).resolves.toEqual({ status: 'ignored', reason: 'no-reference' });
            expect(taskLinks.findTaskRepositoryWorkIds).not.toHaveBeenCalled();
        });
    });

    describe('a pull request that is already recorded', () => {
        it('does not overwrite a different prNumber, and records nothing', async () => {
            task.prNumber = 3;
            task.prUrl = 'https://github.com/acme/widgets/pull/3';
            await expect(linkOne(input())).resolves.toEqual({
                status: 'ignored',
                reason: 'different-pull-request',
            });
            expect(tasks.updateById).not.toHaveBeenCalled();
            expect(tasksService.syncTransition).not.toHaveBeenCalled();
            expect(chat.post).not.toHaveBeenCalled();
        });

        it('does not move a Task to done for the merge of a DIFFERENT pull request', async () => {
            task.prNumber = 3;
            await expect(linkOne(merged())).resolves.toMatchObject({
                status: 'ignored',
            });
            expect(tasksService.syncTransition).not.toHaveBeenCalled();
        });

        it('does not take a pull request another Task already carries', async () => {
            tasks.findByWorkAndPrNumber.mockResolvedValue({ id: 'task-other', slug: 'T-1' });
            await expect(linkOne(input())).resolves.toEqual({
                status: 'ignored',
                reason: 'pull-request-owned-by-another-task',
            });
            expect(tasks.updateById).not.toHaveBeenCalled();
        });

        it('is a no-op when the Task already has this pull request (a redelivery)', async () => {
            task.prNumber = 7;
            await expect(linkOne(input())).resolves.toEqual({
                status: 'linked',
                taskId: 'task-42',
                taskSlug: 'T-42',
                changed: false,
            });
            expect(tasks.updateById).not.toHaveBeenCalled();
            expect(chat.post).not.toHaveBeenCalled();
        });
    });

    describe('merged', () => {
        it('links, moves the Task to done and posts one system line naming the PR and commit', async () => {
            await expect(linkOne(merged())).resolves.toEqual({
                status: 'merged',
                taskId: 'task-42',
                taskSlug: 'T-42',
                changed: true,
            });
            expect(tasks.updateById).toHaveBeenCalledWith('task-42', {
                prNumber: 7,
                prUrl: PR_URL,
            });
            expect(tasksService.syncTransition).toHaveBeenCalledTimes(1);
            expect(tasksService.syncTransition).toHaveBeenCalledWith(
                'u1',
                'task-42',
                TaskStatus.DONE,
                { force: false },
            );
            expect(chat.post).toHaveBeenCalledTimes(1);
            const [userId, message] = chat.post.mock.calls[0];
            expect(userId).toBe('u1');
            expect(message).toMatchObject({
                taskId: 'task-42',
                authorType: 'system',
                authorId: null,
            });
            expect(message.body).toContain('#7');
            expect(message.body).toContain('abcdef0');
        });

        it('mirrors the status only: the sole move is syncTransition, never forced', async () => {
            // The service holds no dispatcher or run-steering dependency; the only way it
            // moves a Task is `syncTransition`, which starts no agent work. It passes no
            // `force` (the approver gate stands) and no actor that would change a gate.
            await linkOne(merged());
            expect(tasksService.syncTransition.mock.calls[0][3]).toEqual({ force: false });
        });

        it('moves a Task linked earlier by an opened event', async () => {
            task.prNumber = 7;
            await expect(linkOne(merged())).resolves.toMatchObject({
                status: 'merged',
                changed: true,
            });
            expect(tasks.updateById).not.toHaveBeenCalled();
            expect(tasksService.syncTransition).toHaveBeenCalledTimes(1);
        });

        it('is a no-op on redelivery: the Task is already done', async () => {
            task.prNumber = 7;
            task.status = TaskStatus.DONE;
            await expect(linkOne(merged())).resolves.toEqual({
                status: 'ignored',
                reason: 'task-finished',
            });
            expect(tasksService.syncTransition).not.toHaveBeenCalled();
            expect(chat.post).not.toHaveBeenCalled();
        });

        it('posts nothing when another path moved the Task first (no hop landed)', async () => {
            tasksService.syncTransition.mockResolvedValue({
                task: {},
                from: TaskStatus.DONE,
                path: [],
            });
            await expect(linkOne(merged())).resolves.toMatchObject({
                status: 'merged',
            });
            expect(chat.post).not.toHaveBeenCalled();
        });

        it('keeps the pull request linked and posts nothing when a gate refuses done', async () => {
            tasksService.syncTransition.mockRejectedValue(new Error('transition_blocked'));
            await expect(linkOne(merged())).resolves.toMatchObject({
                status: 'merged',
                changed: true,
            });
            expect(tasks.updateById).toHaveBeenCalledTimes(1);
            expect(chat.post).not.toHaveBeenCalled();
        });

        it('still reports the move when the chat line cannot be posted', async () => {
            chat.post.mockRejectedValue(new Error('chat down'));
            await expect(linkOne(merged())).resolves.toMatchObject({
                status: 'merged',
            });
        });

        it('posts a line without a commit when the delivery has none', async () => {
            await linkOne(merged({ mergeCommitSha: null }));
            expect(chat.post.mock.calls[0][1].body).toBe(
                'Pull request #7 was merged; moved this Task to Done.',
            );
        });
    });

    describe('closed without merging', () => {
        it('changes nothing: no link, no status, no post', async () => {
            await expect(
                linkOne(
                    input({
                        action: 'closed',
                        pullRequest: { ...input().pullRequest, merged: false },
                    }),
                ),
            ).resolves.toEqual({ status: 'ignored', reason: 'action' });
            expect(tasks.updateById).not.toHaveBeenCalled();
            expect(tasksService.syncTransition).not.toHaveBeenCalled();
            expect(chat.post).not.toHaveBeenCalled();
        });
    });

    describe('Tasks that are finished', () => {
        it.each([TaskStatus.DONE, TaskStatus.CANCELLED])(
            'leaves a %s Task alone',
            async (status) => {
                task.status = status;
                await expect(linkOne(merged())).resolves.toEqual({
                    status: 'ignored',
                    reason: 'task-finished',
                });
                expect(tasks.updateById).not.toHaveBeenCalled();
                expect(tasksService.syncTransition).not.toHaveBeenCalled();
            },
        );
    });

    describe('other actions', () => {
        it.each(['synchronize', 'labeled', 'ready_for_review', 'assigned'])(
            'ignores %s',
            async (action) => {
                await expect(linkOne(input({ action }))).resolves.toEqual({
                    status: 'ignored',
                    reason: 'action',
                });
                expect(tasks.findByUserAndSlug).not.toHaveBeenCalled();
            },
        );

        it('ignores a pull request number that is not a positive integer', async () => {
            await expect(
                linkOne(input({ pullRequest: { number: 0, title: '[T-42]' } })),
            ).resolves.toMatchObject({ status: 'ignored' });
            expect(tasks.updateById).not.toHaveBeenCalled();
        });
    });

    describe('a merge completes the Task only when it reaches the base', () => {
        it('links but does not complete a merge into a stacked or feature branch', async () => {
            await expect(linkOne(merged({ baseBranch: 'feature/stack-1' }))).resolves.toMatchObject(
                { status: 'linked', taskSlug: 'T-42', changed: true },
            );
            // `prState = 'merged'`: the PR-status sweep never re-reads it, so it
            // cannot complete the Task behind the base gate's back.
            expect(tasks.updateById).toHaveBeenCalledWith('task-42', {
                prNumber: 7,
                prUrl: PR_URL,
                prState: 'merged',
            });
            expect(tasksService.syncTransition).not.toHaveBeenCalled();
            expect(chat.post).not.toHaveBeenCalled();
        });

        it('completes a merge into the Work base branch', async () => {
            works.findById.mockResolvedValue({ taskIsolationBaseBranch: 'release' });
            await expect(linkOne(merged({ baseBranch: 'release' }))).resolves.toMatchObject({
                status: 'merged',
            });
            expect(tasksService.syncTransition).toHaveBeenCalledTimes(1);
        });

        it("completes a merge into the repository's default branch", async () => {
            await expect(linkOne(merged({ baseBranch: 'main' }))).resolves.toMatchObject({
                status: 'merged',
            });
            expect(tasksService.syncTransition).toHaveBeenCalledTimes(1);
        });

        it('completes a merge into the default branch when the Work has no base branch', async () => {
            works.findById.mockResolvedValue({ taskIsolationBaseBranch: null });
            await expect(linkOne(merged({ baseBranch: 'main' }))).resolves.toMatchObject({
                status: 'merged',
            });
        });

        it('fails closed when the delivery names no base branch', async () => {
            await expect(linkOne(merged({ baseBranch: null }))).resolves.toMatchObject({
                status: 'linked',
            });
            expect(tasksService.syncTransition).not.toHaveBeenCalled();
        });

        it('leaves a Task that was linked earlier in its status after a merge into another branch', async () => {
            task.prNumber = 7;
            task.prState = 'open';
            await expect(linkOne(merged({ baseBranch: 'feature/x' }))).resolves.toEqual({
                status: 'linked',
                taskId: 'task-42',
                taskSlug: 'T-42',
                changed: true,
            });
            // Recorded as merged, so the sweep does not complete it either.
            expect(tasks.updateById).toHaveBeenCalledWith('task-42', { prState: 'merged' });
            expect(tasksService.syncTransition).not.toHaveBeenCalled();
        });

        it('writes nothing on a redelivery of a merge into another branch', async () => {
            task.prNumber = 7;
            task.prState = 'merged';
            await expect(linkOne(merged({ baseBranch: 'feature/x' }))).resolves.toMatchObject({
                status: 'linked',
                changed: false,
            });
            expect(tasks.updateById).not.toHaveBeenCalled();
            expect(tasksService.syncTransition).not.toHaveBeenCalled();
        });

        it('completes the Task when a later pull request that names it lands the stack on the base', async () => {
            // #3 merged into a feature branch earlier; #7 (feature → develop) lands it.
            task.prNumber = 3;
            task.prState = 'merged';
            await expect(linkOne(merged({ baseBranch: 'develop' }))).resolves.toMatchObject({
                status: 'merged',
                taskSlug: 'T-42',
                changed: true,
            });
            expect(tasks.updateById).not.toHaveBeenCalled();
            expect(tasksService.syncTransition).toHaveBeenCalledTimes(1);
        });

        it('does not complete a Task whose own pull request merged when the later one is not into the base', async () => {
            task.prNumber = 3;
            task.prState = 'merged';
            await expect(linkOne(merged({ baseBranch: 'feature/y' }))).resolves.toEqual({
                status: 'ignored',
                reason: 'different-pull-request',
            });
            expect(tasksService.syncTransition).not.toHaveBeenCalled();
        });

        it('does not complete a Task whose own pull request is still open', async () => {
            task.prNumber = 3;
            task.prState = 'open';
            await expect(linkOne(merged({ baseBranch: 'develop' }))).resolves.toEqual({
                status: 'ignored',
                reason: 'different-pull-request',
            });
            expect(tasksService.syncTransition).not.toHaveBeenCalled();
        });
    });

    describe('a replacement pull request', () => {
        beforeEach(() => {
            task.prNumber = 3;
            task.prUrl = 'https://github.com/acme/widgets/pull/3';
        });

        it.each(['closed', 'not_found'])(
            'replaces a linked pull request whose state is %s',
            async (prState) => {
                task.prState = prState;
                await expect(linkOne(input())).resolves.toEqual({
                    status: 'linked',
                    taskId: 'task-42',
                    taskSlug: 'T-42',
                    changed: true,
                });
                expect(tasks.updateById).toHaveBeenCalledWith('task-42', {
                    prNumber: 7,
                    prUrl: PR_URL,
                    prState: null,
                    ciState: null,
                    ciCheckedAt: null,
                    prChecks: null,
                    prHeadSha: null,
                    prReadRetryAt: null,
                    prNotFoundSince: null,
                });
            },
        );

        it.each(['open', 'draft', 'merged', null, undefined])(
            'never replaces a linked pull request whose state is %s',
            async (prState) => {
                task.prState = prState;
                await expect(linkOne(input())).resolves.toEqual({
                    status: 'ignored',
                    reason: 'different-pull-request',
                });
                expect(tasks.updateById).not.toHaveBeenCalled();
            },
        );

        it('does not let an untrusted author replace the link', async () => {
            task.prState = 'closed';
            await expect(linkOne(input({ authorTrusted: false }))).resolves.toEqual({
                status: 'ignored',
                reason: 'untrusted-author',
            });
            expect(tasks.updateById).not.toHaveBeenCalled();
        });

        it('does not let an untrusted author replace the link with a merged pull request', async () => {
            // A maintainer merging a fork's pull request is not the Task's owner
            // choosing it: the closed link stays and the Task keeps its status.
            task.prState = 'closed';
            await expect(
                linkOne({ ...merged({ baseBranch: 'develop' }), authorTrusted: false }),
            ).resolves.toEqual({
                status: 'ignored',
                reason: 'untrusted-author',
            });
            expect(tasks.updateById).not.toHaveBeenCalled();
            expect(tasksService.syncTransition).not.toHaveBeenCalled();
        });

        it('does not take a pull request another Task carries', async () => {
            task.prState = 'closed';
            tasks.findByWorkAndPrNumber.mockResolvedValue({ id: 'task-other', slug: 'T-1' });
            await expect(linkOne(input())).resolves.toEqual({
                status: 'ignored',
                reason: 'pull-request-owned-by-another-task',
            });
            expect(tasks.updateById).not.toHaveBeenCalled();
        });

        it('completes the Task when the replacement merges into the base', async () => {
            task.prState = 'closed';
            await expect(linkOne(merged())).resolves.toMatchObject({
                status: 'merged',
                changed: true,
            });
            expect(tasks.updateById).toHaveBeenCalledTimes(1);
            expect(tasksService.syncTransition).toHaveBeenCalledTimes(1);
        });
    });

    describe('a pull request that names several Tasks', () => {
        const names = (title: string, body = '') =>
            input({ pullRequest: { number: 7, title, body, url: PR_URL } });

        let rowsForSlugs: Record<string, Record<string, unknown>>;

        beforeEach(() => {
            rowsForSlugs = {
                'T-42': task,
                'T-43': { ...task, id: 'task-43', slug: 'T-43' },
                'T-44': { ...task, id: 'task-44', slug: 'T-44', workId: 'work-OTHER' },
                'T-45': { ...task, id: 'task-45', slug: 'T-45', status: TaskStatus.DONE },
            };
            const rows = rowsForSlugs;
            tasks.findByUserAndSlug.mockImplementation(async (_u: string, slug: string) =>
                rows[slug] ? { ...rows[slug] } : null,
            );
            // Task 43 and the pull request 7: nobody holds it.
        });

        /** Task 43 lives in a second Work whose Task repository is this one too. */
        function sharedRepository(): void {
            rowsForSlugs['T-43'] = { ...task, id: 'task-43', slug: 'T-43', workId: 'work-2' };
            taskLinks.findTaskRepositoryWorkIds.mockResolvedValue(['work-1', 'work-2']);
        }

        /** `findByWorkAndPrNumber` answers from what `updateById` wrote, as the table does. */
        function holdLinks(): void {
            const linked = new Map<string, { id: string; slug: string }>();
            tasks.updateById.mockImplementation(
                async (id: string, patch: { prNumber?: number }) => {
                    if (patch.prNumber != null) {
                        linked.set(`work-1#${patch.prNumber}`, { id, slug: `T-${id.slice(5)}` });
                    }
                },
            );
            tasks.findByWorkAndPrNumber.mockImplementation(
                async (workId: string, prNumber: number) =>
                    linked.get(`${workId}#${prNumber}`) ?? null,
            );
        }

        it('links the first Task of a Work only: one pull request is one Task in a Work', async () => {
            holdLinks();
            const outcomes = await makeSvc().linkFromPullRequest(names('fix [T-42] [T-43]'));
            expect(outcomes).toEqual([
                { status: 'linked', taskId: 'task-42', taskSlug: 'T-42', changed: true },
                { status: 'ignored', reason: 'pull-request-owned-by-another-task' },
            ]);
            expect(tasks.updateById).toHaveBeenCalledTimes(1);
        });

        it('completes every Task of the same Work when the pull request merges into the base', async () => {
            holdLinks();
            const outcomes = await makeSvc().linkFromPullRequest(
                merged({ title: 'fix [T-42] [T-43]' }),
            );
            expect(outcomes).toEqual([
                { status: 'merged', taskId: 'task-42', taskSlug: 'T-42', changed: true },
                { status: 'merged', taskId: 'task-43', taskSlug: 'T-43', changed: true },
            ]);
            // Only Task 42 carries the pull request; both are done.
            expect(tasks.updateById).toHaveBeenCalledTimes(1);
            expect(tasksService.syncTransition).toHaveBeenCalledTimes(2);
        });

        it('completes nothing for a Task of the same Work when the merge is not into the base', async () => {
            holdLinks();
            const outcomes = await makeSvc().linkFromPullRequest(
                merged({ title: 'fix [T-42] [T-43]', baseBranch: 'feature/x' }),
            );
            expect(outcomes.map((o) => o.status)).toEqual(['linked', 'ignored']);
            expect(tasksService.syncTransition).not.toHaveBeenCalled();
        });

        it('does not complete a Task whose pull request number another Task it does NOT name holds', async () => {
            tasks.findByWorkAndPrNumber.mockResolvedValue({ id: 'task-1', slug: 'T-1' });
            await expect(linkOne(merged({ title: 'fix [T-42]' }))).resolves.toEqual({
                status: 'ignored',
                reason: 'pull-request-owned-by-another-task',
            });
            expect(tasksService.syncTransition).not.toHaveBeenCalled();
        });

        it('links every Task, each separately, when each is in its own Work of this repository', async () => {
            sharedRepository();
            const outcomes = await makeSvc().linkFromPullRequest(
                names('fix [T-42]', 'Closes T-43'),
            );
            expect(outcomes).toEqual([
                { status: 'linked', taskId: 'task-42', taskSlug: 'T-42', changed: true },
                { status: 'linked', taskId: 'task-43', taskSlug: 'T-43', changed: true },
            ]);
            expect(tasks.updateById).toHaveBeenCalledWith('task-42', expect.any(Object));
            expect(tasks.updateById).toHaveBeenCalledWith('task-43', expect.any(Object));
        });

        it('completes every Task when the pull request merges into the base', async () => {
            sharedRepository();
            const outcomes = await makeSvc().linkFromPullRequest(
                merged({ title: 'fix [T-42] [T-43]' }),
            );
            expect(outcomes.map((o) => o.status)).toEqual(['merged', 'merged']);
            expect(tasksService.syncTransition).toHaveBeenCalledTimes(2);
            expect(chat.post).toHaveBeenCalledTimes(2);
        });

        it('checks scope and status per Task: another Work and a finished Task are skipped', async () => {
            const outcomes = await makeSvc().linkFromPullRequest(names('[T-44] [T-45] [T-42]', ''));
            expect(outcomes).toEqual([
                { status: 'ignored', reason: 'task-finished' },
                { status: 'linked', taskId: 'task-42', taskSlug: 'T-42', changed: true },
            ]);
            expect(tasks.updateById).toHaveBeenCalledTimes(1);
        });

        it('keeps going when one Task fails', async () => {
            tasks.updateById.mockRejectedValueOnce(new Error('db down'));
            const outcomes = await makeSvc().linkFromPullRequest(names('[T-42] [T-43]'));
            expect(outcomes).toEqual([
                { status: 'ignored', reason: 'error' },
                { status: 'linked', taskId: 'task-43', taskSlug: 'T-43', changed: true },
            ]);
        });

        it('reads at most ten Tasks and logs the cap', async () => {
            const lookups: string[] = [];
            tasks.findByUserAndSlug.mockImplementation(async (_u: string, slug: string) => {
                lookups.push(slug);
                return null;
            });
            const svc = makeSvc();
            const title = Array.from({ length: 25 }, (_, i) => `[T-${i + 1}]`).join(' ');
            await svc.linkFromPullRequest(names(title));
            expect(lookups).toHaveLength(10);
            expect(
                (svc as never as { logger: { log: jest.Mock } }).logger.log,
            ).toHaveBeenCalledWith(expect.stringContaining('at least 10 Tasks'));
        });
    });

    describe('the board is told', () => {
        it('records task.runtime_updated when a link is written', async () => {
            await makeSvc().linkFromPullRequest(input());
            expect(domainEvents.transaction).toHaveBeenCalledTimes(1);
            expect(domainEvents.runtime).toHaveBeenCalledWith(
                expect.anything(),
                'task-42',
                expect.objectContaining({ changedFields: ['runtime'] }),
            );
        });

        it('records nothing for a redelivery that changes nothing', async () => {
            task.prNumber = 7;
            await makeSvc().linkFromPullRequest(input());
            expect(domainEvents.transaction).not.toHaveBeenCalled();
        });

        it('records the previous pull request when one is replaced', async () => {
            task.prNumber = 3;
            task.prUrl = 'https://github.com/acme/widgets/pull/3';
            task.prState = 'closed';
            await makeSvc().linkFromPullRequest(input());
            expect(domainEvents.runtime).toHaveBeenCalledWith(
                expect.anything(),
                'task-42',
                expect.objectContaining({
                    previous: {
                        runtime: {
                            prUrl: 'https://github.com/acme/widgets/pull/3',
                            prState: 'closed',
                        },
                    },
                }),
            );
        });

        it('still links when the event cannot be recorded', async () => {
            domainEvents.transaction.mockRejectedValue(new Error('outbox down'));
            await expect(linkOne(input())).resolves.toMatchObject({ status: 'linked' });
        });
    });

    it('never throws: a database failure is an ignored outcome', async () => {
        tasks.findByUserAndSlug.mockRejectedValue(new Error('db down'));
        await expect(linkOne(input())).resolves.toEqual({
            status: 'ignored',
            reason: 'error',
        });
    });
});
