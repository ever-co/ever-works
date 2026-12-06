import { DataSource, Repository } from 'typeorm';
import { normalizeNeedsALookItem, type FleetNodeView } from '@ever-works/contracts';
import { ENTITIES } from '../../database/_entities-inventory';
import { FleetJob } from '../../entities/fleet-job.entity';
import { FleetJobRepository, type FleetJobOutcome } from '../fleet-job.repository';
import { FLEET_JOB_NEEDS_A_LOOK_PRODUCERS } from '../needs-a-look/producers';
import {
    RUN_FAILED_RECENT_RUNS,
    RunFailedProducer,
    runFailedItems,
    runFailureCausePhrase,
} from '../needs-a-look/producers/run-failed.producer';

const NOW = new Date('2026-12-06T12:00:00.000Z');
const CONTEXT = { now: NOW };
const OWNER = '44444444-4444-4444-8444-444444444444';
const OTHER_OWNER = '55555555-5555-4555-8555-555555555555';
const NODE_A = '11111111-1111-4111-8111-111111111111';
const NODE_B = '22222222-2222-4222-8222-222222222222';
/** Stands for anything a run's message may carry: it must never reach an item. */
const SENTINEL = 'ghs_runFailedSentinel0123456789abcdef';

function node(overrides: Partial<FleetNodeView> & Record<string, unknown> = {}): FleetNodeView {
    return {
        id: NODE_A,
        name: 'build-01',
        kind: 'node',
        status: 'online',
        platform: 'linux/x64',
        version: '0.3.0',
        capabilities: [],
        lastHeartbeatAt: '2026-12-06T11:59:30.000Z',
        createdAt: '2026-11-01T00:00:00.000Z',
        persisted: true,
        ...overrides,
    } as FleetNodeView;
}

let sequence = 0;
/** A finished run, `minutesAgo` before NOW. */
function run(
    status: 'done' | 'failed',
    minutesAgo: number,
    overrides: Partial<FleetJobOutcome> = {},
): FleetJobOutcome {
    sequence += 1;
    return {
        id: `job-${sequence}`,
        status,
        error: status === 'failed' ? `Agent run crashed ${SENTINEL}` : null,
        completedAt: new Date(NOW.getTime() - minutesAgo * 60_000),
        cancelRequestedAt: null,
        ...overrides,
    };
}

const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * 60_000).toISOString();
const items = (runs: FleetJobOutcome[], target = node()) =>
    runFailedItems([target], new Map([[target.id, runs]]), CONTEXT);

/**
 * #3529 follow-up — "Needs a look" had no producer for a failed run: a
 * computer could fail every Agent run it was given (a full disk, a refused
 * credential) and the hub's feed stayed empty. `run-failed` raises one `warn`
 * per computer while its newest finished runs failed.
 */
