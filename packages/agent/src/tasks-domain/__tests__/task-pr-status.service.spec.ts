import { NotFoundException } from '@nestjs/common';
import { PR_STATUS_REFRESH_FLOOR_SECONDS, TaskPrStatusService } from '../task-pr-status.service';
import { TASK_PR_NOT_FOUND_CONFIRM_MS } from '../task-open-work';
import { TaskStatus } from '../../entities/task.entity';
import type { Task } from '../../entities/task.entity';
import type { TaskRepository } from '../../database/repositories/task.repository';
import type { WorkRepository } from '../../database/repositories/work.repository';
import type { GitFacadeService } from '../../facades/git.facade';
import type { TaskTransitionService } from '../task-transition.service';
import type { TaskMergeGateService } from '../task-merge-gate.service';
import type { TaskCiAutoResumeService } from '../task-ci-auto-resume.service';

/**
 * PR insights (kanban run cockpit, plan 04 M5/M6/M7) — the sync + read
 * service behind the board's review pill, the diff sheet, and the
 * merged-PR landing.
 *
 * What these tests pin down (the rules that cost real money or real
 * correctness if they regress):
 *
 *  1. the refresh FLOOR — a cached verdict younger than the floor is
 *     served without touching the provider;
 *  2. TERMINAL PR states are never re-read, at any age;
 *  3. single-flight — concurrent refreshes for one Task make ONE call;
 *  4. owner scope — a Task the caller doesn't own 404s on both reads;
 *  5. the merged → done landing goes through TaskTransitionService and
 *     a refusal leaves the Task where it was;
 *  6. per-Task failure isolation in the sweep.
 */
