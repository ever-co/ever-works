// Barrels the controller imports for DI tokens only; the real ones pull
// `better-auth` (ESM) through the auth module.
jest.mock('@ever-works/agent/services', () => ({
    WorkOwnershipService: class WorkOwnershipService {},
}));
jest.mock('@ever-works/agent/activity-log', () => ({
    ActivityLogService: class ActivityLogService {},
}));
jest.mock('../auth', () => ({
    AuthSessionGuard: class AuthSessionGuard {},
    CurrentUser: () => () => undefined,
}));

import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/types/auth.types';
import { WorkPauseController } from './work-pause.controller';

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Work pause — the controller: editors only, a secret in the note is refused
 * before anything is stored, a fleet run may pause but never resume, and the
 * activity log records only real changes.
 */
describe('WorkPauseController', () => {
    const session = { userId: 'user-1', authMethod: 'session' } as AuthenticatedUser;
    const runToken = {
        fleetRunCredential: { jobId: 'j1', organizationId: null, agentId: 'a1' },
    } as any;

    let pauses: { pause: jest.Mock; resume: jest.Mock };
    let ownership: { ensureCanEdit: jest.Mock };
    let activityLog: { log: jest.Mock };
    let controller: WorkPauseController;

    const state = (paused: boolean, changed: boolean, extra: Record<string, unknown> = {}) => ({
        paused,
        pausedAt: paused ? '2026-12-03T08:00:00.000Z' : null,
        pausedByUserId: paused ? 'user-1' : null,
        pauseReason: null,
        changed,
        ...extra,
    });

    beforeEach(() => {
        pauses = {
            pause: jest.fn().mockResolvedValue(state(true, true)),
            resume: jest.fn().mockResolvedValue(state(false, true, { releasedCount: 2 })),
        };
        ownership = { ensureCanEdit: jest.fn().mockResolvedValue(undefined) };
        activityLog = { log: jest.fn().mockResolvedValue(undefined) };
        controller = new WorkPauseController(pauses as any, ownership as any, activityLog as any);
    });

    it('pauses after the editor check and logs the change', async () => {
        await expect(controller.pause(session, 'work-1', { reason: ' budget ' })).resolves.toEqual(
            state(true, true),
        );
        expect(ownership.ensureCanEdit).toHaveBeenCalledWith('work-1', 'user-1');
        expect(pauses.pause).toHaveBeenCalledWith('work-1', 'user-1', 'budget');
        expect(activityLog.log).toHaveBeenCalledWith(
            expect.objectContaining({
                workId: 'work-1',
                action: 'work.paused',
                details: { hasReason: true },
            }),
        );
    });

    it('passes no note when the body has none', async () => {
        await controller.pause(session, 'work-1', undefined);
        expect(pauses.pause).toHaveBeenCalledWith('work-1', 'user-1', null);
    });

    it('refuses a note that looks like a secret and stores nothing', async () => {
        await expect(
            // Built at run time so no token-shaped literal sits in the repo.
            controller.pause(session, 'work-1', { reason: `key ${'ghp_'}${'a'.repeat(36)}` }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(pauses.pause).not.toHaveBeenCalled();
    });

    it('checks edit rights before it reads the note', async () => {
        ownership.ensureCanEdit.mockRejectedValue(new ForbiddenException());
        await expect(
            controller.pause(session, 'work-1', { reason: `key ${'ghp_'}${'a'.repeat(36)}` }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(pauses.pause).not.toHaveBeenCalled();
    });

    it('does not pause when the editor check fails', async () => {
        ownership.ensureCanEdit.mockRejectedValue(new ForbiddenException());
        await expect(controller.pause(session, 'work-1', {})).rejects.toBeInstanceOf(
            ForbiddenException,
        );
        expect(pauses.pause).not.toHaveBeenCalled();
    });

    it('logs nothing for a pause that changed nothing', async () => {
        pauses.pause.mockResolvedValue(state(true, false));
        await controller.pause(session, 'work-1', {});
        expect(activityLog.log).not.toHaveBeenCalled();
    });

    it('resumes after the editor check and logs the released count', async () => {
        await expect(controller.resume(session, 'work-1', {} as any)).resolves.toEqual(
            state(false, true, { releasedCount: 2 }),
        );
        expect(ownership.ensureCanEdit).toHaveBeenCalledWith('work-1', 'user-1');
        expect(activityLog.log).toHaveBeenCalledWith(
            expect.objectContaining({ action: 'work.resumed', details: { releasedCount: 2 } }),
        );
    });

    it('a fleet run may pause but never resume', async () => {
        await expect(controller.resume(session, 'work-1', runToken)).rejects.toBeInstanceOf(
            ForbiddenException,
        );
        expect(pauses.resume).not.toHaveBeenCalled();
    });

    it('a failing activity log never fails the request', async () => {
        activityLog.log.mockRejectedValue(new Error('log down'));
        await expect(controller.pause(session, 'work-1', {})).resolves.toEqual(state(true, true));
    });
});
