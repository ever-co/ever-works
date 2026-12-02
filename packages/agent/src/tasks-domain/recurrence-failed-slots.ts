import { classifyFleetAgentFailure } from '@ever-works/contracts';
import { TaskStatus, type Task } from '../entities/task.entity';
import type { AgentRun } from '../entities/agent-run.entity';
import { ActivityActionType, ActivityStatus } from '../entities/activity-log.types';
import { ownershipScopeOf } from '../database/ownership-scope';
import { TASK_CLOSED_PR_SLOT_HOLD_MS } from './task-open-work';
import type { TaskRepository } from '../database/repositories/task.repository';
import type { AgentRunRepository } from '../database/repositories/agent-run.repository';
import type { ActivityLogService } from '../activity-log/activity-log.service';
import type { TaskTransitionService } from './task-transition.service';
import type { OpenRecurrenceInstance, OpenRecurrenceInstances } from './recurrence-overlap';

/**
 * Recurring Tasks overlap limit — freeing the slot of an instance whose run failed for a reason
 * the instance itself could never fix.
 *
 * `recurrenceOpenInstancesWhere` holds an unfinished instance with no pull-request outcome for 7
 * days: a loop whose own work keeps failing should not spam. But two kinds of failure are not the
 * instance's work at all, and held the slot for the whole week anyway (a fleet node whose model
 * CLI was signed out, then one failed instance per fire, each holding the only slot):
 *
 *  - **dispatch failed**: the run's `errorMessage` starts with `dispatch-failed:` (no node ever ran
 *    it: no GitHub App installation, an unreadable Work, an enqueue that was refused);
 *  - **the node could not sign in or was not allowed or had no credit**: the contracts classifier
 *    `classifyFleetAgentFailure` answers `not_signed_in`, `access_denied` or `out_of_credit` for
 *    the Claude Code error text the node wrote into the run's `errorMessage`
 *    ({@link cliAuthoredErrorText}), never for the rest of the message. A usage limit is NOT in
 *    this set: it resets by itself and already throttles the node, so such an instance keeps
 *    today's rule.
 *
 * Such an instance stops holding its slot once its latest run ended {@link TASK_CLOSED_PR_SLOT_HOLD_MS}
 * (24 hours) ago, the same hold a closed pull request gets. It must be in `todo` with no pull
 * request at all; an instance with a pull request, or whose run failed on its own work (a test or
 * model failure), is never touched and keeps the 7-day rule.
 *
 * The slot is freed by moving the instance to `cancelled`, so the board shows the truth, and one
 * activity row says why. This runs only when a scheduled fire or a run-now is about to be refused
 * for the limit, on the instances that count returned, under the same per-template claim the count
 * is made under; a second tick that races it finds the instance already cancelled (the status move
 * is a compare-and-set) and simply counts again. The move goes through `TaskTransitionService`
 * only (its event, notification and unblock cascade); without it nothing is freed.
 */

/** Rounds of "free what qualifies, count again" before a fire decides on what is left. */
const FREE_SLOT_ROUNDS = 5;

/**
 * What the fleet node writes in front of Claude Code's own error text when a run fails
 * (`describeModelFailure` in `apps/node/src/core/executors/agent-task.ts`:
 * `${provider} reported an error: ${summary.slice(0, 200)}`). For Claude Code that summary is the
 * failed result envelope's text, which the CLI authors. Nothing else in `errorMessage` is: Codex's
 * summary is the model's last `agent_message`, and the node joins its other failures after it
 * (`; `), which can quote git or tool output. `classifyFleetAgentFailure` must only ever see
 * CLI-authored text, so only this segment is classified.
 */
const CLAUDE_CODE_ERROR_PREFIX = 'claude-code reported an error: ';
/** The node cuts the CLI summary to this many characters. */
const NODE_CLI_SUMMARY_MAX_CHARS = 200;

