import { Injectable } from '@nestjs/common';
import type { FleetNodeView, NeedsALookItem } from '@ever-works/contracts';
import { FleetJobRepository, type FleetJobOutcome } from '../../fleet-job.repository';
import type { NeedsALookContext, NeedsALookProducer } from '../needs-a-look.producer';
import { computerRoute, reportingNodes } from './health-producer.shared';
import { computerSettingsRoute } from './node-upgrade-required.producer';

/**
 * How many of a computer's newest finished runs are read: enough to say "the
 * last N runs failed" without reading a busy machine's whole history.
 */
export const RUN_FAILED_RECENT_RUNS = 10;

/**
 * A failure older than this no longer raises an item: the computer's job
 * history keeps it, but "needs a look" is for what is current.
 */
export const RUN_FAILED_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * The node's classified provision causes (`apps/node/src/core/workspaces/
 * provision-failure-cause.ts`), as the node appends them to a failed run's
 * message: ` (cause: <value>)`. Only these literals are ever read back, and
 * each becomes a fixed phrase: nothing of the run's own message reaches the
 * item. A value this list does not know (an older or newer node, `unknown`,
 * `cancelled`) gives the generic sentence.
 */
const PROVISION_CAUSE_PHRASES: Readonly<Record<string, string>> = {
    'disk-full': "the computer's disk is full",
    network: 'the network failed while fetching the repository',
    'auth-refused': 'the repository refused the credential',
    'ref-not-found': 'the branch or ref to fetch does not exist',
    timeout: 'fetching the repository timed out',
    'repository-cache-corrupt': "the computer's repository cache is damaged or locked",
    'permission-denied': 'the computer refused to write its workspace folder',
};

/** The LAST ` (cause: <value>)` of a message: the node appends it at the very end. */
const CAUSE_SUFFIX = /\(cause: ([a-z-]{1,40})\)\s*$/;

/** The plain-language cause of a failed run's message, when the node classified one. */
export function runFailureCausePhrase(error: string | null | undefined): string | null {
    if (typeof error !== 'string') return null;
    const match = CAUSE_SUFFIX.exec(error);
    if (!match) return null;
    return Object.prototype.hasOwnProperty.call(PROVISION_CAUSE_PHRASES, match[1])
        ? PROVISION_CAUSE_PHRASES[match[1]]
        : null;
}

function toIso(value: Date | string | null | undefined): string | null {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Where a computer's job history is: the owner's Settings tab (machine
 * settings), else the Overview, the one tab every viewer has.
 */
function jobHistoryRoute(node: FleetNodeView): string {
    if (node.viewerRole !== undefined && node.viewerRole !== 'owner') return computerRoute(node.id);
    return computerSettingsRoute(node.id);
}

/**
 * `run-failed` — one `warn` item per computer whose newest finished Agent
 * run of the viewer's FAILED on it, within {@link RUN_FAILED_WINDOW_MS}: the
 * node could not carry it out (the fetch or the workspace failed, the run
 * crashed, its lease ran out). It counts the unbroken streak of failures at
 * the top of the newest {@link RUN_FAILED_RECENT_RUNS}, and clears on the
 * next run that finishes, as it is computed on every read (never stored).
 *
 * Not counted:
 *   - a run whose checks went red: the node reports it `done`, with the
 *     verdict in its result. A failed job is one the node could not carry out,
 *     which is what a person has to look at on the computer;
 *   - a run the person stopped (`cancelRequestedAt`): it neither raises the
 *     item nor breaks a streak.
 *
 * `runs` holds each computer's newest finished runs, newest first, already
 * owner-scoped: a run's Task is its requester's.
 *
 * The detail never quotes the run's message (a provider's text can carry a
 * path or worse): it reads only the node's classified cause, a closed set,
 * and maps it to a fixed phrase.
 */
export function runFailedItems(
    nodes: readonly FleetNodeView[],
    runs: ReadonlyMap<string, readonly FleetJobOutcome[]>,
    context: Pick<NeedsALookContext, 'now'>,
): NeedsALookItem[] {
    const items: NeedsALookItem[] = [];
    for (const node of nodes) {
        const counted = (runs.get(node.id) ?? []).filter(
            (run) => toIso(run.completedAt) !== null && !run.cancelRequestedAt,
        );
        let streak = 0;
        while (streak < counted.length && counted[streak].status === 'failed') streak += 1;
        if (streak === 0) continue;
        const latestAt = toIso(counted[0].completedAt)!;
        if (context.now.getTime() - Date.parse(latestAt) > RUN_FAILED_WINDOW_MS) continue;

        const name = node.name || node.id;
        // "the last 10" would claim a streak the read cannot see the start of.
        const many = streak >= RUN_FAILED_RECENT_RUNS ? `${streak}+` : String(streak);
        const cause = runFailureCausePhrase(counted[0].error);
        items.push({
            id: `run-failed:${node.id}`,
            nodeId: node.id,
            severity: 'warn',
            kind: 'run-failed',
            title:
                streak === 1
                    ? `The last Agent run on ${name} failed`
                    : `The last ${many} Agent runs on ${name} failed`,
            detail: cause
                ? `The latest could not start: ${cause}. The computer's job history has the full message.`
                : "The computer could not carry it out. The computer's job history has the message.",
            action: { label: 'Open', route: jobHistoryRoute(node) },
            // The first failure of the streak: stable from one read to the next.
            since: toIso(counted[streak - 1].completedAt)!,
        });
    }
    return items;
}

@Injectable()
export class RunFailedProducer implements NeedsALookProducer {
    readonly id = 'fleet-jobs.run-failed';

    constructor(private readonly jobs: FleetJobRepository) {}

    async produce(
        nodes: readonly FleetNodeView[],
        context: NeedsALookContext,
    ): Promise<NeedsALookItem[]> {
        const reporting = reportingNodes(nodes);
        // One indexed read per computer (`idx_fleet_jobs_node_completed`),
        // outcome columns only, in parallel: the registry gives a producer 3 s.
        const reads = await Promise.all(
            reporting.map(
                async (node) =>
                    [
                        node.id,
                        await this.jobs.findLatestAgentTaskOutcomesForNode(
                            context.userId,
                            node.id,
                            RUN_FAILED_RECENT_RUNS,
                        ),
                    ] as const,
            ),
        );
        return runFailedItems(reporting, new Map(reads), context);
    }
}
