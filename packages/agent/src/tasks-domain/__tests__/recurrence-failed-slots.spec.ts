import { TaskRecurrenceDispatcherService } from '../task-recurrence-dispatcher.service';
import { failedRunSlotReason, freeableSlotReason } from '../recurrence-failed-slots';
import { TaskPriority, TaskStatus, type Task } from '../../entities/task.entity';
import type { AgentRun } from '../../entities/agent-run.entity';
import { ActivityActionType } from '../../entities/activity-log.types';

/**
 * A node-side failed instance (dispatch failed, the node's model CLI signed out) stops holding
 * its slot of a template's open-instance limit a day after its run ended. Everything else keeps
 * the 7-day rule: an instance with a pull request, a failure in the instance's own work, a usage
 * limit (it resets by itself), a failure less than a day old.
 */

const NOW = new Date('2026-12-02T12:00:00Z');
const HOURS = 60 * 60 * 1000;

const REVOKED =
    'claude-code reported an error: Failed to authenticate: OAuth token revoked. Please log in again.';
const NO_INSTALLATION =
    'dispatch-failed: Task T-3051 would push to acme/app, but no GitHub App installation covers it.';
const OWN_WORK = 'claude-code reported an error: 3 tests failed in packages/agent';
const USAGE_LIMIT = '5-hour limit reached ∙ resets 3pm';

function template(): Task {
    return {
        id: 'tmpl-1',
        userId: 'u1',
        slug: 'T-1',
        title: 'Quality loop',
        status: TaskStatus.BACKLOG,
        priority: TaskPriority.P3,
        agentId: 'agent-1',
        isRecurring: true,
        recurrenceRule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
        recurrenceTimezone: 'UTC',
        nextOccurrenceAt: new Date('2026-12-02T09:00:00Z'),
        recurrenceOccurredCount: 3,
        recurrenceMaxOpenInstances: 1,
        recurrenceSkippedAt: null,
        parentRecurringTaskId: null,
        tenantId: '11111111-1111-4111-8111-111111111111',
        organizationId: '22222222-2222-4222-8222-222222222222',
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:00:00Z'),
    } as Task;
}

interface Seed {
    errorMessage?: string | null;
    runStatus?: AgentRun['status'];
    endedHoursAgo?: number;
    pr?: boolean;
    status?: TaskStatus;
}

function harness(seed: Seed) {
    const tmpl = template();
    const instance = {
        id: 'inst-1',
        slug: 'T-10',
        title: 'Quality loop',
        userId: 'u1',
        parentRecurringTaskId: 'tmpl-1',
        status: seed.status ?? TaskStatus.TODO,
        prNumber: seed.pr ? 7 : null,
        prUrl: seed.pr ? 'https://github.com/acme/app/pull/7' : null,
        prState: seed.pr ? 'open' : null,
        createdAt: new Date(NOW.getTime() - 48 * HOURS),
    } as Task;
    const endedAt = new Date(NOW.getTime() - (seed.endedHoursAgo ?? 30) * HOURS);
    const run = {
        id: 'run-1',
        status: seed.runStatus ?? 'failed',
        errorMessage: seed.errorMessage ?? null,
        startedAt: new Date(endedAt.getTime() - 60_000),
        finishedAt: endedAt,
        createdAt: new Date(endedAt.getTime() - 120_000),
    } as AgentRun;

    const tasks = {
        findDueRecurringTemplates: jest.fn(async () => [{ ...tmpl } as Task]),
        casClaimRecurrence: jest.fn(async () => true),
        casSkipRecurrence: jest.fn(async () => true),
        countOpenRecurrenceInstances: jest.fn(async () => {
            const open = instance.status === TaskStatus.CANCELLED ? [] : [instance];
            return { count: open.length, instances: open };
        }),
        findById: jest.fn(async () => ({ ...instance }) as Task),
        casUpdateStatus: jest.fn(async () => true),
        create: jest.fn(async (data: Partial<Task>) => ({ ...data, id: 'spawned' }) as Task),
    };
    const transitions = {
        transition: jest.fn(async (_task: Task, to: TaskStatus) => {
            instance.status = to;
            return instance;
        }),
        dispatchAgentRun: jest.fn(async () => ({ dispatched: true, parked: false })),
    };
    const agentRuns = { findLatestForTask: jest.fn(async () => run) };
    const activityLog = { log: jest.fn(async () => undefined) };
    const service = new TaskRecurrenceDispatcherService(
        tasks as never,
        { nextSlug: jest.fn().mockResolvedValue(42) } as never,
        undefined,
        undefined,
        transitions as never,
        undefined,
        undefined,
        activityLog as never,
        agentRuns as never,
    );
    return { service, tasks, transitions, agentRuns, activityLog, instance };
}