describe('run-failed producer', () => {
    it('raises one warn item for a failed latest run, with the node’s classified cause in fixed words', () => {
        const [item, ...rest] = items([
            run('failed', 5, {
                error: `Workspace provisioning failed for repository 'acme/app' at 'main': file system error ENOSPC: workspace filesystem full (bytes) (cause: disk-full)`,
            }),
            run('done', 60),
        ]);

        expect(rest).toEqual([]);
        expect(item).toEqual({
            id: `run-failed:${NODE_A}`,
            nodeId: NODE_A,
            severity: 'warn',
            kind: 'run-failed',
            title: 'The last Agent run on build-01 failed',
            detail: "The latest could not start: the computer's disk is full. The computer's job history has the full message.",
            action: { label: 'Open', route: `/fleet/computers/${NODE_A}?tab=settings` },
            since: at(5),
        });
        // Exactly CONTRACTS §4.6: the registry's own normaliser keeps it as is.
        expect(normalizeNeedsALookItem(item)).toEqual(item);
    });

    it('counts the unbroken streak of failures, and `since` is its first failure', () => {
        const [item] = items([
            run('failed', 5),
            run('failed', 20),
            run('done', 40),
            run('failed', 60),
        ]);

        expect(item.title).toBe('The last 2 Agent runs on build-01 failed');
        expect(item.since).toBe(at(20));
    });

    it('keeps the same id and `since` while the streak grows', () => {
        const before = items([run('failed', 20), run('done', 40)]);
        const after = items([run('failed', 5), run('failed', 20), run('done', 40)]);

        expect(after[0].id).toBe(before[0].id);
        expect(after[0].since).toBe(before[0].since);
    });

    it('says "N+" when every run it read failed: the streak may be longer', () => {
        const runs = Array.from({ length: RUN_FAILED_RECENT_RUNS }, (_, index) =>
            run('failed', 5 + index),
        );

        expect(items(runs)[0].title).toBe(
            `The last ${RUN_FAILED_RECENT_RUNS}+ Agent runs on build-01 failed`,
        );
    });

    it('clears on the next run that finishes', () => {
        expect(items([run('done', 1), run('failed', 5), run('failed', 20)])).toEqual([]);
    });

    it('does not count red checks: the node reports such a run done', () => {
        expect(items([run('done', 5, { error: null }), run('done', 20)])).toEqual([]);
    });

    it('ignores a run the person stopped: it neither raises the item nor breaks a streak', () => {
        const stopped = (minutesAgo: number) =>
            run('failed', minutesAgo, {
                cancelRequestedAt: new Date(NOW.getTime() - (minutesAgo + 1) * 60_000),
            });

        expect(items([stopped(5), run('done', 20)])).toEqual([]);
        expect(
            items([run('failed', 5), stopped(10), run('failed', 20), run('done', 40)])[0].title,
        ).toBe('The last 2 Agent runs on build-01 failed');
    });

    it('says nothing once the latest failure is over a day old', () => {
        expect(items([run('failed', 24 * 60 + 1)])).toEqual([]);
        expect(items([run('failed', 24 * 60 - 1)])).toHaveLength(1);
    });

    it('never quotes the run’s message: no cause, an unknown cause or a cause mid-message give the generic sentence', () => {
        const generic =
            "The computer could not carry it out. The computer's job history has the message.";
        for (const error of [
            `Agent run crashed ${SENTINEL}`,
            `Workspace provisioning failed (cause: unknown)`,
            `Workspace provisioning failed (cause: some-new-cause)`,
            `CLI said "(cause: disk-full)" and then ${SENTINEL}`,
            null,
        ]) {
            const [item] = items([run('failed', 5, { error })]);
            expect(item.detail).toBe(generic);
            expect(JSON.stringify(item)).not.toContain(SENTINEL);
        }
    });

    it('sends a viewer who is not the owner to the Overview, where every viewer can go', () => {
        const [item] = items([run('failed', 5)], node({ viewerRole: 'org-member' }));

        expect(item.action).toEqual({
            label: 'Open',
            route: `/fleet/computers/${NODE_A}?tab=overview`,
        });
    });

    it('raises nothing for a computer it has no runs for', () => {
        expect(runFailedItems([node()], new Map(), CONTEXT)).toEqual([]);
    });

    it.each([
        ['disk-full', "the computer's disk is full"],
        ['network', 'the network failed while fetching the repository'],
        ['auth-refused', 'the repository refused the credential'],
        ['ref-not-found', 'the branch or ref to fetch does not exist'],
        ['timeout', 'fetching the repository timed out'],
        ['repository-cache-corrupt', "the computer's repository cache is damaged or locked"],
        ['permission-denied', 'the computer refused to write its workspace folder'],
        ['cancelled', null],
        ['unknown', null],
        ['toString', null],
    ])('maps the node cause %s to a fixed phrase', (cause, phrase) => {
        expect(
            runFailureCausePhrase(`Git fetch or workspace provisioning failed (cause: ${cause})`),
        ).toBe(phrase);
    });

    it('is the job history’s producer list', () => {
        expect(FLEET_JOB_NEEDS_A_LOOK_PRODUCERS).toEqual([RunFailedProducer]);
    });

    describe('RunFailedProducer', () => {
        it('reads the newest outcomes of each reporting computer, owner-scoped, and builds the items', async () => {
            const findLatestAgentTaskOutcomesForNode = jest.fn(
                async (_userId: string, nodeId: string) =>
                    nodeId === NODE_A ? [run('failed', 5)] : [run('done', 5)],
            );
            const producer = new RunFailedProducer({
                findLatestAgentTaskOutcomesForNode,
            } as unknown as FleetJobRepository);

            const result = await producer.produce(
                [
                    node(),
                    node({ id: NODE_B, name: 'build-02' }),
                    node({ id: 'enrolling', status: 'enrolling' }),
                    node({ id: 'cluster', kind: 'k8s' }),
                    node({ id: 'live', persisted: false }),
                ],
                { userId: OWNER, now: NOW },
            );

            expect(result.map((item) => item.id)).toEqual([`run-failed:${NODE_A}`]);
            expect(findLatestAgentTaskOutcomesForNode.mock.calls).toEqual([
                [OWNER, NODE_A, RUN_FAILED_RECENT_RUNS],
                [OWNER, NODE_B, RUN_FAILED_RECENT_RUNS],
            ]);
        });
    });
});

