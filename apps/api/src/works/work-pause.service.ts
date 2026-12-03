import { Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { WorkRepository } from '@ever-works/agent/database';
import { isWorkPaused, type Work } from '@ever-works/agent/entities';
import { RunDispatchGateService } from '@ever-works/agent/agents';

/** The pause note's limit, shared with the column (`works.pauseReason varchar(500)`). */
export const WORK_PAUSE_REASON_MAX = 500;

export interface WorkPauseState {
    paused: boolean;
    pausedAt: string | null;
    pausedByUserId: string | null;
    pauseReason: string | null;
}

export interface WorkPauseResult extends WorkPauseState {
    /** False when the Work was already in the asked-for state (a double click, a stale tab). */
    changed: boolean;
    /** Resume only: runs held while paused that went out again right away. */
    releasedCount?: number;
    /**
     * Resume only: true when the held runs could not be released now. They
     * stay held and the stuck-run sweeper's next tick releases them, so a
     * `releasedCount` of 0 then means "later", not "none".
     */
    releaseDeferred?: boolean;
}

/**
 * Work pause — pause and resume one Work.
 *
 * Pausing starts nothing new for the Work and stops nothing already running:
 * every autonomous start point keyed on a Work (scheduled item updates, source
 * validation, data-repository sync, template auto-update, comparisons,
 * community pull requests, an App Work's upstream sync, a Mission's planner for
 * the Work) skips it, and every agent run for it parks `work-paused` at the
 * dispatch gate. Resuming clears the pause and releases those held runs.
 *
 * Both are idempotent: pausing a paused Work keeps the first time, author and
 * note (`changed: false`), and resuming a running Work is a no-op.
 */
@Injectable()
export class WorkPauseService {
    private readonly logger = new Logger(WorkPauseService.name);

    constructor(
        private readonly works: WorkRepository,
        // Absent in trimmed installs: the sweeper's tick then releases held runs instead.
        @Optional() private readonly dispatchGate?: RunDispatchGateService,
    ) {}

    static stateOf(
        work: Pick<Work, 'pausedAt' | 'pausedByUserId' | 'pauseReason'>,
    ): WorkPauseState {
        const paused = isWorkPaused(work);
        return {
            paused,
            pausedAt: paused && work.pausedAt ? new Date(work.pausedAt).toISOString() : null,
            pausedByUserId: paused ? (work.pausedByUserId ?? null) : null,
            pauseReason: paused ? (work.pauseReason ?? null) : null,
        };
    }

    async pause(
        workId: string,
        actorUserId: string,
        reason?: string | null,
    ): Promise<WorkPauseResult> {
        const work = await this.require(workId);
        if (isWorkPaused(work)) {
            return { ...WorkPauseService.stateOf(work), changed: false };
        }
        // `update` re-reads the row, so the result is what was stored.
        const after =
            (await this.works.update(workId, {
                pausedAt: new Date(),
                pausedByUserId: actorUserId,
                pauseReason: normalizeReason(reason),
            })) ?? (await this.require(workId));
        this.logger.log(`Work ${workId} PAUSED by ${actorUserId}`);
        return { ...WorkPauseService.stateOf(after), changed: true };
    }

    async resume(workId: string, actorUserId: string): Promise<WorkPauseResult> {
        const work = await this.require(workId);
        if (!isWorkPaused(work)) {
            return { ...WorkPauseService.stateOf(work), changed: false, releasedCount: 0 };
        }
        const after =
            (await this.works.update(workId, {
                pausedAt: null,
                pausedByUserId: null,
                pauseReason: null,
            })) ?? (await this.require(workId));
        const release = await this.releaseHeld(workId);
        this.logger.log(
            `Work ${workId} RESUMED by ${actorUserId} (released ${release.releasedCount} held run(s))`,
        );
        const result: WorkPauseResult = {
            ...WorkPauseService.stateOf(after),
            changed: true,
            releasedCount: release.releasedCount,
        };
        if (release.deferred) result.releaseDeferred = true;
        return result;
    }

    private async releaseHeld(
        workId: string,
    ): Promise<{ releasedCount: number; deferred: boolean }> {
        if (!this.dispatchGate || typeof this.dispatchGate.promoteParkedForWork !== 'function') {
            // No gate in this install: the sweeper's tick releases held runs.
            return { releasedCount: 0, deferred: true };
        }
        try {
            const result = await this.dispatchGate.promoteParkedForWork(workId);
            return { releasedCount: result.promoted, deferred: false };
        } catch (err) {
            // Never fail the Resume: the sweeper's tick releases what is left.
            this.logger.warn(`Work ${workId}: releasing held runs failed: ${err}`);
            return { releasedCount: 0, deferred: true };
        }
    }

    private async require(workId: string): Promise<Work> {
        const work = await this.works.findById(workId);
        if (!work) throw new NotFoundException('Work not found');
        return work;
    }
}

function normalizeReason(reason: string | null | undefined): string | null {
    if (typeof reason !== 'string') return null;
    const trimmed = reason.trim();
    if (!trimmed) return null;
    return trimmed.length > WORK_PAUSE_REASON_MAX
        ? trimmed.slice(0, WORK_PAUSE_REASON_MAX)
        : trimmed;
}
