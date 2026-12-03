import { composeFleetAnswerMessage, InboxService } from '../inbox.service';
import { agentReviewRunScope } from '../../tasks-domain/task-agent-review';
import type { InboxItem } from '../../entities/inbox-item.entity';

/**
 * A Task chat message as the answer to the run's parked owner question
 * (`InboxService.answerParkedTaskQuestion`).
 *
 * It is NOT a second resume path: every case that answers goes through `reply` — the
 * compare-and-set claim, the resume with the question folded in, the answered trail.
 * The store is an in-memory fake that actually mutates, so "answered once" is observed
 * on the row and on the single `resume` call, not asserted on a mock chain.
 */

const TITLE = 'How should shop customers get a token?';

function makeRow(overrides: Partial<InboxItem> = {}): InboxItem {
    return {
        id: 'i1',
        userId: 'u1',
        kind: 'question',
        title: TITLE,
        body: TITLE,
        options: null,
        sourceType: 'fleet-run',
        agentId: 'agent-asker',
        agentRunId: 'run-1',
        taskId: 't1',
        workId: null,
        escalationId: null,
        proposalId: null,
        status: 'open',
        unread: true,
        answeredAt: null,
        answerText: null,
        answerOptionId: null,
        tenantId: null,
        organizationId: null,
        createdAt: new Date('2026-12-02T00:00:00.000Z'),
        updatedAt: new Date('2026-12-02T00:00:00.000Z'),
        ...overrides,
    } as InboxItem;
}

function makeStore(seed: InboxItem[]) {
    const rows = new Map(seed.map((row) => [row.id, row]));
    return {
        rows,
        findOwned: jest.fn(async (id: string, userId: string) => {
            const row = rows.get(id);
            return row && row.userId === userId ? row : null;
        }),
        findOpenQuestionByRunId: jest.fn(async (agentRunId: string) => {
            return (
                [...rows.values()].find(
                    (row) =>
                        row.agentRunId === agentRunId &&
                        row.kind === 'question' &&
                        row.status === 'open',
                ) ?? null
            );
        }),
        markAnswered: jest.fn(
            async (
                id: string,
                userId: string,
                answer: { text?: string | null; optionId?: string | null },
            ) => {
                const row = rows.get(id);
                if (!row || row.userId !== userId || row.status !== 'open') return false;
                row.status = 'answered';
                row.unread = false;
                row.answerText = answer.text ?? null;
                row.answerOptionId = answer.optionId ?? null;
                return true;
            },
        ),
        stampFirstViewed: jest.fn(async () => true),
        reopen: jest.fn(async (id: string) => {
            const row = rows.get(id);
            if (!row || row.status !== 'answered') return false;
            row.status = 'open';
            return true;
        }),
    };
}

const PARKED_RUN = {
    id: 'run-1',
    userId: 'u1',
    agentId: 'agent-asker',
    taskId: 't1',
    status: 'completed',
    awaitingInput: true,
    delegationScope: null,
};

function build(
    opts: {
        row?: InboxItem | null;
        run?: Record<string, unknown> | null;
        steering?: unknown;
    } = {},
) {
    const store = makeStore(opts.row === null ? [] : [opts.row ?? makeRow()]);
    const run = opts.run === undefined ? PARKED_RUN : opts.run;
    const runs = {
        findLatestForTask: jest.fn(async () => run),
        findByIdAndUser: jest.fn(async (_id: string, userId: string) =>
            run && (run as { userId: string }).userId === userId ? run : null,
        ),
        setAwaitingInput: jest.fn(async () => undefined),
    };
    const steering =
        opts.steering === undefined
            ? {
                  steer: jest.fn(async () => ({ dispatched: 'injected' as const })),
                  resume: jest.fn(async () => ({ runId: 'run-2' })),
              }
            : (opts.steering as { steer?: jest.Mock; resume?: jest.Mock } | undefined);
    const service = new InboxService(store as never, runs as never, steering as never);
    return { service, store, runs, steering: steering as { steer: jest.Mock; resume: jest.Mock } };
}

const ANSWER = 'Issue a token from the shop settings page.';