/** What the rule needs; the real services and repositories satisfy it. */
export interface FailedSlotDeps {
    tasks: Pick<TaskRepository, 'findById' | 'countOpenRecurrenceInstances'>;
    agentRuns?: Pick<AgentRunRepository, 'findLatestForTask'> | null;
    transitions?: Pick<TaskTransitionService, 'transition'> | null;
    activityLog?: Pick<ActivityLogService, 'log'> | null;
    warn(message: string): void;
}

/**
 * The Claude Code error text inside a failed run's `errorMessage` (its first line, within the
 * {@link NODE_CLI_SUMMARY_MAX_CHARS} the node keeps), or null when the message carries none.
 * Pure.
 */
export function cliAuthoredErrorText(message: string): string | null {
    if (!message.startsWith(CLAUDE_CODE_ERROR_PREFIX)) return null;
    const summary = message.slice(
        CLAUDE_CODE_ERROR_PREFIX.length,
        CLAUDE_CODE_ERROR_PREFIX.length + NODE_CLI_SUMMARY_MAX_CHARS,
    );
    const firstLine = summary.split(/\r?\n/, 1)[0].trim();
    return firstLine || null;
}

/**
 * The reason code of a run that failed before doing any of the instance's work, or null when its
 * failure is the instance's own (or unknown). A run that spent tokens or money reached its model,
 * so it was signed in and allowed (`modelReached`). Pure.
 */
export function failedRunSlotReason(
    run: Pick<AgentRun, 'status' | 'errorMessage' | 'totalTokens' | 'costCents'>,
): string | null {
    if (run.status !== 'failed') return null;
    const message = typeof run.errorMessage === 'string' ? run.errorMessage.trim() : '';
    if (!message) return null;
    if (message.startsWith('dispatch-failed:')) return 'dispatch_failed';
    const cliText = cliAuthoredErrorText(message);
    if (!cliText) return null;
    const modelReached = (run.totalTokens ?? 0) > 0 || (run.costCents ?? 0) > 0;
    const failure = classifyFleetAgentFailure(cliText, { modelReached });
    if (!failure || failure.usageLimit) return null;
    if (
        failure.kind === 'not_signed_in' ||
        failure.kind === 'access_denied' ||
        failure.code === 'out_of_credit'
    ) {
        return failure.code;
    }
    return null;
}

/**
 * Whether the instance qualifies to be freed at `now`: unfinished in `todo`, no pull request, and
 * its latest run failed for a {@link failedRunSlotReason} and ended at least 24 hours ago. Returns
 * the reason code, or null.
 */
export function freeableSlotReason(
    instance: Pick<OpenRecurrenceInstance, 'status' | 'prNumber' | 'prUrl' | 'prState'>,
    latestRun: Pick<
        AgentRun,
        | 'status'
        | 'errorMessage'
        | 'totalTokens'
        | 'costCents'
        | 'finishedAt'
        | 'startedAt'
        | 'createdAt'
    > | null,
    now: Date,
): string | null {
    if (!latestRun) return null;
    if (instance.status !== TaskStatus.TODO) return null;
    if (instance.prNumber != null || instance.prUrl != null || instance.prState != null) {
        return null;
    }
    const reason = failedRunSlotReason(latestRun);
    if (!reason) return null;
    const endedAt = latestRun.finishedAt ?? latestRun.startedAt ?? latestRun.createdAt;
    if (!(endedAt instanceof Date) || Number.isNaN(endedAt.getTime())) return null;
    return now.getTime() - endedAt.getTime() >= TASK_CLOSED_PR_SLOT_HOLD_MS ? reason : null;
}

/**
 * The open instances of `template` once the ones that qualify are freed. Returns `open` itself
 * when the limit is not reached, no run store or transition service is bound, or nothing changed;
 * otherwise the count made again (so a skip record or a 409 never names an instance that was
 * freed, here or by a tick that won the race). Never throws for one instance: a lookup or move
 * that fails leaves that instance counted.
 */
