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

    /** The Task `T-42` of Work `work-1`, not yet linked to any pull request. */
    let task: Record<string, unknown>;

    const PR_URL = 'https://github.com/acme/widgets/pull/7';

    function input(overrides: Partial<LinkPullRequestInput> = {}): LinkPullRequestInput {
        return {
            userId: 'u1',
            owner: 'acme',
            repo: 'widgets',
            action: 'opened',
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
        );
        jest.spyOn(
            (svc as never as { logger: Record<string, () => void> }).logger,
            'warn',
        ).mockImplementation(() => undefined);
        return svc;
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
    });

    afterEach(() => jest.restoreAllMocks());

    describe('linking', () => {
        it('links a pull request whose TITLE names the Task', async () => {
            await expect(makeSvc().linkFromPullRequest(input())).resolves.toEqual({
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
            const outcome = await makeSvc().linkFromPullRequest(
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
            const outcome = await makeSvc().linkFromPullRequest(input({ action }));
            expect(outcome).toMatchObject({ status: 'linked' });
        });

        it('writes the pull request only: never the branch, never a status', async () => {
            await makeSvc().linkFromPullRequest(input());
            const patch = tasks.updateById.mock.calls[0][1];
            expect(Object.keys(patch).sort()).toEqual(['prNumber', 'prUrl']);
            expect(tasksService.syncTransition).not.toHaveBeenCalled();
            expect(chat.post).not.toHaveBeenCalled();
        });

        it('skips a reference that is not a Task here and links the next one', async () => {
            const outcome = await makeSvc().linkFromPullRequest(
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
            await makeSvc().linkFromPullRequest(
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
                await expect(
                    makeSvc().linkFromPullRequest(input({ action, authorTrusted: false })),
                ).resolves.toEqual({ status: 'ignored', reason: 'untrusted-author' });
                expect(taskLinks.findTaskRepositoryWorkIds).not.toHaveBeenCalled();
                expect(tasks.findByUserAndSlug).not.toHaveBeenCalled();
                expect(tasks.updateById).not.toHaveBeenCalled();
            },
        );

        it('treats a missing trust answer as untrusted (fails closed)', async () => {
            const unanswered = input();
            delete unanswered.authorTrusted;
            await expect(makeSvc().linkFromPullRequest(unanswered)).resolves.toEqual({
                status: 'ignored',
                reason: 'untrusted-author',
            });
            expect(tasks.updateById).not.toHaveBeenCalled();
        });

        it("still completes the Task when an outside author's pull request is MERGED", async () => {
            // Merging takes write access: the person who merged is the authority.
            await expect(
                makeSvc().linkFromPullRequest({ ...merged(), authorTrusted: false }),
            ).resolves.toMatchObject({ status: 'merged', taskSlug: 'T-42', changed: true });
            expect(tasksService.syncTransition).toHaveBeenCalledTimes(1);
        });
    });

    describe('scope', () => {
        it('ignores a slug that exists in no Work of this repository (another Work)', async () => {
            task.workId = 'work-OTHER';
            await expect(makeSvc().linkFromPullRequest(input())).resolves.toEqual({
                status: 'ignored',
                reason: 'no-task',
            });
            expect(tasks.updateById).not.toHaveBeenCalled();
        });

        it('looks a slug up for the delivery owner only (another account)', async () => {
            tasks.findByUserAndSlug.mockResolvedValue(null);
            await expect(makeSvc().linkFromPullRequest(input())).resolves.toEqual({
                status: 'ignored',
                reason: 'no-task',
            });
            expect(tasks.findByUserAndSlug).toHaveBeenCalledWith('u1', 'T-42');
            expect(tasks.updateById).not.toHaveBeenCalled();
        });

        it('ignores a Task that has no Work at all', async () => {
            task.workId = null;
            await expect(makeSvc().linkFromPullRequest(input())).resolves.toMatchObject({
                status: 'ignored',
                reason: 'no-task',
            });
        });

        it('does nothing in a repository that is not a Task repository of the owner', async () => {
            taskLinks.findTaskRepositoryWorkIds.mockResolvedValue([]);
            await expect(makeSvc().linkFromPullRequest(input())).resolves.toEqual({
                status: 'ignored',
                reason: 'not-task-repository',
            });
            expect(tasks.findByUserAndSlug).not.toHaveBeenCalled();
            expect(tasks.updateById).not.toHaveBeenCalled();
        });

        it('asks for the Works of exactly the owner and repository of the delivery', async () => {
            await makeSvc().linkFromPullRequest(input());
            expect(taskLinks.findTaskRepositoryWorkIds).toHaveBeenCalledWith({
                userId: 'u1',
                owner: 'acme',
                repo: 'widgets',
            });
        });

        it('does nothing for a pull request that names no Task', async () => {
            await expect(
                makeSvc().linkFromPullRequest(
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
            await expect(makeSvc().linkFromPullRequest(input())).resolves.toEqual({
                status: 'ignored',
                reason: 'different-pull-request',
            });
            expect(tasks.updateById).not.toHaveBeenCalled();
            expect(tasksService.syncTransition).not.toHaveBeenCalled();
            expect(chat.post).not.toHaveBeenCalled();
        });

        it('does not move a Task to done for the merge of a DIFFERENT pull request', async () => {
            task.prNumber = 3;
            await expect(makeSvc().linkFromPullRequest(merged())).resolves.toMatchObject({
                status: 'ignored',
            });
            expect(tasksService.syncTransition).not.toHaveBeenCalled();
        });

        it('does not take a pull request another Task already carries', async () => {
            tasks.findByWorkAndPrNumber.mockResolvedValue({ id: 'task-other', slug: 'T-1' });
            await expect(makeSvc().linkFromPullRequest(input())).resolves.toEqual({
                status: 'ignored',
                reason: 'pull-request-owned-by-another-task',
            });
            expect(tasks.updateById).not.toHaveBeenCalled();
        });

        it('is a no-op when the Task already has this pull request (a redelivery)', async () => {
            task.prNumber = 7;
            await expect(makeSvc().linkFromPullRequest(input())).resolves.toEqual({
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
            await expect(makeSvc().linkFromPullRequest(merged())).resolves.toEqual({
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
            await makeSvc().linkFromPullRequest(merged());
            expect(tasksService.syncTransition.mock.calls[0][3]).toEqual({ force: false });
        });

        it('moves a Task linked earlier by an opened event', async () => {
            task.prNumber = 7;
            await expect(makeSvc().linkFromPullRequest(merged())).resolves.toMatchObject({
                status: 'merged',
                changed: true,
            });
            expect(tasks.updateById).not.toHaveBeenCalled();
            expect(tasksService.syncTransition).toHaveBeenCalledTimes(1);
        });

        it('is a no-op on redelivery: the Task is already done', async () => {
            task.prNumber = 7;
            task.status = TaskStatus.DONE;
            await expect(makeSvc().linkFromPullRequest(merged())).resolves.toEqual({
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
            await expect(makeSvc().linkFromPullRequest(merged())).resolves.toMatchObject({
                status: 'merged',
            });
            expect(chat.post).not.toHaveBeenCalled();
        });

        it('keeps the pull request linked and posts nothing when a gate refuses done', async () => {
            tasksService.syncTransition.mockRejectedValue(new Error('transition_blocked'));
            await expect(makeSvc().linkFromPullRequest(merged())).resolves.toMatchObject({
                status: 'merged',
                changed: true,
            });
            expect(tasks.updateById).toHaveBeenCalledTimes(1);
            expect(chat.post).not.toHaveBeenCalled();
        });

        it('still reports the move when the chat line cannot be posted', async () => {
            chat.post.mockRejectedValue(new Error('chat down'));
            await expect(makeSvc().linkFromPullRequest(merged())).resolves.toMatchObject({
                status: 'merged',
            });
        });

        it('posts a line without a commit when the delivery has none', async () => {
            await makeSvc().linkFromPullRequest(merged({ mergeCommitSha: null }));
            expect(chat.post.mock.calls[0][1].body).toBe(
                'Pull request #7 was merged; moved this Task to Done.',
            );
        });
    });

    describe('closed without merging', () => {
        it('changes nothing: no link, no status, no post', async () => {
            await expect(
                makeSvc().linkFromPullRequest(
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
                await expect(makeSvc().linkFromPullRequest(merged())).resolves.toEqual({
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
                await expect(makeSvc().linkFromPullRequest(input({ action }))).resolves.toEqual({
                    status: 'ignored',
                    reason: 'action',
                });
                expect(tasks.findByUserAndSlug).not.toHaveBeenCalled();
            },
        );

        it('ignores a pull request number that is not a positive integer', async () => {
            await expect(
                makeSvc().linkFromPullRequest(
                    input({ pullRequest: { number: 0, title: '[T-42]' } }),
                ),
            ).resolves.toMatchObject({ status: 'ignored' });
            expect(tasks.updateById).not.toHaveBeenCalled();
        });
    });

    it('never throws: a database failure is an ignored outcome', async () => {
        tasks.findByUserAndSlug.mockRejectedValue(new Error('db down'));
        await expect(makeSvc().linkFromPullRequest(input())).resolves.toEqual({
            status: 'ignored',
            reason: 'error',
        });
    });
});