describe('a template at its open-instance limit — node-side failed instances', () => {
    it('a dispatch-failed instance older than 24 h no longer blocks the fire', async () => {
        const h = harness({ errorMessage: NO_INSTALLATION, endedHoursAgo: 30 });
        const summary = await h.service.dispatchDue(50, NOW);

        expect(summary.spawned).toBe(1);
        expect(summary.skipped).toBe(0);
        expect(h.tasks.casSkipRecurrence).not.toHaveBeenCalled();
        expect(h.transitions.transition).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'inst-1' }),
            TaskStatus.CANCELLED,
            {},
        );
        expect(h.activityLog.log).toHaveBeenCalledWith(
            expect.objectContaining({
                actionType: ActivityActionType.TASK_TRANSITIONED,
                summary:
                    'Cancelled T-10: its run failed before doing any work (dispatch_failed); freed its loop slot.',
                details: expect.objectContaining({
                    to: 'cancelled',
                    reasonCode: 'dispatch_failed',
                    resourceId: 'inst-1',
                }),
            }),
        );
    });

    it('a revoked-token instance older than 24 h no longer blocks the fire', async () => {
        const h = harness({ errorMessage: REVOKED, endedHoursAgo: 25 });
        const summary = await h.service.dispatchDue(50, NOW);

        expect(summary.spawned).toBe(1);
        expect(h.instance.status).toBe(TaskStatus.CANCELLED);
        expect(h.activityLog.log).toHaveBeenCalledWith(
            expect.objectContaining({
                details: expect.objectContaining({ reasonCode: 'session_expired' }),
            }),
        );
    });

    it('a revoked-token instance younger than 24 h still blocks it, and is still named', async () => {
        const h = harness({ errorMessage: REVOKED, endedHoursAgo: 23 });
        const summary = await h.service.dispatchDue(50, NOW);

        expect(summary.spawned).toBe(0);
        expect(summary.entries[0]).toMatchObject({
            skipReason: 'over-limit',
            openInstances: 1,
            message: expect.stringContaining('T-10'),
        });
        expect(h.transitions.transition).not.toHaveBeenCalled();
        expect(h.instance.status).toBe(TaskStatus.TODO);
    });

    it.each([
        ['its own work failed', OWN_WORK],
        ['a usage limit', USAGE_LIMIT],
        ['no error text', null],
    ])('an instance whose run failed with %s still blocks it, however old', async (_name, text) => {
        const h = harness({ errorMessage: text, endedHoursAgo: 5 * 24 });
        const summary = await h.service.dispatchDue(50, NOW);

        expect(summary.spawned).toBe(0);
        expect(summary.entries[0]).toMatchObject({ skipReason: 'over-limit', openInstances: 1 });
        expect(h.transitions.transition).not.toHaveBeenCalled();
        expect(h.activityLog.log).toHaveBeenCalledTimes(1); // the schedule_skipped row only
    });

    it('an instance with a pull request is never touched', async () => {
        const h = harness({ errorMessage: REVOKED, endedHoursAgo: 72, pr: true });
        const summary = await h.service.dispatchDue(50, NOW);

        expect(summary.spawned).toBe(0);
        expect(h.agentRuns.findLatestForTask).not.toHaveBeenCalled();
        expect(h.transitions.transition).not.toHaveBeenCalled();
        expect(h.instance.status).toBe(TaskStatus.TODO);
    });

    it('an instance that is not in todo is never touched', async () => {
        const h = harness({
            errorMessage: REVOKED,
            endedHoursAgo: 72,
            status: TaskStatus.IN_PROGRESS,
        });
        const summary = await h.service.dispatchDue(50, NOW);

        expect(summary.spawned).toBe(0);
        expect(h.transitions.transition).not.toHaveBeenCalled();
    });

    it('a run still in flight is never treated as failed', async () => {
        const h = harness({ runStatus: 'running', errorMessage: REVOKED, endedHoursAgo: 72 });
        await h.service.dispatchDue(50, NOW);
        expect(h.transitions.transition).not.toHaveBeenCalled();
    });

    it('a second tick that finds it already cancelled just counts again and fires', async () => {
        const h = harness({ errorMessage: NO_INSTALLATION, endedHoursAgo: 30 });
        // This tick counted it in todo; the other tick then won the move before the re-read.
        h.tasks.countOpenRecurrenceInstances.mockResolvedValueOnce({
            count: 1,
            instances: [{ ...h.instance }],
        });
        h.instance.status = TaskStatus.CANCELLED;
        const summary = await h.service.dispatchDue(50, NOW);

        expect(h.transitions.transition).not.toHaveBeenCalled();
        expect(h.activityLog.log).not.toHaveBeenCalledWith(
            expect.objectContaining({ actionType: ActivityActionType.TASK_TRANSITIONED }),
        );
        // Counted again, so it neither double-cancels nor skips naming the freed instance.
        expect(summary.spawned).toBe(1);
        expect(h.tasks.casSkipRecurrence).not.toHaveBeenCalled();
    });

    it('a tick that loses the cancel compare-and-set counts again and records nothing', async () => {
        const h = harness({ errorMessage: NO_INSTALLATION, endedHoursAgo: 30 });
        h.transitions.transition.mockImplementationOnce(async () => {
            // The other tick cancelled it between the re-read and this move.
            h.instance.status = TaskStatus.CANCELLED;
            throw new Error('Cannot transition Task from todo to cancelled.');
        });
        const summary = await h.service.dispatchDue(50, NOW);

        expect(summary.spawned).toBe(1);
        expect(h.tasks.casSkipRecurrence).not.toHaveBeenCalled();
        expect(h.activityLog.log).not.toHaveBeenCalledWith(
            expect.objectContaining({ actionType: ActivityActionType.TASK_TRANSITIONED }),
        );
    });

    it('without a transition service nothing is freed (no status write around the state machine)', async () => {
        const h = harness({ errorMessage: NO_INSTALLATION, endedHoursAgo: 30 });
        const service = new TaskRecurrenceDispatcherService(
            h.tasks as never,
            { nextSlug: jest.fn() } as never,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            h.activityLog as never,
            h.agentRuns as never,
        );
        const summary = await service.dispatchDue(50, NOW);
        expect(summary.spawned).toBe(0);
        expect(h.tasks.casUpdateStatus).not.toHaveBeenCalled();
        expect(h.instance.status).toBe(TaskStatus.TODO);
    });

    it('without a run store the rule is exactly what it was', async () => {
        const h = harness({ errorMessage: NO_INSTALLATION, endedHoursAgo: 30 });
        const service = new TaskRecurrenceDispatcherService(
            h.tasks as never,
            { nextSlug: jest.fn() } as never,
            undefined,
            undefined,
            h.transitions as never,
        );
        const summary = await service.dispatchDue(50, NOW);
        expect(summary.spawned).toBe(0);
        expect(h.transitions.transition).not.toHaveBeenCalled();
    });
});