export async function freeFailedInstanceSlots(
    deps: FailedSlotDeps,
    template: Task,
    maxOpen: number,
    open: OpenRecurrenceInstances,
    now: Date,
): Promise<OpenRecurrenceInstances> {
    if (!deps.agentRuns || !deps.transitions) return open;
    let current = open;
    const checked = new Set<string>();
    for (let round = 0; round < FREE_SLOT_ROUNDS && current.count >= maxOpen; round += 1) {
        // Instances that no longer hold their slot: freed here, or moved by someone else since
        // the count (a racing tick's cancel). Either way the count is made again.
        let gone = 0;
        for (const instance of current.instances) {
            if (current.count - gone < maxOpen) break;
            if (checked.has(instance.id)) continue;
            checked.add(instance.id);
            try {
                if ((await freeOne(deps, template, instance, now)) !== 'kept') gone += 1;
            } catch (err) {
                deps.warn(`Freeing the slot of ${instance.id} failed: ${err}`);
            }
        }
        if (gone === 0) break;
        current = await deps.tasks.countOpenRecurrenceInstances(template, now);
    }
    return current;
}

/**
 * `freed`: this call cancelled it. `moved`: it left `todo` since the count, or the cancel lost
 * its compare-and-set (another tick won): count again, record nothing. `kept`: still holds.
 */
async function freeOne(
    deps: FailedSlotDeps,
    template: Task,
    instance: OpenRecurrenceInstance,
    now: Date,
): Promise<'freed' | 'moved' | 'kept'> {
    // Cheap checks on the row the count returned before any run lookup.
    if (
        instance.status !== TaskStatus.TODO ||
        instance.prNumber != null ||
        instance.prUrl != null ||
        instance.prState != null
    ) {
        return 'kept';
    }
    const run = await deps.agentRuns!.findLatestForTask(instance.id);
    const reason = freeableSlotReason(instance, run, now);
    if (!reason) return 'kept';

    // Re-read the whole row: the move needs it, and it must still belong to THIS template.
    const row = await deps.tasks.findById(instance.id);
    if (!row || row.status !== TaskStatus.TODO) return 'moved';
    if (
        row.parentRecurringTaskId !== template.id ||
        row.userId !== template.userId ||
        row.prNumber != null ||
        row.prUrl != null ||
        row.prState != null
    ) {
        return 'kept';
    }
    try {
        await deps.transitions!.transition(row, TaskStatus.CANCELLED, {});
    } catch (err) {
        // The transition is a compare-and-set on `todo`: a loser gets "Cannot transition".
        deps.warn(`Freeing the slot of ${instance.id} did not land: ${err}`);
        return 'moved';
    }
    await recordFreed(deps, template, instance, reason, run?.id ?? null);
    return 'freed';
}

/** Best-effort: the move is the truth, the activity row explains it. */
async function recordFreed(
    deps: FailedSlotDeps,
    template: Task,
    instance: OpenRecurrenceInstance,
    reason: string,
    runId: string | null,
): Promise<void> {
    if (!deps.activityLog) return;
    try {
        const scope = ownershipScopeOf(template);
        await deps.activityLog.log({
            userId: template.userId,
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            actionType: ActivityActionType.TASK_TRANSITIONED,
            action: ActivityActionType.TASK_TRANSITIONED,
            status: ActivityStatus.COMPLETED,
            summary: `Cancelled ${instance.slug}: its run failed before doing any work (${reason}); freed its loop slot.`,
            details: {
                from: TaskStatus.TODO,
                to: TaskStatus.CANCELLED,
                force: false,
                source: 'schedule',
                reason: 'failed-run-slot-freed',
                reasonCode: reason,
                scheduleId: `recurring_task:${template.id}`,
                runId,
                resourceType: 'task',
                resourceId: instance.id,
            },
        });
    } catch (err) {
        deps.warn(`Activity row for freed slot ${instance.id} failed: ${err}`);
    }
}
