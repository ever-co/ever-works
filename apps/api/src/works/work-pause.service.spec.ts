import { NotFoundException } from '@nestjs/common';
import { WorkPauseService } from './work-pause.service';

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Work pause — the service. Pause and Resume are idempotent, Resume releases
 * the runs held while paused, and a failing release never fails the Resume.
 */
describe('WorkPauseService', () => {
    let row: any;
    let works: { findById: jest.Mock; update: jest.Mock };
    let gate: { promoteParkedForWork: jest.Mock };

    beforeEach(() => {
        row = { id: 'work-1', pausedAt: null, pausedByUserId: null, pauseReason: null };
        works = {
            findById: jest.fn(async () => ({ ...row })),
            update: jest.fn(async (_id: string, patch: Record<string, unknown>) => {
                row = { ...row, ...patch };
                return { ...row };
            }),
        };
        gate = {
            promoteParkedForWork: jest
                .fn()
                .mockResolvedValue({ promoted: 3, works: 1, budgetExhausted: false }),
        };
    });

    const make = (withGate = true) =>
        new WorkPauseService(works as any, withGate ? (gate as any) : undefined);

    it('pauses a running Work and records who, when and why', async () => {
        const result = await make().pause('work-1', 'user-1', '  out of credits  ');
        expect(result.changed).toBe(true);
        expect(result.paused).toBe(true);
        expect(result.pausedByUserId).toBe('user-1');
        expect(result.pauseReason).toBe('out of credits');
        expect(typeof result.pausedAt).toBe('string');
        expect(works.update).toHaveBeenCalledWith(
            'work-1',
            expect.objectContaining({ pausedByUserId: 'user-1', pauseReason: 'out of credits' }),
        );
        expect(works.update.mock.calls[0][1].pausedAt).toBeInstanceOf(Date);
    });

    it('stores no note for a blank reason and caps a long one at 500', async () => {
        await make().pause('work-1', 'user-1', '   ');
        expect(works.update.mock.calls[0][1].pauseReason).toBeNull();
        row.pausedAt = null;
        await make().pause('work-1', 'user-1', 'x'.repeat(600));
        expect(works.update.mock.calls[1][1].pauseReason).toHaveLength(500);
    });

    it('keeps the first pause when pausing a paused Work', async () => {
        row = {
            ...row,
            pausedAt: new Date('2026-12-03T08:00:00Z'),
            pausedByUserId: 'first',
            pauseReason: 'first',
        };
        const result = await make().pause('work-1', 'user-2', 'second');
        expect(result.changed).toBe(false);
        expect(result.pausedByUserId).toBe('first');
        expect(result.pausedAt).toBe('2026-12-03T08:00:00.000Z');
        expect(works.update).not.toHaveBeenCalled();
    });

    it('resumes a paused Work, clears the pause and releases held runs', async () => {
        row = { ...row, pausedAt: new Date(), pausedByUserId: 'user-1', pauseReason: 'note' };
        const result = await make().resume('work-1', 'user-1');
        expect(works.update).toHaveBeenCalledWith('work-1', {
            pausedAt: null,
            pausedByUserId: null,
            pauseReason: null,
        });
        expect(gate.promoteParkedForWork).toHaveBeenCalledWith('work-1');
        expect(result).toEqual({
            paused: false,
            pausedAt: null,
            pausedByUserId: null,
            pauseReason: null,
            changed: true,
            releasedCount: 3,
        });
        // `update` re-reads the row: one read before, none after.
        expect(works.findById).toHaveBeenCalledTimes(1);
    });

    it('resuming a running Work is a no-op', async () => {
        const result = await make().resume('work-1', 'user-1');
        expect(result.changed).toBe(false);
        expect(result.releasedCount).toBe(0);
        expect(works.update).not.toHaveBeenCalled();
        expect(gate.promoteParkedForWork).not.toHaveBeenCalled();
    });

    it('a failing release never fails the Resume', async () => {
        row.pausedAt = new Date();
        gate.promoteParkedForWork.mockRejectedValue(new Error('queue down'));
        const result = await make().resume('work-1', 'user-1');
        expect(result.changed).toBe(true);
        expect(result.paused).toBe(false);
        expect(result.releasedCount).toBe(0);
        expect(result.releaseDeferred).toBe(true);
    });

    it('resumes without a dispatch gate (the sweeper releases instead)', async () => {
        row.pausedAt = new Date();
        const result = await make(false).resume('work-1', 'user-1');
        expect(result.changed).toBe(true);
        expect(result.releasedCount).toBe(0);
        expect(result.releaseDeferred).toBe(true);
    });

    it('404s for a Work that does not exist', async () => {
        works.findById.mockResolvedValue(null);
        await expect(make().pause('missing', 'user-1')).rejects.toBeInstanceOf(NotFoundException);
        await expect(make().resume('missing', 'user-1')).rejects.toBeInstanceOf(NotFoundException);
    });
});