describe('TaskPrStatusService', () => {
    const USER = 'user-1';
    const WORK = 'work-1';

    let tasks: {
        findByIdAndUser: jest.Mock;
        findDuePrStatusSync: jest.Mock;
        updatePrStatusCache: jest.Mock;
        updateById: jest.Mock;
        recordCiHead: jest.Mock;
        findOpenPrReadsOfOwner: jest.Mock;
        deferPrReads: jest.Mock;
    };
    let autoResume: { onCheckResult: jest.Mock };
    let works: { findById: jest.Mock };
    let git: {
        getPullRequestStatus: jest.Mock;
        getPullRequestDiff: jest.Mock;
        getCompareDiff: jest.Mock;
        getRepository?: jest.Mock;
    };
    let transitions: { transition: jest.Mock };
    let mergeGate: { onPullRequestStatusRefreshed: jest.Mock };
    let service: TaskPrStatusService;

    const makeTask = (overrides: Partial<Task> = {}): Task =>
        ({
            id: 'task-1',
            userId: USER,
            slug: 't-1',
            status: TaskStatus.IN_REVIEW,
            workId: WORK,
            branchRef: 'task/t-1-abc',
            branchState: 'pr-open',
            prNumber: 41,
            prUrl: 'https://example.invalid/pr/41',
            prState: 'open',
            ciState: 'pending',
            ciCheckedAt: null,
            prChecks: null,
            ...overrides,
        }) as unknown as Task;

    const openStatus = {
        number: 41,
        state: 'open' as const,
        merged: false,
        mergeable: true,
        headSha: 'abc1234',
        reviewDecision: null,
        ciState: 'passing' as const,
        checks: [{ name: 'build', status: 'completed' as const, conclusion: 'success' as const }],
        url: 'https://example.invalid/pr/41',
    };

    beforeEach(() => {
        tasks = {
            findByIdAndUser: jest.fn(),
            findDuePrStatusSync: jest.fn().mockResolvedValue([]),
            updatePrStatusCache: jest.fn().mockResolvedValue(undefined),
            updateById: jest.fn().mockResolvedValue(undefined),
            // CI feedback + autonomous fix loop (slice AC, EW-806): the
            // poll is the second writer of the head pair, through the same
            // monotonic compare-and-set the webhook uses.
            recordCiHead: jest.fn().mockResolvedValue(true),
            // A rate limit defers the owner's reads made with the same credential (rule 4).
            findOpenPrReadsOfOwner: jest.fn().mockResolvedValue([]),
            deferPrReads: jest.fn(async (ids: string[]) => ids.length),
        };
        works = {
            findById: jest.fn().mockResolvedValue({
                id: WORK,
                gitProvider: 'github',
                taskIsolationBaseBranch: 'develop',
                getRepoOwner: () => 'acme',
                getDataRepo: () => 'widgets',
            }),
        };
        git = {
            getPullRequestStatus: jest.fn().mockResolvedValue(openStatus),
            getPullRequestDiff: jest.fn().mockResolvedValue({
                files: [],
                truncated: false,
                totalFiles: 0,
                totalAdditions: 0,
                totalDeletions: 0,
                patchBytes: 0,
            }),
            getCompareDiff: jest.fn().mockResolvedValue({
                files: [],
                truncated: false,
                totalFiles: 0,
                totalAdditions: 0,
                totalDeletions: 0,
                patchBytes: 0,
            }),
        };
        transitions = { transition: jest.fn().mockResolvedValue(undefined) };
        // Merge approval (self-build slice AE, EW-805) — the post-CI gate.
        mergeGate = {
            onPullRequestStatusRefreshed: jest
                .fn()
                .mockResolvedValue({ action: 'skipped', reason: 'no-agent' }),
        };
        autoResume = { onCheckResult: jest.fn().mockResolvedValue({ reason: 'already-claimed' }) };
        service = new TaskPrStatusService(
            tasks as unknown as TaskRepository,
            works as unknown as WorkRepository,
            git as unknown as GitFacadeService,
            transitions as unknown as TaskTransitionService,
            mergeGate as unknown as TaskMergeGateService,
            autoResume as unknown as TaskCiAutoResumeService,
        );
    });

    // ── Throttling ───────────────────────────────────────────────────

    it('serves the cache without a provider call while inside the refresh floor', async () => {
        tasks.findByIdAndUser.mockResolvedValue(
            makeTask({ ciCheckedAt: new Date(Date.now() - 5_000), ciState: 'failing' }),
        );

        const view = await service.getForTask(USER, 'task-1');

        expect(git.getPullRequestStatus).not.toHaveBeenCalled();
        expect(view.cached).toBe(true);
        expect(view.ciState).toBe('failing');
    });

    it('refreshes once the cache is older than the floor', async () => {
        tasks.findByIdAndUser.mockResolvedValue(
            makeTask({
                ciCheckedAt: new Date(Date.now() - (PR_STATUS_REFRESH_FLOOR_SECONDS + 10) * 1000),
            }),
        );

        const view = await service.getForTask(USER, 'task-1');

        expect(git.getPullRequestStatus).toHaveBeenCalledWith('acme', 'widgets', 41, {
            userId: USER,
            providerId: 'github',
            workId: WORK,
        });
        expect(tasks.updatePrStatusCache).toHaveBeenCalledWith(
            'task-1',
            expect.objectContaining({ prState: 'open', ciState: 'passing' }),
        );
        expect(view.ciState).toBe('passing');
    });

    it('honours an explicit refresh even inside the floor', async () => {
        tasks.findByIdAndUser.mockResolvedValue(makeTask({ ciCheckedAt: new Date() }));

        await service.getForTask(USER, 'task-1', { refresh: true });

        expect(git.getPullRequestStatus).toHaveBeenCalledTimes(1);
    });

    it('never re-reads a merged PR, however stale the cache', async () => {
        tasks.findByIdAndUser.mockResolvedValue(
            makeTask({ prState: 'merged', ciCheckedAt: new Date(0) }),
        );

        const view = await service.getForTask(USER, 'task-1', { refresh: true });

        expect(git.getPullRequestStatus).not.toHaveBeenCalled();
        expect(view.prState).toBe('merged');
    });

    it('never re-reads a closed PR either', async () => {
        tasks.findByIdAndUser.mockResolvedValue(
            makeTask({ prState: 'closed', ciCheckedAt: new Date(0) }),
        );
        await service.getForTask(USER, 'task-1', { refresh: true });
        expect(git.getPullRequestStatus).not.toHaveBeenCalled();
    });

    it('short-circuits a Task with no pull request', async () => {
        tasks.findByIdAndUser.mockResolvedValue(makeTask({ prNumber: null, prState: null }));

        const view = await service.getForTask(USER, 'task-1');

        expect(git.getPullRequestStatus).not.toHaveBeenCalled();
        expect(view.prNumber).toBeNull();
        expect(view.cached).toBe(true);
    });

    it('single-flights concurrent refreshes for one Task', async () => {
        tasks.findByIdAndUser.mockResolvedValue(makeTask({ ciCheckedAt: new Date(0) }));
        let resolveStatus: (value: unknown) => void = () => undefined;
        git.getPullRequestStatus.mockReturnValue(
            new Promise((resolve) => {
                resolveStatus = resolve;
            }),
        );

        const first = service.getForTask(USER, 'task-1', { refresh: true });
        const second = service.getForTask(USER, 'task-1', { refresh: true });
        resolveStatus(openStatus);
        await Promise.all([first, second]);

        expect(git.getPullRequestStatus).toHaveBeenCalledTimes(1);
    });

    it('keeps the previous verdict when the provider read fails', async () => {
        tasks.findByIdAndUser.mockResolvedValue(
            makeTask({ ciCheckedAt: new Date(0), ciState: 'failing' }),
        );
        git.getPullRequestStatus.mockRejectedValue(new Error('rate limited'));

        const view = await service.getForTask(USER, 'task-1', { refresh: true });

        expect(view.ciState).toBe('failing');
        // Only when to try again: nothing the read would have answered.
        expect(tasks.updatePrStatusCache).toHaveBeenCalledTimes(1);
        expect(tasks.updatePrStatusCache.mock.calls[0][1]).toEqual({
            prReadRetryAt: expect.any(Date),
        });
    });

    it('records "not found" once it has persisted, clearing the CI cache of the PR nobody can see', async () => {
        // The FIRST "not found" was more than the confirm window ago, and it still answers so.
        tasks.findByIdAndUser.mockResolvedValue(
            makeTask({
                ciCheckedAt: new Date(0),
                prNotFoundSince: new Date(Date.now() - TASK_PR_NOT_FOUND_CONFIRM_MS - 60_000),
                ciState: 'failing',
                prChecks: [{ name: 'build', status: 'completed', conclusion: 'failure' }],
            }),
        );
        git.getPullRequestStatus.mockResolvedValue(null);

        const view = await service.getForTask(USER, 'task-1', { refresh: true });

        expect(tasks.updatePrStatusCache).toHaveBeenCalledTimes(1);
        const patch = tasks.updatePrStatusCache.mock.calls[0][1];
        expect(patch).toEqual({
            prState: 'not_found',
            ciState: null,
            prChecks: null,
            ciCheckedAt: expect.any(Date),
            prReadRetryAt: null,
            prNotFoundSince: null,
        });
        expect(view).toMatchObject({ prState: 'not_found', ciState: null, checks: [] });
        // No head, no merge, no branch chip.
        expect(tasks.recordCiHead).not.toHaveBeenCalled();
        expect(tasks.updateById).not.toHaveBeenCalled();
        expect(mergeGate.onPullRequestStatusRefreshed).not.toHaveBeenCalled();
    });

    it('writes only the first answer and the next read for a "not found" that has not persisted: the cache is untouched', async () => {
        // Last read successfully hours ago: what counts is the FIRST "not found", which is this one.
        const now = new Date('2026-11-11T10:00:00.000Z');
        service.clock = () => now;
        tasks.findDuePrStatusSync.mockResolvedValue([
            makeTask({ ciCheckedAt: new Date(now.getTime() - 3 * 3_600_000), ciState: 'passing' }),
        ]);
        git.getPullRequestStatus.mockResolvedValue(null);

        const summary = await service.syncDuePrStatuses();

        expect(git.getPullRequestStatus).toHaveBeenCalledTimes(1);
        expect(tasks.updatePrStatusCache).toHaveBeenCalledTimes(1);
        // Asked again when the 30 minutes since that answer are up (the backoff would be 3 h).
        expect(tasks.updatePrStatusCache.mock.calls[0][1]).toEqual({
            prNotFoundSince: now,
            prReadRetryAt: new Date(now.getTime() + TASK_PR_NOT_FOUND_CONFIRM_MS),
        });
        expect(summary).toMatchObject({ scanned: 1, refreshed: 1, failed: 0 });

        // Found again on the next read: an ordinary refresh, which ends the "not found" run.
        git.getPullRequestStatus.mockResolvedValue(openStatus);
        await service.syncDuePrStatuses();
        expect(tasks.updatePrStatusCache).toHaveBeenLastCalledWith(
            'task-1',
            expect.objectContaining({
                prState: 'open',
                ciState: 'passing',
                prReadRetryAt: null,
                prNotFoundSince: null,
            }),
        );
    });

    it('never offers a "not found" read to the CI fix loop, even with a stale failing cache', async () => {
        const failingChecks = [
            {
                name: 'build',
                status: 'completed',
                conclusion: 'failure',
                appSlug: 'github-actions',
            },
        ];
        const recently = new Date(Date.now() - 60_000);
        // Everything the re-offer needs (a red cache from an allow-listed app, a recorded head):
        // only the "not found" answer stands between these Tasks and the fix loop.
        tasks.findDuePrStatusSync.mockResolvedValue([
            // Not persisted yet: the cache (red) is left as it was.
            makeTask({
                ciCheckedAt: recently,
                ciState: 'failing',
                prChecks: failingChecks,
                ciHeadSha: 'deadbeef',
            }),
            // Persisted: recorded `not_found`.
            makeTask({
                id: 'task-2',
                ciCheckedAt: new Date(0),
                prNotFoundSince: new Date(0),
                ciState: 'failing',
                prChecks: failingChecks,
                ciHeadSha: 'deadbeef',
            }),
        ]);
        git.getPullRequestStatus.mockResolvedValue(null);

        await service.syncDuePrStatuses();

        expect(autoResume.onCheckResult).not.toHaveBeenCalled();

        // Control: the same red Task, answered for, IS re-offered.
        git.getPullRequestStatus.mockResolvedValue({
            ...openStatus,
            ciState: 'failing',
            headSha: 'deadbeef',
            checks: failingChecks as never,
        });
        tasks.findDuePrStatusSync.mockResolvedValue([
            makeTask({
                ciCheckedAt: recently,
                ciState: 'failing',
                prChecks: failingChecks,
                ciHeadSha: 'deadbeef',
            }),
        ]);
        await service.syncDuePrStatuses();
        expect(autoResume.onCheckResult).toHaveBeenCalledTimes(1);
    });

    it('re-reads a "not found" PR on the sweep only to stamp the read while it stays gone', async () => {
        tasks.findDuePrStatusSync.mockResolvedValue([
            makeTask({ prState: 'not_found', ciState: null, ciCheckedAt: new Date(0) }),
        ]);
        git.getPullRequestStatus.mockResolvedValue(null);

        await service.syncDuePrStatuses();

        expect(tasks.updatePrStatusCache).toHaveBeenCalledTimes(1);
        expect(tasks.updatePrStatusCache.mock.calls[0][1]).toEqual({
            ciCheckedAt: expect.any(Date),
            prReadRetryAt: null,
            prNotFoundSince: null,
        });
    });

    it('a "not found" PR the sweep finds merged again completes its Task', async () => {
        tasks.findDuePrStatusSync.mockResolvedValue([
            makeTask({ prState: 'not_found', ciState: null, ciCheckedAt: new Date(0) }),
        ]);
        git.getPullRequestStatus.mockResolvedValue({
            ...openStatus,
            state: 'merged',
            merged: true,
            baseRef: 'develop',
        });

        const summary = await service.syncDuePrStatuses();

        expect(tasks.updatePrStatusCache).toHaveBeenCalledWith(
            'task-1',
            expect.objectContaining({ prState: 'merged' }),
        );
        expect(transitions.transition).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'task-1', prState: 'merged' }),
            TaskStatus.DONE,
            expect.objectContaining({ actorType: 'agent' }),
        );
        expect(summary).toMatchObject({ merged: 1, completed: 1 });
    });

    it('serves a "not found" PR from the cache on demand: the sweep is its recovery path', async () => {
        tasks.findByIdAndUser.mockResolvedValue(
            makeTask({ prState: 'not_found', ciState: null, ciCheckedAt: new Date(0) }),
        );

        const view = await service.getForTask(USER, 'task-1', { refresh: true });

        expect(git.getPullRequestStatus).not.toHaveBeenCalled();
        expect(view).toMatchObject({ prState: 'not_found', cached: true });
    });

    it('records task.runtime_updated when a PR goes "not found", and not again while it stays gone', async () => {
        const runtime = jest.fn().mockResolvedValue(undefined);
        const domainEvents = {
            transaction: jest.fn(async (fn: (manager: unknown) => Promise<unknown>) => fn({})),
            runtime,
        };
        const withEvents = new TaskPrStatusService(
            tasks as unknown as TaskRepository,
            works as unknown as WorkRepository,
            git as unknown as GitFacadeService,
            transitions as unknown as TaskTransitionService,
            mergeGate as unknown as TaskMergeGateService,
            autoResume as unknown as TaskCiAutoResumeService,
            undefined,
            domainEvents as never,
        );
        git.getPullRequestStatus.mockResolvedValue(null);

        tasks.findDuePrStatusSync.mockResolvedValue([
            makeTask({ ciCheckedAt: new Date(0), prNotFoundSince: new Date(0) }),
        ]);
        await withEvents.syncDuePrStatuses();
        expect(runtime).toHaveBeenCalledTimes(1);
        expect(runtime).toHaveBeenCalledWith(
            {},
            'task-1',
            expect.objectContaining({
                previous: { runtime: { prState: 'open', ciState: 'pending' } },
            }),
        );

        tasks.findDuePrStatusSync.mockResolvedValue([
            makeTask({ prState: 'not_found', ciState: null, ciCheckedAt: new Date(0) }),
        ]);
        await withEvents.syncDuePrStatuses();
        expect(runtime).toHaveBeenCalledTimes(1);
    });

    it('mirrors a landed PR onto the branch chip', async () => {
        tasks.findByIdAndUser.mockResolvedValue(makeTask({ ciCheckedAt: new Date(0) }));
        git.getPullRequestStatus.mockResolvedValue({
            ...openStatus,
            state: 'merged',
            merged: true,
        });

        await service.getForTask(USER, 'task-1', { refresh: true });

        expect(tasks.updateById).toHaveBeenCalledWith('task-1', { branchState: 'merged' });
    });

    // ── Owner scope ──────────────────────────────────────────────────

    it('404s the status read for a Task the caller does not own', async () => {
        tasks.findByIdAndUser.mockResolvedValue(null);
        await expect(service.getForTask('someone-else', 'task-1')).rejects.toBeInstanceOf(
            NotFoundException,
        );
    });

    it('404s the diff read for a Task the caller does not own', async () => {
        tasks.findByIdAndUser.mockResolvedValue(null);
        await expect(service.getDiffForTask('someone-else', 'task-1')).rejects.toBeInstanceOf(
            NotFoundException,
        );
        expect(git.getPullRequestDiff).not.toHaveBeenCalled();
    });

    // ── Diff ─────────────────────────────────────────────────────────

    it('prefers the pull request as the diff source and forwards the caps', async () => {
        tasks.findByIdAndUser.mockResolvedValue(makeTask());

        const view = await service.getDiffForTask(USER, 'task-1', {
            maxFiles: 5,
            maxBytes: 1024,
        });

        expect(view.source).toBe('pull-request');
        expect(git.getPullRequestDiff).toHaveBeenCalledWith(
            'acme',
            'widgets',
            41,
            { maxFiles: 5, maxBytes: 1024 },
            expect.objectContaining({ workId: WORK }),
        );
        expect(git.getCompareDiff).not.toHaveBeenCalled();
    });

    it('falls back to base...head compare for a pushed branch with no PR', async () => {
        tasks.findByIdAndUser.mockResolvedValue(
            makeTask({ prNumber: null, prUrl: null, branchState: 'pushed' }),
        );

        const view = await service.getDiffForTask(USER, 'task-1');

        expect(view.source).toBe('compare');
        expect(git.getCompareDiff).toHaveBeenCalledWith(
            'acme',
            'widgets',
            'develop',
            'task/t-1-abc',
            expect.any(Object),
            expect.any(Object),
        );
    });

    it('404s when the Task has neither a branch nor a PR', async () => {
        tasks.findByIdAndUser.mockResolvedValue(
            makeTask({ prNumber: null, branchRef: null, branchState: null }),
        );
        await expect(service.getDiffForTask(USER, 'task-1')).rejects.toBeInstanceOf(
            NotFoundException,
        );
    });

    // ── Sync sweep ───────────────────────────────────────────────────

    it('refreshes the due batch and reports the summary', async () => {
        tasks.findDuePrStatusSync.mockResolvedValue([
            makeTask({ id: 'task-a' }),
            makeTask({ id: 'task-b' }),
        ]);

        const summary = await service.syncDuePrStatuses({ limit: 10, staleSeconds: 60 });

        // The tick's instants: stale before, batch, the "not found" lane, and retries due by now.
        expect(tasks.findDuePrStatusSync).toHaveBeenCalledWith(
            expect.any(Date),
            10,
            expect.any(Date),
            expect.any(Date),
        );
        expect(summary).toMatchObject({ scanned: 2, refreshed: 2, merged: 0, failed: 0 });
    });

    it('lands a merged PR on `done` through the transition service', async () => {
        tasks.findDuePrStatusSync.mockResolvedValue([makeTask({ id: 'task-a' })]);
        git.getPullRequestStatus.mockResolvedValue({
            ...openStatus,
            state: 'merged',
            merged: true,
            baseRef: 'develop',
        });

        const summary = await service.syncDuePrStatuses();

        // EXTENDED CONTRACT (reviewer agent stage, review of Greptile P1-A on
        // PR #2419): the completion now also hands the approver gate the head
        // the provider just reported for the MERGED pull request, which the
        // gate binds agent approvals to. Without it the gate fell back to the
        // Task's two cached head columns, and a `ciHeadSha` compare-and-set
        // lost in the same poll made it refuse — permanently, because a
        // merged pull request is never polled again. Still an exact match.
        expect(transitions.transition).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'task-a' }),
            TaskStatus.DONE,
            { actorType: 'agent', ownRunTask: true, livePullRequestHeadSha: openStatus.headSha },
        );
        expect(summary).toMatchObject({ merged: 1, completed: 1 });
    });

    it('leaves the Task in review when the approver gate refuses the landing', async () => {
        tasks.findDuePrStatusSync.mockResolvedValue([makeTask({ id: 'task-a' })]);
        git.getPullRequestStatus.mockResolvedValue({
            ...openStatus,
            state: 'merged',
            merged: true,
            baseRef: 'develop',
        });
        transitions.transition.mockRejectedValue(new Error('approvals pending'));

        const summary = await service.syncDuePrStatuses();

        expect(summary).toMatchObject({ merged: 1, completed: 0, failed: 0 });
    });

    it('does not move a Task that is blocked or still in backlog', async () => {
        tasks.findDuePrStatusSync.mockResolvedValue([
            makeTask({ id: 'task-a', status: TaskStatus.BLOCKED }),
        ]);
        git.getPullRequestStatus.mockResolvedValue({
            ...openStatus,
            state: 'merged',
            merged: true,
        });

        const summary = await service.syncDuePrStatuses();

        expect(transitions.transition).not.toHaveBeenCalled();
        expect(summary).toMatchObject({ merged: 1, completed: 0 });
    });

    describe('a merge completes the Task only when it lands on the base', () => {
        const mergedInto = (baseRef: string | null | undefined) =>
            git.getPullRequestStatus.mockResolvedValue({
                ...openStatus,
                state: 'merged',
                merged: true,
                baseRef,
            });

        it('a merge into a feature branch records the merge and leaves the Task open', async () => {
            tasks.findDuePrStatusSync.mockResolvedValue([makeTask({ id: 'task-a' })]);
            mergedInto('feature/stack-1');
            git.getRepository = jest.fn().mockResolvedValue({ defaultBranch: 'main' });

            const summary = await service.syncDuePrStatuses();

            expect(tasks.updatePrStatusCache).toHaveBeenCalledWith(
                'task-a',
                expect.objectContaining({ prState: 'merged' }),
            );
            expect(transitions.transition).not.toHaveBeenCalled();
            expect(summary).toMatchObject({ merged: 1, completed: 0, failed: 0 });
        });

        it('a merge into the Work base branch completes the Task', async () => {
            tasks.findDuePrStatusSync.mockResolvedValue([makeTask({ id: 'task-a' })]);
            mergedInto('develop');

            const summary = await service.syncDuePrStatuses();

            expect(transitions.transition).toHaveBeenCalledWith(
                expect.objectContaining({ id: 'task-a' }),
                TaskStatus.DONE,
                expect.objectContaining({ actorType: 'agent' }),
            );
            expect(summary).toMatchObject({ merged: 1, completed: 1 });
        });

        it('a fleet task pull request (opened against the Work base) completes on its normal merge', async () => {
            tasks.findDuePrStatusSync.mockResolvedValue([
                makeTask({ id: 'task-fleet', branchRef: 'task/t-9-fleet', branchState: 'pr-open' }),
            ]);
            mergedInto('develop');

            const summary = await service.syncDuePrStatuses();

            expect(transitions.transition).toHaveBeenCalledTimes(1);
            expect(summary).toMatchObject({ merged: 1, completed: 1 });
        });

        it("with no base setting, a merge into the repository's default branch completes the Task", async () => {
            works.findById.mockResolvedValue({
                id: WORK,
                gitProvider: 'github',
                taskIsolationBaseBranch: null,
                getRepoOwner: () => 'acme',
                getDataRepo: () => 'widgets',
            });
            git.getRepository = jest.fn().mockResolvedValue({ defaultBranch: 'trunk' });
            tasks.findDuePrStatusSync.mockResolvedValue([makeTask({ id: 'task-a' })]);
            mergedInto('trunk');

            const summary = await service.syncDuePrStatuses();

            expect(summary).toMatchObject({ merged: 1, completed: 1 });
        });

        // The sweep never re-reads a merged pull request: holding the Task on a base it
        // cannot tell would leave it in review for good, so it completes as before.
        it.each([null, undefined, '', '  '])(
            'a merge whose base the provider did not report (%p) completes as before',
            async (baseRef) => {
                tasks.findDuePrStatusSync.mockResolvedValue([makeTask({ id: 'task-a' })]);
                git.getRepository = jest.fn().mockResolvedValue({ defaultBranch: 'main' });
                mergedInto(baseRef);

                const summary = await service.syncDuePrStatuses();

                expect(transitions.transition).toHaveBeenCalledTimes(1);
                expect(summary).toMatchObject({ merged: 1, completed: 1 });
            },
        );

        it.each([
            ['throws', () => jest.fn().mockRejectedValue(new Error('provider down'))],
            ['answers no repository', () => jest.fn().mockResolvedValue(null)],
            ['answers no default branch', () => jest.fn().mockResolvedValue({ defaultBranch: '' })],
        ])(
            'a repository read that %s completes as before instead of stranding the Task',
            async (_label, makeRead) => {
                works.findById.mockResolvedValue({
                    id: WORK,
                    gitProvider: 'github',
                    taskIsolationBaseBranch: null,
                    getRepoOwner: () => 'acme',
                    getDataRepo: () => 'widgets',
                });
                git.getRepository = makeRead();
                tasks.findDuePrStatusSync.mockResolvedValue([makeTask({ id: 'task-a' })]);
                mergedInto('main');

                const summary = await service.syncDuePrStatuses();

                expect(transitions.transition).toHaveBeenCalledTimes(1);
                expect(summary).toMatchObject({ merged: 1, completed: 1, failed: 0 });
            },
        );

        it('a merge into the default branch while the Work names another base completes the Task', async () => {
            git.getRepository = jest.fn().mockResolvedValue({ defaultBranch: 'main' });
            tasks.findDuePrStatusSync.mockResolvedValue([makeTask({ id: 'task-a' })]);
            mergedInto('main');

            const summary = await service.syncDuePrStatuses();

            expect(summary).toMatchObject({ merged: 1, completed: 1 });
        });

        it.each([
            [
                'a promotion develop → stage',
                ['release:promotion', 'release:promotion:develop-to-stage'],
                'stage',
            ],
            [
                'a promotion stage → main',
                ['release:promotion', 'release:promotion:stage-to-main'],
                'main',
            ],
            ['a revert on stage', ['release:revert', 'release:revert:develop-to-stage'], 'stage'],
        ])(
            'a release Task (%s) completes on its merge into the rung, never the Work base',
            async (_label, labels, baseRef) => {
                git.getRepository = jest.fn().mockResolvedValue({ defaultBranch: 'develop' });
                tasks.findDuePrStatusSync.mockResolvedValue([
                    makeTask({ id: 'task-release', branchRef: null, labels } as Partial<Task>),
                ]);
                mergedInto(baseRef);

                const summary = await service.syncDuePrStatuses();

                expect(transitions.transition).toHaveBeenCalledWith(
                    expect.objectContaining({ id: 'task-release' }),
                    TaskStatus.DONE,
                    expect.objectContaining({ actorType: 'agent' }),
                );
                expect(summary).toMatchObject({ merged: 1, completed: 1 });
            },
        );

        it('an ordinary Task merged into stage stays open (the release exemption is by label only)', async () => {
            git.getRepository = jest.fn().mockResolvedValue({ defaultBranch: 'develop' });
            tasks.findDuePrStatusSync.mockResolvedValue([makeTask({ id: 'task-a' })]);
            mergedInto('stage');

            const summary = await service.syncDuePrStatuses();

            expect(transitions.transition).not.toHaveBeenCalled();
            expect(summary).toMatchObject({ merged: 1, completed: 0 });
        });
    });

    it('isolates a per-Task failure so the rest of the batch still syncs', async () => {
        tasks.findDuePrStatusSync.mockResolvedValue([
            makeTask({ id: 'task-a' }),
            makeTask({ id: 'task-b' }),
        ]);
        git.getPullRequestStatus
            .mockRejectedValueOnce(new Error('403 rate limited'))
            .mockResolvedValueOnce(openStatus);

        const summary = await service.syncDuePrStatuses();

        expect(summary).toMatchObject({ scanned: 2, refreshed: 1, failed: 1, deferred: 0 });
        // "rate limited" in a message with no status is an ordinary failure: one row backs off.
        expect(tasks.deferPrReads).not.toHaveBeenCalled();
        expect(tasks.updatePrStatusCache).toHaveBeenCalledWith('task-a', {
            prReadRetryAt: expect.any(Date),
        });
    });

    // ── A read that does not succeed (rule 4) ────────────────────────

    describe('a read that does not succeed', () => {
        const NOW = new Date('2026-11-11T10:00:00.000Z');
        const MINUTE = 60_000;
        beforeEach(() => {
            service.clock = () => NOW;
        });

        it('backs the row off by as long as the pull request has gone unseen, and writes nothing it would have answered', async () => {
            tasks.findDuePrStatusSync.mockResolvedValue([
                makeTask({
                    ciCheckedAt: new Date(NOW.getTime() - 10 * MINUTE),
                    ciState: 'failing',
                }),
            ]);
            git.getPullRequestStatus.mockRejectedValue(
                Object.assign(new Error('Bad credentials'), { status: 401 }),
            );

            const summary = await service.syncDuePrStatuses();

            expect(summary).toMatchObject({ scanned: 1, refreshed: 0, failed: 1, deferred: 0 });
            expect(tasks.updatePrStatusCache).toHaveBeenCalledTimes(1);
            expect(tasks.updatePrStatusCache).toHaveBeenCalledWith('task-1', {
                prReadRetryAt: new Date(NOW.getTime() + 10 * MINUTE),
            });
            expect(tasks.deferPrReads).not.toHaveBeenCalled();
            expect(mergeGate.onPullRequestStatusRefreshed).not.toHaveBeenCalled();
        });

        it('a Work that cannot be resolved backs off too, instead of heading every batch', async () => {
            works.findById.mockResolvedValue(null);
            tasks.findDuePrStatusSync.mockResolvedValue([makeTask({ ciCheckedAt: null })]);

            const summary = await service.syncDuePrStatuses();

            expect(git.getPullRequestStatus).not.toHaveBeenCalled();
            expect(summary).toMatchObject({ failed: 1 });
            expect(tasks.updatePrStatusCache).toHaveBeenCalledWith('task-1', {
                prReadRetryAt: expect.any(Date),
            });
        });

        it('never moves a wait already set further out (a rate-limit deferral) sooner', async () => {
            const later = new Date(NOW.getTime() + 50 * MINUTE);
            tasks.findByIdAndUser.mockResolvedValue(
                makeTask({
                    ciCheckedAt: new Date(NOW.getTime() - 3 * MINUTE),
                    prReadRetryAt: later,
                }),
            );
            git.getPullRequestStatus.mockRejectedValue(
                Object.assign(new Error('Bad gateway'), { status: 502 }),
            );

            await service.getForTask(USER, 'task-1', { refresh: true });

            expect(git.getPullRequestStatus).toHaveBeenCalledTimes(1);
            expect(tasks.updatePrStatusCache).not.toHaveBeenCalled();
        });

        it('a rate limit defers the owner’s reads made with the same credential, skips them without a call, and refills the batch once', async () => {
            const resetAt = new Date(NOW.getTime() + 30 * MINUTE);
            // The owner's open pull requests: task-a and task-b on the failing Work, task-e on
            // another installation, task-f already backing off past the reset.
            const installation = (installationId: string) => ({
                id: `work-${installationId}`,
                gitProvider: 'github',
                taskIsolationBaseBranch: 'develop',
                sourceRepository: {
                    auth: { mode: 'github_app_installation', providerId: 'github', installationId },
                },
                getRepoOwner: () => 'acme',
                getDataRepo: () => 'widgets',
            });
            works.findById.mockImplementation(async (id: string) =>
                id === 'work-other' ? installation('other') : installation('spent'),
            );
            tasks.findOpenPrReadsOfOwner.mockResolvedValue([
                { id: 'task-a', workId: WORK, prState: 'open', ciCheckedAt: null },
                { id: 'task-b', workId: WORK, prState: 'open', ciCheckedAt: null },
                { id: 'task-e', workId: 'work-other', prState: 'open', ciCheckedAt: null },
                {
                    id: 'task-f',
                    workId: WORK,
                    prState: 'open',
                    ciCheckedAt: null,
                    prReadRetryAt: new Date(resetAt.getTime() + MINUTE),
                },
            ]);
            tasks.findDuePrStatusSync
                .mockResolvedValueOnce([
                    makeTask({ id: 'task-a' }),
                    makeTask({ id: 'task-b' }),
                    makeTask({ id: 'task-c', userId: 'user-2' }),
                ])
                .mockResolvedValueOnce([makeTask({ id: 'task-d', userId: 'user-3' })]);
            git.getPullRequestStatus
                .mockRejectedValueOnce(
                    Object.assign(new Error('API rate limit exceeded'), {
                        status: 403,
                        response: {
                            headers: {
                                'x-ratelimit-remaining': '0',
                                'x-ratelimit-reset': String(resetAt.getTime() / 1000),
                            },
                        },
                    }),
                )
                .mockResolvedValue(openStatus);

            const summary = await service.syncDuePrStatuses({ limit: 3 });

            expect(tasks.findOpenPrReadsOfOwner).toHaveBeenCalledWith(USER);
            expect(tasks.deferPrReads).toHaveBeenCalledWith(['task-a', 'task-b'], resetAt);
            // task-a hit the limit; task-b (same owner) is not asked; task-c and the refill's
            // task-d are.
            expect(git.getPullRequestStatus).toHaveBeenCalledTimes(3);
            expect(tasks.findDuePrStatusSync).toHaveBeenCalledTimes(2);
            expect(tasks.findDuePrStatusSync.mock.calls[1][1]).toBe(1);
            expect(summary).toMatchObject({
                scanned: 4,
                refreshed: 2,
                failed: 1,
                deferred: 1,
            });
            // A rate limit is about the credential: this row gets no backoff of its own.
            expect(tasks.updatePrStatusCache).not.toHaveBeenCalledWith('task-a', expect.anything());
        });

        it('serves the cache on demand while a failed read backs off; an explicit refresh still asks', async () => {
            tasks.findByIdAndUser.mockResolvedValue(
                makeTask({
                    ciCheckedAt: new Date(NOW.getTime() - 3 * MINUTE),
                    prReadRetryAt: new Date(NOW.getTime() + MINUTE),
                }),
            );

            const cached = await service.getForTask(USER, 'task-1');
            expect(cached.cached).toBe(true);
            expect(git.getPullRequestStatus).not.toHaveBeenCalled();

            await service.getForTask(USER, 'task-1', { refresh: true });
            expect(git.getPullRequestStatus).toHaveBeenCalledTimes(1);
        });
    });

    /**
     * CI feedback + autonomous fix loop (slice AC, EW-806) — the SAFETY
     * NET behind the webhook.
     *
     * The webhook is a one-shot. A red result refused for a TRANSIENT
     * reason — `run-in-flight`, because the run that pushed the branch is
     * still posting the PR link when CI reports — was refused FOREVER:
     * every envelope for that push is already ingested, so a GitHub
     * redelivery short-circuits as a duplicate, and when the run finally
     * ends there is no further CI event to arrive. Nothing re-evaluated a
     * refusal, so the Task's red build was never retried, silently, with
     * no Inbox notice. This sweep already runs every two minutes over
     * exactly the right population and already holds the provider's check
     * list, so it re-offers a still-red gate.
     */
    describe('re-offering a still-red gate to the fix loop', () => {
        const redStatus = {
            ...openStatus,
            ciState: 'failing' as const,
            headSha: 'deadbeef',
            checks: [
                {
                    name: 'build',
                    status: 'completed' as const,
                    conclusion: 'success' as const,
                    appSlug: 'github-actions',
                },
                {
                    name: 'lint-and-test',
                    status: 'completed' as const,
                    conclusion: 'failure' as const,
                    appSlug: 'github-actions',
                },
            ],
        };

        it('offers the red gate with the pull request’s own head, from platform state only', async () => {
            git.getPullRequestStatus.mockResolvedValue(redStatus);
            tasks.findDuePrStatusSync.mockResolvedValue([makeTask({ ciHeadSha: 'old' })]);

            await service.syncDuePrStatuses();

            expect(autoResume.onCheckResult).toHaveBeenCalledTimes(1);
            const offered = autoResume.onCheckResult.mock.calls[0][0];
            expect(offered).toMatchObject({
                userId: USER,
                owner: 'acme',
                repo: 'widgets',
                headSha: 'deadbeef',
                verdict: 'failing',
                checkName: 'lint-and-test',
                conclusion: 'failure',
                appSlug: 'github-actions',
                prNumbers: [41],
                // The poll reads the PULL REQUEST, so its head IS the pull
                // request's head by construction — the staleness rule can
                // never mistake this for a superseded commit.
                prHeads: [{ number: 41, headSha: 'deadbeef' }],
            });
            expect(offered.failureKey).toEqual(expect.any(String));
            // …and the fresh head was written through the monotonic CAS.
            expect(tasks.recordCiHead).toHaveBeenCalledWith(
                expect.objectContaining({ expectedHeadSha: 'old', headSha: 'deadbeef' }),
            );
        });

        /**
         * F8 review (2026-10-18): the webhook intake and the evaluator refuse
         * a check reported by an unlisted app, and this safety net must not
         * be the way around them.
         */
        describe('only a red check REPORTED BY an allow-listed app is re-offered (F8)', () => {
            const original = process.env.GITHUB_TRUSTED_CHECK_APPS;
            afterEach(() => {
                if (original === undefined) delete process.env.GITHUB_TRUSTED_CHECK_APPS;
                else process.env.GITHUB_TRUSTED_CHECK_APPS = original;
            });

            const redFrom = (...reporters: Array<string | null | undefined>) => ({
                ...redStatus,
                checks: reporters.map((appSlug, index) => ({
                    name: `check-${index}`,
                    status: 'completed' as const,
                    conclusion: 'failure' as const,
                    ...(appSlug === undefined ? {} : { appSlug }),
                })),
            });

            it.each([
                ['an unlisted GitHub App', ['some-linter']],
                ['a commit status (no app)', [null]],
                ['a row cached before the reporter was recorded', [undefined]],
            ])('⭐ re-offers nothing when the only red check is from %s', async (_label, apps) => {
                delete process.env.GITHUB_TRUSTED_CHECK_APPS;
                git.getPullRequestStatus.mockResolvedValue(redFrom(...apps));
                tasks.findDuePrStatusSync.mockResolvedValue([makeTask()]);
                await service.syncDuePrStatuses();
                expect(autoResume.onCheckResult).not.toHaveBeenCalled();
            });

            it('names the TRUSTED red check, skipping an untrusted one listed first', async () => {
                delete process.env.GITHUB_TRUSTED_CHECK_APPS;
                git.getPullRequestStatus.mockResolvedValue(
                    redFrom('some-linter', 'github-actions'),
                );
                tasks.findDuePrStatusSync.mockResolvedValue([makeTask()]);
                await service.syncDuePrStatuses();
                expect(autoResume.onCheckResult).toHaveBeenCalledWith(
                    expect.objectContaining({ checkName: 'check-1', appSlug: 'github-actions' }),
                );
            });

            it('honours an operator-listed app', async () => {
                process.env.GITHUB_TRUSTED_CHECK_APPS = 'some-linter';
                git.getPullRequestStatus.mockResolvedValue(redFrom('some-linter'));
                tasks.findDuePrStatusSync.mockResolvedValue([makeTask()]);
                await service.syncDuePrStatuses();
                expect(autoResume.onCheckResult).toHaveBeenCalledWith(
                    expect.objectContaining({ appSlug: 'some-linter' }),
                );
            });

            it('caches the reporter with each check', async () => {
                git.getPullRequestStatus.mockResolvedValue(redFrom('github-actions', null));
                tasks.findDuePrStatusSync.mockResolvedValue([makeTask()]);
                await service.syncDuePrStatuses();
                const patches = tasks.updatePrStatusCache.mock.calls.map(
                    (call: unknown[]) => call[1],
                );
                const cached = patches.find((patch: { prChecks?: unknown }) =>
                    Array.isArray(patch?.prChecks),
                ) as { prChecks: Array<{ appSlug?: string | null }> } | undefined;
                expect(cached?.prChecks.map((check) => check.appSlug)).toEqual([
                    'github-actions',
                    null,
                ]);
            });
        });

        it('offers nothing for a green or pending gate', async () => {
            for (const ciState of ['passing', 'pending', 'unknown'] as const) {
                autoResume.onCheckResult.mockClear();
                git.getPullRequestStatus.mockResolvedValue({ ...redStatus, ciState });
                tasks.findDuePrStatusSync.mockResolvedValue([makeTask()]);
                await service.syncDuePrStatuses();
                expect(autoResume.onCheckResult).not.toHaveBeenCalled();
            }
        });

        it('offers nothing for a MERGED pull request — that landing is its own path', async () => {
            git.getPullRequestStatus.mockResolvedValue({
                ...redStatus,
                state: 'merged' as const,
                merged: true,
            });
            tasks.findDuePrStatusSync.mockResolvedValue([makeTask({ prState: 'open' })]);

            await service.syncDuePrStatuses();

            expect(autoResume.onCheckResult).not.toHaveBeenCalled();
        });

        it('never lets the fix loop sink the sweep', async () => {
            git.getPullRequestStatus.mockResolvedValue(redStatus);
            autoResume.onCheckResult.mockRejectedValue(new Error('evaluator exploded'));
            tasks.findDuePrStatusSync.mockResolvedValue([makeTask()]);

            await expect(service.syncDuePrStatuses()).resolves.toMatchObject({
                scanned: 1,
                refreshed: 1,
                failed: 0,
            });
        });

        it('does nothing at all when the fix loop is not bound in this runtime', async () => {
            const withoutLoop = new TaskPrStatusService(
                tasks as unknown as TaskRepository,
                works as unknown as WorkRepository,
                git as unknown as GitFacadeService,
                transitions as unknown as TaskTransitionService,
            );
            git.getPullRequestStatus.mockResolvedValue(redStatus);
            tasks.findDuePrStatusSync.mockResolvedValue([makeTask()]);

            await expect(withoutLoop.syncDuePrStatuses()).resolves.toMatchObject({ refreshed: 1 });
            expect(autoResume.onCheckResult).not.toHaveBeenCalled();
        });
    });

    it('does nothing at all when no git facade is bound in this runtime', async () => {
        const bare = new TaskPrStatusService(
            tasks as unknown as TaskRepository,
            works as unknown as WorkRepository,
        );
        await expect(bare.syncDuePrStatuses()).resolves.toMatchObject({
            scanned: 0,
            refreshed: 0,
        });
        expect(tasks.findDuePrStatusSync).not.toHaveBeenCalled();
    });

    // ── Merge approval (self-build slice AE, EW-805) ─────────────────
    //
    // A provider read is the ONLY moment the platform knows whether a
    // pull request is green, which is why the merge question is re-asked
    // from here and not from the finalize path that opened the PR.

    describe('post-CI merge gate', () => {
        it('persists the head commit the provider reported', async () => {
            tasks.findByIdAndUser.mockResolvedValue(makeTask({ ciCheckedAt: null }));
            await service.getForTask(USER, 'task-1');
            expect(tasks.updatePrStatusCache).toHaveBeenCalledWith(
                'task-1',
                expect.objectContaining({ prHeadSha: 'abc1234' }),
            );
        });

        it('normalises the head SHA and stores null for a value that is not one', async () => {
            git.getPullRequestStatus.mockResolvedValue({ ...openStatus, headSha: 'main' });
            tasks.findByIdAndUser.mockResolvedValue(makeTask({ ciCheckedAt: null }));
            await service.getForTask(USER, 'task-1');
            expect(tasks.updatePrStatusCache).toHaveBeenCalledWith(
                'task-1',
                expect.objectContaining({ prHeadSha: null }),
            );
        });

        it('hands the LIVE provider status to the gate, not the Task cache', async () => {
            const task = makeTask({ ciCheckedAt: null, ciState: 'pending' });
            tasks.findByIdAndUser.mockResolvedValue(task);

            await service.getForTask(USER, 'task-1');

            expect(mergeGate.onPullRequestStatusRefreshed).toHaveBeenCalledTimes(1);
            const [seenTask, seenStatus] = mergeGate.onPullRequestStatusRefreshed.mock.calls[0];
            expect(seenTask.id).toBe('task-1');
            // `openStatus` is green; the Task row said `pending` on the way
            // in. Passing the cached value would gate merges on a verdict
            // that is up to two minutes old.
            expect(seenStatus.ciState).toBe('passing');
            expect(seenStatus.headSha).toBe('abc1234');
        });

        it('runs the gate on the cron sweep too, once per refreshed Task', async () => {
            tasks.findDuePrStatusSync.mockResolvedValue([
                makeTask({ id: 'task-1', ciCheckedAt: null }),
                makeTask({ id: 'task-2', ciCheckedAt: null }),
            ]);
            await service.syncDuePrStatuses();
            expect(mergeGate.onPullRequestStatusRefreshed).toHaveBeenCalledTimes(2);
        });

        it('does NOT run the gate when the pull request is gone from the provider', async () => {
            git.getPullRequestStatus.mockResolvedValue(null);
            tasks.findByIdAndUser.mockResolvedValue(makeTask({ ciCheckedAt: null }));
            await service.getForTask(USER, 'task-1');
            expect(mergeGate.onPullRequestStatusRefreshed).not.toHaveBeenCalled();
        });

        it('does NOT run the gate when the cache is served inside the floor', async () => {
            tasks.findByIdAndUser.mockResolvedValue(
                makeTask({ ciCheckedAt: new Date(Date.now() - 5_000) }),
            );
            await service.getForTask(USER, 'task-1');
            expect(mergeGate.onPullRequestStatusRefreshed).not.toHaveBeenCalled();
        });

        it('a gate that throws never fails the status refresh', async () => {
            mergeGate.onPullRequestStatusRefreshed.mockRejectedValue(new Error('boom'));
            tasks.findByIdAndUser.mockResolvedValue(makeTask({ ciCheckedAt: null }));
            const view = await service.getForTask(USER, 'task-1');
            // The refresh still happened and still answered.
            expect(view.ciState).toBe('passing');
            expect(tasks.updatePrStatusCache).toHaveBeenCalled();
        });

        it('is entirely absent in a runtime with no gate bound', async () => {
            const bare = new TaskPrStatusService(
                tasks as unknown as TaskRepository,
                works as unknown as WorkRepository,
                git as unknown as GitFacadeService,
                transitions as unknown as TaskTransitionService,
            );
            tasks.findByIdAndUser.mockResolvedValue(makeTask({ ciCheckedAt: null }));
            await expect(bare.getForTask(USER, 'task-1')).resolves.toMatchObject({
                ciState: 'passing',
            });
        });
    });
});