describe('InboxService.answerParkedTaskQuestion', () => {
    it('answers the parked question and resumes the run ONCE, question folded in', async () => {
        const { service, store, steering } = build();

        const outcome = await service.answerParkedTaskQuestion({
            taskId: 't1',
            userId: 'u1',
            text: `  ${ANSWER}  `,
        });

        expect(outcome).toEqual({
            answered: true,
            delivered: true,
            agentId: 'agent-asker',
            runId: 'run-2',
        });
        // The same message the Inbox reply sends — the planner's answered-question trail reads it.
        expect(steering.resume).toHaveBeenCalledTimes(1);
        expect(steering.resume).toHaveBeenCalledWith(
            'run-1',
            'u1',
            composeFleetAnswerMessage(TITLE, ANSWER),
        );
        expect(steering.steer).not.toHaveBeenCalled();
        // The Inbox question is marked answered, with the answer on the row.
        expect(store.rows.get('i1')).toMatchObject({ status: 'answered', answerText: ANSWER });
    });

    it('answers a cloud agent question the same way (no folded question)', async () => {
        const { service, steering } = build({ row: makeRow({ sourceType: 'agent-run' }) });

        const outcome = await service.answerParkedTaskQuestion({
            taskId: 't1',
            userId: 'u1',
            text: ANSWER,
        });

        expect(outcome.answered).toBe(true);
        expect(steering.resume).toHaveBeenCalledWith('run-1', 'u1', ANSWER);
    });

    it('answers when the message mentions the agent that asked', async () => {
        const { service, steering } = build();

        const outcome = await service.answerParkedTaskQuestion({
            taskId: 't1',
            userId: 'u1',
            text: `@asker ${ANSWER}`,
            mentionedAgentIds: ['agent-asker'],
        });

        expect(outcome.answered).toBe(true);
        expect(steering.resume).toHaveBeenCalledTimes(1);
    });

    it('does NOT answer when the message mentions only a different agent', async () => {
        const { service, store, steering } = build();

        const outcome = await service.answerParkedTaskQuestion({
            taskId: 't1',
            userId: 'u1',
            text: `@someone-else ${ANSWER}`,
            mentionedAgentIds: ['agent-other'],
        });

        expect(outcome).toEqual({ answered: false, delivered: false });
        expect(steering.resume).not.toHaveBeenCalled();
        expect(store.markAnswered).not.toHaveBeenCalled();
        expect(store.rows.get('i1')?.status).toBe('open');
    });

    it('leaves a LIVE latest run to steering: nothing is answered or resumed', async () => {
        const { service, store, steering } = build({
            run: { ...PARKED_RUN, status: 'running' },
        });

        const outcome = await service.answerParkedTaskQuestion({
            taskId: 't1',
            userId: 'u1',
            text: ANSWER,
        });

        expect(outcome.answered).toBe(false);
        expect(steering.steer).not.toHaveBeenCalled();
        expect(steering.resume).not.toHaveBeenCalled();
        expect(store.rows.get('i1')?.status).toBe('open');
    });

    it('leaves a review run alone', async () => {
        const { service, steering } = build({
            run: { ...PARKED_RUN, delegationScope: agentReviewRunScope() },
        });

        const outcome = await service.answerParkedTaskQuestion({
            taskId: 't1',
            userId: 'u1',
            text: ANSWER,
        });

        expect(outcome.answered).toBe(false);
        expect(steering.resume).not.toHaveBeenCalled();
    });

    it('does nothing when the latest run is not parked on a question', async () => {
        const { service, store, steering } = build({
            run: { ...PARKED_RUN, awaitingInput: false },
        });

        const outcome = await service.answerParkedTaskQuestion({
            taskId: 't1',
            userId: 'u1',
            text: ANSWER,
        });

        expect(outcome.answered).toBe(false);
        expect(store.findOpenQuestionByRunId).not.toHaveBeenCalled();
        expect(steering.resume).not.toHaveBeenCalled();
    });

    it('does not resume again once the question is answered (Inbox reply, resume or chat)', async () => {
        const { service, steering } = build({
            row: makeRow({ status: 'answered', answerText: 'Earlier answer' }),
        });

        const outcome = await service.answerParkedTaskQuestion({
            taskId: 't1',
            userId: 'u1',
            text: ANSWER,
        });

        expect(outcome).toEqual({ answered: false, delivered: false });
        expect(steering.resume).not.toHaveBeenCalled();
    });

    it('two quick messages resume exactly once', async () => {
        const { service, store, steering } = build();

        const [first, second] = await Promise.all([
            service.answerParkedTaskQuestion({ taskId: 't1', userId: 'u1', text: 'First answer' }),
            service.answerParkedTaskQuestion({ taskId: 't1', userId: 'u1', text: 'Second answer' }),
        ]);

        expect([first.answered, second.answered].filter(Boolean)).toHaveLength(1);
        expect(steering.resume).toHaveBeenCalledTimes(1);
        expect(store.rows.get('i1')?.status).toBe('answered');
    });

    it('a reader who does not own the question answers nothing', async () => {
        const { service, store, steering } = build();

        const outcome = await service.answerParkedTaskQuestion({
            taskId: 't1',
            userId: 'reader-2',
            text: ANSWER,
        });

        expect(outcome.answered).toBe(false);
        expect(steering.resume).not.toHaveBeenCalled();
        expect(store.markAnswered).not.toHaveBeenCalled();
        expect(store.rows.get('i1')?.status).toBe('open');
    });

    it.each([
        ['a fleet session Decision', { sourceType: 'fleet-session' as const }],
        ['an integration-filed item', { sourceType: 'integration' as const }],
        ['an escalation', { kind: 'escalation' as const }],
    ])('answers nothing for %s', async (_label, overrides) => {
        const { service, steering } = build({ row: makeRow(overrides) });

        const outcome = await service.answerParkedTaskQuestion({
            taskId: 't1',
            userId: 'u1',
            text: ANSWER,
        });

        expect(outcome.answered).toBe(false);
        expect(steering.resume).not.toHaveBeenCalled();
    });

    it('a Task with no run, and an empty or over-long message, answer nothing', async () => {
        const ask = (svc: InboxService, text: string) =>
            svc.answerParkedTaskQuestion({ taskId: 't1', userId: 'u1', text });

        const noRun = build({ run: null });
        expect((await ask(noRun.service, ANSWER)).answered).toBe(false);
        // No question to answer: an over-long message here is just a chat message, so no `tooLong`.
        expect(await ask(noRun.service, 'x'.repeat(8001))).toEqual({
            answered: false,
            delivered: false,
        });

        const { service, steering, store } = build();
        expect((await ask(service, '   ')).answered).toBe(false);
        expect((await ask(service, 'x'.repeat(8001))).answered).toBe(false);
        expect(steering.resume).not.toHaveBeenCalled();
        expect(store.rows.get('i1')?.status).toBe('open');
    });

    it('reports an over-long message for an open question as tooLong, with the limit, and answers nothing', async () => {
        const { service, store, steering } = build();

        const outcome = await service.answerParkedTaskQuestion({
            taskId: 't1',
            userId: 'u1',
            text: 'x'.repeat(8001),
        });

        expect(outcome).toEqual({ answered: false, delivered: false, tooLong: true, limit: 8000 });
        // Nothing was truncated into an answer: the question is still open for a proper reply.
        expect(store.rows.get('i1')?.status).toBe('open');
        expect(steering.resume).not.toHaveBeenCalled();
    });

    it('a message exactly at the limit is still an answer', async () => {
        const { service } = build();

        const outcome = await service.answerParkedTaskQuestion({
            taskId: 't1',
            userId: 'u1',
            text: 'x'.repeat(8000),
        });

        expect(outcome).toMatchObject({ answered: true, delivered: true });
        expect(outcome.tooLong).toBeUndefined();
    });

    it('an over-long message that mentions only a different agent is NOT reported (it was never for this question)', async () => {
        const { service } = build();

        const outcome = await service.answerParkedTaskQuestion({
            taskId: 't1',
            userId: 'u1',
            text: 'x'.repeat(8001),
            mentionedAgentIds: ['agent-other'],
        });

        expect(outcome).toEqual({ answered: false, delivered: false });
    });

    it('a routing failure releases the claim, reports nothing answered but routingFailed, and logs the run', async () => {
        const steering = {
            steer: jest.fn(),
            resume: jest.fn().mockRejectedValue(new Error('planner refused')),
        };
        const { service, store } = build({ steering });
        const warn = jest
            .spyOn((service as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn')
            .mockImplementation(() => undefined);

        const outcome = await service.answerParkedTaskQuestion({
            taskId: 't1',
            userId: 'u1',
            text: ANSWER,
        });

        // Not silent: the caller is told, so the Task thread can say so.
        expect(outcome).toEqual({ answered: false, delivered: false, routingFailed: true });
        // `reply` reopened the question: it can still be answered from the Inbox.
        expect(store.rows.get('i1')?.status).toBe('open');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toContain('run run-1');
        expect(warn.mock.calls[0][0]).toContain('planner refused');
    });

    it('the loser of two quick messages is not told its answer failed: the question was decided', async () => {
        const { service, steering } = build();
        const warn = jest
            .spyOn((service as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn')
            .mockImplementation(() => undefined);

        const outcomes = await Promise.all([
            service.answerParkedTaskQuestion({ taskId: 't1', userId: 'u1', text: 'First answer' }),
            service.answerParkedTaskQuestion({ taskId: 't1', userId: 'u1', text: 'Second answer' }),
        ]);

        const loser = outcomes.find((outcome) => !outcome.answered);
        expect(loser).toEqual({ answered: false, delivered: false });
        expect(steering.resume).toHaveBeenCalledTimes(1);
        expect(warn).not.toHaveBeenCalled();
    });

    it('routingFailed is never set for an outcome that was not a routing failure', async () => {
        const { service } = build();
        const outcome = await service.answerParkedTaskQuestion({
            taskId: 't1',
            userId: 'u1',
            text: ANSWER,
        });
        expect(outcome.routingFailed).toBeUndefined();
    });

    it('records the answer but reports it NOT delivered when no steering runtime is bound', async () => {
        const store = makeStore([makeRow()]);
        const runs = {
            findLatestForTask: jest.fn(async () => PARKED_RUN),
            findByIdAndUser: jest.fn(async () => PARKED_RUN),
            setAwaitingInput: jest.fn(async () => undefined),
        };
        const service = new InboxService(store as never, runs as never);

        const outcome = await service.answerParkedTaskQuestion({
            taskId: 't1',
            userId: 'u1',
            text: ANSWER,
        });

        expect(outcome).toEqual({ answered: true, delivered: false, agentId: 'agent-asker' });
        expect(store.rows.get('i1')?.status).toBe('answered');
    });
});