/** The read behind the producer, against a real (better-sqlite3, synchronize) schema. */
describe('FleetJobRepository.findLatestAgentTaskOutcomesForNode (better-sqlite3)', () => {
    let dataSource: DataSource;
    let jobs: FleetJobRepository;
    let rows: Repository<FleetJob>;

    beforeAll(async () => {
        dataSource = new DataSource({
            type: 'better-sqlite3',
            database: ':memory:',
            entities: ENTITIES,
            synchronize: true,
            logging: false,
        });
        await dataSource.initialize();
        rows = dataSource.getRepository(FleetJob);
        jobs = new FleetJobRepository(rows);
    });

    afterAll(async () => {
        if (dataSource?.isInitialized) await dataSource.destroy();
    });

    afterEach(async () => {
        await rows.clear();
    });

    async function finished(
        fields: Partial<FleetJob> & { minutesAgo?: number | null },
    ): Promise<FleetJob> {
        const { minutesAgo = 5, ...rest } = fields;
        const created = await jobs.create({
            userId: rest.userId ?? OWNER,
            kind: rest.kind ?? 'agent-task',
            payload: { instructions: 'x'.repeat(2048) },
        });
        await rows.update(created.id, {
            nodeId: NODE_A,
            status: 'failed',
            error: 'boom (cause: disk-full)',
            result: { verdict: 'red' },
            completedAt: minutesAgo === null ? null : new Date(NOW.getTime() - minutesAgo * 60_000),
            ...rest,
        });
        return rows.findOneByOrFail({ id: created.id });
    }

    it("returns the owner's finished agent-task runs on that node, newest first, outcome columns only", async () => {
        const older = await finished({ minutesAgo: 30, status: 'done', error: null });
        const newest = await finished({ minutesAgo: 5 });
        await finished({ minutesAgo: 1, userId: OTHER_OWNER });
        await finished({ minutesAgo: 1, nodeId: NODE_B });
        await finished({ minutesAgo: 1, kind: 'acceptance-checks' });
        await finished({ minutesAgo: null, status: 'running', error: null });

        const outcomes = await jobs.findLatestAgentTaskOutcomesForNode(OWNER, NODE_A, 10);

        expect(outcomes.map((outcome) => outcome.id)).toEqual([newest.id, older.id]);
        expect(outcomes[0]).toMatchObject({ status: 'failed', error: 'boom (cause: disk-full)' });
        expect(new Date(outcomes[0].completedAt!).getTime()).toBe(
            new Date(newest.completedAt!).getTime(),
        );
        // The feed reads this for every computer on every load: never the bodies.
        for (const outcome of outcomes as Array<FleetJobOutcome & Partial<FleetJob>>) {
            expect(outcome.payload).toBeUndefined();
            expect(outcome.result).toBeUndefined();
        }
    });

    it('stops at the limit', async () => {
        for (let minutesAgo = 1; minutesAgo <= 4; minutesAgo += 1) await finished({ minutesAgo });

        expect(await jobs.findLatestAgentTaskOutcomesForNode(OWNER, NODE_A, 3)).toHaveLength(3);
    });
});
