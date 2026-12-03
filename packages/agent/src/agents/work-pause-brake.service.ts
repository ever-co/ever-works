import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Repository } from 'typeorm';
import { Work, isWorkPaused } from '../entities/work.entity';
import type { RunWorkPause } from './run-work-pause';

/**
 * Work pause — the implementation behind {@link RUN_WORK_PAUSE}.
 *
 * One primary-key read of a Work's `pausedAt`, per admission. A Work that no
 * longer exists is NOT paused: nothing can be paused that is not there, and
 * refusing would turn a missing-Work bug into a silent, permanent park.
 *
 * A read that throws propagates: the middleware admits the run (fail-open,
 * see `run-work-pause.ts`).
 */
@Injectable()
export class WorkPauseBrakeService implements RunWorkPause {
    constructor(@Optional() @InjectRepository(Work) private readonly works?: Repository<Work>) {}

    async isWorkPaused(workId: string): Promise<boolean> {
        if (!workId || !this.works) return false;
        const work = await this.works.findOne({
            where: { id: workId },
            select: { id: true, pausedAt: true },
        });
        return isWorkPaused(work);
    }
}
