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
        await this.works.update(workId, {
            pausedAt: new Date(),
            pausedByUserId: actorUserId,
            pauseReason: normalizeReason(reason),
        });
        const after = await this.require(workId);
        this.logger.log(`Work ${workId} PAUSED by ${actorUserId}`);
        return { ...WorkPauseService.stateOf(after), changed: true };
    }

    async resume(workId: string, actorUserId: string): Promise<WorkPauseResult> {
        const work = await this.require(workId);
        if (!isWorkPaused(work)) {
            return { ...WorkPauseService.stateOf(work), changed: false, releasedCount: 0 };
        }
        await this.works.update(workId, {
            pausedAt: null,
            pausedByUserId: null,
            pauseReason: null,
        });
        const releasedCount = await this.releaseHeld(workId);
        this.logger.log(
            `Work ${workId} RESUMED by ${actorUserId} (released ${releasedCount} held run(s))`,
        );
        const after = await this.require(workId);
        return { ...WorkPauseService.stateOf(after), changed: true, releasedCount };
    }

    private async releaseHeld(workId: string): Promise<number> {
        if (!this.dispatchGate || typeof this.dispatchGate.promoteParkedForWork !== 'function')
            return 0;
        try {
            const result = await this.dispatchGate.promoteParkedForWork(workId);
            return result.promoted;
        } catch (err) {
            // Never fail the Resume: the sweeper's tick releases what is left.
            this.logger.warn(`Work ${workId}: releasing held runs failed: ${err}`);
            return 0;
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
