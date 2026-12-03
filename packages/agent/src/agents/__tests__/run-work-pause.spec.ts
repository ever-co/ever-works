import {
    agentBrakeAdmission,
    composeRunAdmission,
    DEFAULT_RUN_ADMISSION_CHAIN,
    QUEUED_REASON_AGENT_PAUSED,
    QUEUED_REASON_WORK_PAUSED,
    RUN_ADMISSION_ADMITTED,
    workPauseAdmission,
    type RunAdmissionContext,
} from '../run-admission-chain';
import { RunDispatchGateService } from '../run-dispatch-gate.service';
import { WorkPauseBrakeService } from '../work-pause-brake.service';

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Work pause — the admission middleware, the gate with the port bound, the
 * Resume drain, and the port's implementation.
 *
 * What makes a Work pause real: every run for a paused Work parks
 * `work-paused` before any counting; an unbound port and a run with no Work
 * are invisible; a read error ADMITS (fail-open — a cost control, not a safety
 * stop); and Resume releases what was held through the same claim-CAS drain
 * every other release uses.
 */
describe('Work pause', () => {
    const makeContext = (over: Partial<RunAdmissionContext> = {}): RunAdmissionContext =>
        ({
            input: { userId: 'user-1', workId: 'work-1', organizationId: null, agentId: 'agent-1' },
            counters: {
                countInFlightForWork: jest.fn().mockResolvedValue(0),
                countInFlightForOrganization: jest.fn().mockResolvedValue(0),
                countInFlightForUser: jest.fn().mockResolvedValue(0),
            },
            logger: { log: jest.fn(), warn: jest.fn() },
            resolveWorkLimit: () => 10,
            resolveOrgLimit: () => 25,
            isCreditsEnforcementEnabled: () => false,
            isPlanConcurrencyEnabled: () => false,
            ...over,
        }) as unknown as RunAdmissionContext;

    describe('workPauseAdmission', () => {
        const next = jest.fn().mockResolvedValue(RUN_ADMISSION_ADMITTED);
        beforeEach(() => next.mockClear());

        it('parks a run for a paused Work with `work-paused`', async () => {
            const workPause = { isWorkPaused: jest.fn().mockResolvedValue(true) };
            await expect(workPauseAdmission(makeContext({ workPause }), next)).resolves.toEqual({
                admitted: false,
                queuedReason: QUEUED_REASON_WORK_PAUSED,
            });
            expect(workPause.isWorkPaused).toHaveBeenCalledWith('work-1');
            expect(next).not.toHaveBeenCalled();
        });

        it('passes a running Work through', async () => {
            const workPause = { isWorkPaused: jest.fn().mockResolvedValue(false) };
            await expect(workPauseAdmission(makeContext({ workPause }), next)).resolves.toEqual(
                RUN_ADMISSION_ADMITTED,
            );
            expect(next).toHaveBeenCalledTimes(1);
        });

        it('is invisible when the port is unbound', async () => {
            await expect(workPauseAdmission(makeContext(), next)).resolves.toEqual(
                RUN_ADMISSION_ADMITTED,
            );
            expect(next).toHaveBeenCalledTimes(1);
        });

        it('skips a run that names no Work', async () => {
            const workPause = { isWorkPaused: jest.fn() };
            await workPauseAdmission(
                makeContext({ workPause, input: { userId: 'user-1', workId: null } as any }),
                next,
            );
            expect(workPause.isWorkPaused).not.toHaveBeenCalled();
            expect(next).toHaveBeenCalledTimes(1);
        });

        it('admits when the read throws (fail-open)', async () => {
            const workPause = { isWorkPaused: jest.fn().mockRejectedValue(new Error('db down')) };
            const ctx = makeContext({ workPause });
            await expect(workPauseAdmission(ctx, next)).resolves.toEqual(RUN_ADMISSION_ADMITTED);
            expect(next).toHaveBeenCalledTimes(1);
            expect((ctx.logger as any).warn).toHaveBeenCalled();
        });

        it('sits after the Agent brake and before the concurrency valves', async () => {
            const pauseAt = DEFAULT_RUN_ADMISSION_CHAIN.indexOf(workPauseAdmission);
            expect(pauseAt).toBe(DEFAULT_RUN_ADMISSION_CHAIN.indexOf(agentBrakeAdmission) + 1);
            // A paused Agent keeps its own label, and a paused Work never
            // reaches the counting.
            const ctx = makeContext({
                agentBrake: {
                    shouldHaltForAgent: jest.fn().mockResolvedValue({ halted: true }),
                } as any,
                workPause: { isWorkPaused: jest.fn().mockResolvedValue(true) },
            });
            await expect(composeRunAdmission(DEFAULT_RUN_ADMISSION_CHAIN)(ctx)).resolves.toEqual({
                admitted: false,
                queuedReason: QUEUED_REASON_AGENT_PAUSED,
            });
            const pausedOnly = makeContext({
                workPause: { isWorkPaused: jest.fn().mockResolvedValue(true) },
            });
            await expect(
                composeRunAdmission(DEFAULT_RUN_ADMISSION_CHAIN)(pausedOnly),
            ).resolves.toEqual({
                admitted: false,
                queuedReason: QUEUED_REASON_WORK_PAUSED,
            });
            expect((pausedOnly.counters as any).countInFlightForWork).not.toHaveBeenCalled();
        });
    });

    describe('RunDispatchGateService with the port bound', () => {
        let runs: any;
        let dispatcher: any;
        let workPause: { isWorkPaused: jest.Mock };
        const savedEnv: Record<string, string | undefined> = {};
        const ENV_KEYS = [
            'AGENT_MAX_CONCURRENT_RUNS_PER_WORK',
            'AGENT_MAX_CONCURRENT_RUNS_PER_ORG',
            'CREDITS_ENFORCEMENT',
        ] as const;

        const heldRun = (over: Record<string, unknown> = {}) => ({
            id: 'run-held',
            agentId: 'agent-1',
            userId: 'user-1',
            taskId: 'task-1',
            workId: 'work-1',
            organizationId: null,
            tenantId: null,
            triggerKind: 'task',
            chatMessageId: null,
            status: 'queued',
            queuedReason: QUEUED_REASON_WORK_PAUSED,
            ...over,
        });

        beforeEach(() => {
            for (const key of ENV_KEYS) {
                savedEnv[key] = process.env[key];
                delete process.env[key];
            }
            runs = {
                countInFlightForWork: jest.fn().mockResolvedValue(0),
                countInFlightForUser: jest.fn().mockResolvedValue(0),
                countInFlightForOrganization: jest.fn().mockResolvedValue(0),
                findOldestQueuedForConcurrency: jest.fn().mockResolvedValue(null),
                findOldestQueuedForAgent: jest.fn().mockResolvedValue(null),
                claimQueuedForDispatch: jest.fn().mockResolvedValue(true),
                restoreQueuedReason: jest.fn().mockResolvedValue(undefined),
                relabelQueuedReason: jest.fn().mockResolvedValue(true),
                findQueuedWorkIdsByReason: jest.fn().mockResolvedValue([]),
                setTriggerRunId: jest.fn().mockResolvedValue(undefined),
                markDispatchFailed: jest.fn().mockResolvedValue(undefined),
            };
            dispatcher = { enqueue: jest.fn().mockResolvedValue({ runId: 'trd-1' }) };
            workPause = { isWorkPaused: jest.fn().mockResolvedValue(false) };
        });

        afterEach(() => {
            for (const key of ENV_KEYS) {
                if (savedEnv[key] === undefined) delete process.env[key];
                else process.env[key] = savedEnv[key];
            }
        });

        // The Work pause is the EIGHTH positional argument (appended LAST).
        const makeGate = () =>
            new RunDispatchGateService(
                runs,
                dispatcher,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                workPause as never,
            );

        it('parks a new run for a paused Work before any counting', async () => {
            workPause.isWorkPaused.mockResolvedValue(true);
            const result = await makeGate().admit({
                userId: 'user-1',
                workId: 'work-1',
                agentId: 'agent-1',
            });
            expect(result).toEqual({ admitted: false, queuedReason: QUEUED_REASON_WORK_PAUSED });
            expect(runs.countInFlightForWork).not.toHaveBeenCalled();
        });

        it('admits as before for a running Work', async () => {
            const result = await makeGate().admit({
                userId: 'user-1',
                workId: 'work-1',
                agentId: 'agent-1',
            });
            expect(result).toEqual({ admitted: true });
            expect(workPause.isWorkPaused).toHaveBeenCalledWith('work-1');
        });

        it('promoteParkedForWork releases held runs and reports the count', async () => {
            runs.findOldestQueuedForConcurrency
                .mockResolvedValueOnce(heldRun({ id: 'held-1' }))
                .mockResolvedValueOnce(heldRun({ id: 'held-2', taskId: 'task-2' }))
                .mockResolvedValue(null);

            const result = await makeGate().promoteParkedForWork('work-1');

            expect(result).toEqual({ promoted: 2, works: 1, budgetExhausted: false });
            expect(runs.findOldestQueuedForConcurrency).toHaveBeenCalledWith(
                'work-1',
                QUEUED_REASON_WORK_PAUSED,
            );
            expect(runs.claimQueuedForDispatch).toHaveBeenNthCalledWith(
                1,
                'held-1',
                QUEUED_REASON_WORK_PAUSED,
            );
            expect(runs.claimQueuedForDispatch).toHaveBeenNthCalledWith(
                2,
                'held-2',
                QUEUED_REASON_WORK_PAUSED,
            );
            expect(dispatcher.enqueue).toHaveBeenCalledTimes(2);
        });

        it('promoteParkedForWork stops at the budget and says so', async () => {
            runs.findOldestQueuedForConcurrency.mockResolvedValue(heldRun());
            const result = await makeGate().promoteParkedForWork('work-1', 2);
            expect(result.promoted).toBe(2);
            expect(result.budgetExhausted).toBe(true);
        });

        it('promoteParkedForWork is a no-op for a zero budget or no Work', async () => {
            await expect(makeGate().promoteParkedForWork('work-1', 0)).resolves.toEqual({
                promoted: 0,
                works: 0,
                budgetExhausted: false,
            });
            await expect(makeGate().promoteParkedForWork('')).resolves.toEqual({
                promoted: 0,
                works: 0,
                budgetExhausted: false,
            });
            expect(runs.findOldestQueuedForConcurrency).not.toHaveBeenCalled();
        });

        it('a Work paused again mid-drain keeps its held runs parked', async () => {
            runs.findOldestQueuedForConcurrency.mockResolvedValue(heldRun());
            workPause.isWorkPaused.mockResolvedValue(true);
            const result = await makeGate().promoteParkedForWork('work-1');
            expect(result.promoted).toBe(0);
            expect(runs.claimQueuedForDispatch).not.toHaveBeenCalled();
            expect(dispatcher.enqueue).not.toHaveBeenCalled();
        });
    });

    describe('WorkPauseBrakeService', () => {
        it('reads pausedAt by primary key', async () => {
            const works = {
                findOne: jest.fn().mockResolvedValue({ id: 'work-1', pausedAt: new Date() }),
            };
            await expect(
                new WorkPauseBrakeService(works as any).isWorkPaused('work-1'),
            ).resolves.toBe(true);
            expect(works.findOne).toHaveBeenCalledWith({
                where: { id: 'work-1' },
                select: { id: true, pausedAt: true },
            });
        });

        it('treats a running or missing Work as not paused', async () => {
            const running = {
                findOne: jest.fn().mockResolvedValue({ id: 'work-1', pausedAt: null }),
            };
            const missing = { findOne: jest.fn().mockResolvedValue(null) };
            await expect(
                new WorkPauseBrakeService(running as any).isWorkPaused('work-1'),
            ).resolves.toBe(false);
            await expect(
                new WorkPauseBrakeService(missing as any).isWorkPaused('work-1'),
            ).resolves.toBe(false);
        });

        it('answers not paused without a repository', async () => {
            await expect(new WorkPauseBrakeService().isWorkPaused('work-1')).resolves.toBe(false);
        });
    });
});