describe('failedRunSlotReason / freeableSlotReason', () => {
    const run = (errorMessage: string | null, status: AgentRun['status'] = 'failed') => ({
        status,
        errorMessage,
        finishedAt: new Date(NOW.getTime() - 48 * HOURS),
        startedAt: null,
        createdAt: new Date(NOW.getTime() - 49 * HOURS),
    });

    it.each([
        [NO_INSTALLATION, 'dispatch_failed'],
        [REVOKED, 'session_expired'],
        ['claude-code reported an error: Credit balance is too low', 'out_of_credit'],
        [
            'claude-code reported an error: Your organization has disabled access',
            'org_access_disabled',
        ],
    ])('names %j as %s', (text, code) => {
        expect(failedRunSlotReason(run(text))).toBe(code);
    });

    it.each([[OWN_WORK], [USAGE_LIMIT], [''], [null]])('does not free %j', (text) => {
        expect(failedRunSlotReason(run(text))).toBeNull();
    });

    // Only the Claude Code error text the node wrote is CLI-authored; an own-work failure that
    // merely QUOTES sign-in words must keep its slot.
    it.each([
        // Codex: the node writes the model's last agent_message, the model's own words.
        ['codex reported an error: the e2e stub answers API Error: 401 on /me'],
        // A later node failure segment quoting git or tool output.
        ['a required command step did not pass; git finalize failed: hook said Invalid API key'],
        // Past the 200 characters the node keeps of the CLI summary.
        [`claude-code reported an error: ${'x'.repeat(200)}; publish withheld: Not logged in`],
        // Past the CLI's first line.
        ['claude-code reported an error: tests failed\nfixture: Failed to authenticate'],
    ])('does not free an own-work failure that quotes sign-in words: %j', (text) => {
        expect(failedRunSlotReason(run(text))).toBeNull();
    });

    it('a run that reached its model (tokens or cost) was signed in and allowed', () => {
        const quoted = 'claude-code reported an error: the login test says Failed to authenticate';
        expect(failedRunSlotReason(run(quoted))).toBe('unauthorized');
        expect(failedRunSlotReason({ ...run(quoted), totalTokens: 48_000 })).toBeNull();
        expect(failedRunSlotReason({ ...run(quoted), costCents: 37 })).toBeNull();
        // Out of credit can still be proved mid-run.
        expect(
            failedRunSlotReason({
                ...run('claude-code reported an error: Credit balance is too low'),
                totalTokens: 48_000,
            }),
        ).toBe('out_of_credit');
    });

    it('a run that is not failed is never a reason', () => {
        expect(failedRunSlotReason(run(REVOKED, 'cancelled'))).toBeNull();
        expect(failedRunSlotReason(run(REVOKED, 'completed'))).toBeNull();
    });

    it('needs the run to have ended 24 h ago, and a run with no end time uses its start', () => {
        const instance = { status: TaskStatus.TODO, prNumber: null, prUrl: null, prState: null };
        const base = { status: 'failed', errorMessage: REVOKED, createdAt: NOW } as const;
        const at = (hours: number) => new Date(NOW.getTime() - hours * HOURS);
        expect(
            freeableSlotReason(instance, { ...base, finishedAt: at(24), startedAt: null }, NOW),
        ).toBe('session_expired');
        expect(
            freeableSlotReason(instance, { ...base, finishedAt: at(23.9), startedAt: null }, NOW),
        ).toBeNull();
        expect(
            freeableSlotReason(instance, { ...base, finishedAt: null, startedAt: at(30) }, NOW),
        ).toBe('session_expired');
    });
});
