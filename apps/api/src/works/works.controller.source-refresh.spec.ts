// `POST /api/works/:id/source/refresh` through the REAL route handler: the order of its
// refusals (a body that names a repository, an automated credential, a non-editor) and how the
// service's answer reaches the caller. The service itself is a double here; its own spec
// (`work-source-repository-refresh.service.spec.ts`) covers what it reads and writes.
//
// The agent runtime tree is mocked at module scope, as in the other WorksController specs, so
// importing the controller does not pull in the agent's DI graph. The ONE function this route
// needs from the services barrel is the real one, loaded from its own module (the precedent is
// `work-app-spec.controller.spec.ts`).
jest.mock('@ever-works/agent/dto', () => ({}));
jest.mock('@ever-works/agent/items-generator', () => ({}));
jest.mock('@ever-works/agent/services', () => ({
    assertNoCallerSuppliedTarget: jest.requireActual(
        '../../../../packages/agent/src/services/work-source-repository-refresh.service',
    ).assertNoCallerSuppliedTarget,
}));
jest.mock('@ever-works/agent/comparison-generator', () => ({}));
jest.mock('@ever-works/agent/template-catalog', () => ({}));
jest.mock('@ever-works/agent/generators', () => ({
    getDefaultWebsiteTemplateId: jest.fn(() => 'default-template'),
}));
jest.mock('@ever-works/agent/community-pr', () => ({}));
jest.mock('@ever-works/agent/database', () => ({}));
jest.mock('@ever-works/agent/cache', () => ({
    CACHE_MANAGER: 'CACHE_MANAGER',
}));
jest.mock('@ever-works/agent/entities', () => ({
    ActivityActionType: { WORK_UPDATED: 'WORK_UPDATED' },
    ActivityStatus: { COMPLETED: 'COMPLETED' },
    WorkScheduleStatus: { ACTIVE: 'ACTIVE' },
}));
jest.mock('@ever-works/agent/subscriptions', () => ({}));
jest.mock('@ever-works/agent/activity-log', () => ({}));
jest.mock('../auth', () => ({
    AuthService: class {},
    AuthSessionGuard: class {},
    CurrentUser: () => () => undefined,
}));

import 'reflect-metadata';
import {
    BadRequestException,
    ConflictException,
    ForbiddenException,
    HttpStatus,
    RequestMethod,
    ServiceUnavailableException,
} from '@nestjs/common';
import { HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { WorksController } from './works.controller';
import type { AuthenticatedUser } from '../auth/types/auth.types';

const WORK_ID = 'work-1';
const auth: AuthenticatedUser = { userId: 'editor-1' } as AuthenticatedUser;

function build(opts: { sourceRefresh?: { followMovedRepository: jest.Mock } | null } = {}) {
    const workOwnershipService = {
        ensureCanEdit: jest.fn().mockResolvedValue({ work: { id: WORK_ID } }),
    };
    const sourceRefresh =
        opts.sourceRefresh === null
            ? undefined
            : (opts.sourceRefresh ?? {
                  followMovedRepository: jest.fn().mockResolvedValue({
                      outcome: 'updated',
                      changed: true,
                      previous: 'ever-jobs/ever-jobs',
                      current: 'ever-co/ever-jobs',
                  }),
              });
    // Positional construction, as every WorksController spec does: only the two slots this
    // route reads are real doubles; `installClaims` (the slot before) stays unbound.
    const slots: unknown[] = new Array(28).fill({});
    slots[10] = workOwnershipService;
    const controller = new (
        WorksController as unknown as new (...args: unknown[]) => WorksController
    )(...slots, undefined, sourceRefresh);
    return { controller, workOwnershipService, sourceRefresh };
}

describe('WorksController — POST /api/works/:id/source/refresh', () => {
    it('is routed as POST works/:id/source/refresh under the api controller, answering 200', () => {
        const handler = WorksController.prototype.refreshWorkSource;
        expect(Reflect.getMetadata(PATH_METADATA, WorksController)).toBe('api');
        expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('works/:id/source/refresh');
        expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.POST);
        expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(HttpStatus.OK);
        // One GitHub read per call, with the Work owner's credential: an editor's loop is capped.
        expect(Reflect.getMetadata('THROTTLER:LIMITlong', handler)).toBe(10);
        expect(Reflect.getMetadata('THROTTLER:TTLlong', handler)).toBe(60_000);
    });

    it('answers both names when the Work followed a move, asking with the caller as the actor', async () => {
        const { controller, workOwnershipService, sourceRefresh } = build();

        await expect(controller.refreshWorkSource(auth, WORK_ID, {}, {} as never)).resolves.toEqual(
            {
                status: 'success',
                outcome: 'updated',
                changed: true,
                previous: 'ever-jobs/ever-jobs',
                current: 'ever-co/ever-jobs',
            },
        );
        expect(workOwnershipService.ensureCanEdit).toHaveBeenCalledWith(WORK_ID, 'editor-1');
        expect(sourceRefresh!.followMovedRepository).toHaveBeenCalledWith(WORK_ID, {
            trigger: 'manual',
            actorUserId: 'editor-1',
        });
    });

    it.each([
        { owner: 'attacker' },
        { repo: 'other' },
        { url: 'https://github.com/attacker/other' },
        { fullName: 'attacker/other' },
        { repositoryId: '1' },
        { sourceRepository: { owner: 'attacker', repo: 'other' } },
    ])('refuses a body that names a repository (%j) before reading anything', async (body) => {
        const { controller, workOwnershipService, sourceRefresh } = build();

        await expect(
            controller.refreshWorkSource(auth, WORK_ID, body, {} as never),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(workOwnershipService.ensureCanEdit).not.toHaveBeenCalled();
        expect(sourceRefresh!.followMovedRepository).not.toHaveBeenCalled();
    });

    it('never hands the body to the service: the only inputs are the Work id and the caller', async () => {
        const { controller, sourceRefresh } = build();

        // A key that is not on the refusal list is not a way in either: it is simply never read.
        await controller.refreshWorkSource(
            auth,
            WORK_ID,
            { Owner: 'attacker', target_repo: 'x' },
            {} as never,
        );

        expect(sourceRefresh!.followMovedRepository).toHaveBeenCalledTimes(1);
        expect(sourceRefresh!.followMovedRepository.mock.calls[0]).toEqual([
            WORK_ID,
            { trigger: 'manual', actorUserId: 'editor-1' },
        ]);
    });

    it('refuses a fleet-run credential before the editor check', async () => {
        const { controller, workOwnershipService, sourceRefresh } = build();
        const fleetRun = { fleetRunCredential: { runId: 'run-1' } };

        await expect(
            controller.refreshWorkSource(auth, WORK_ID, undefined, fleetRun as never),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(workOwnershipService.ensureCanEdit).not.toHaveBeenCalled();
        expect(sourceRefresh!.followMovedRepository).not.toHaveBeenCalled();
    });

    it('stops at the editor check for a caller who cannot edit the Work', async () => {
        const { controller, workOwnershipService, sourceRefresh } = build();
        workOwnershipService.ensureCanEdit.mockRejectedValue(new ForbiddenException('viewer'));

        await expect(
            controller.refreshWorkSource(auth, WORK_ID, undefined, {} as never),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(sourceRefresh!.followMovedRepository).not.toHaveBeenCalled();
    });

    it.each([
        ['refused', 'repository-id-mismatch'],
        ['refused', 'repository-not-found'],
        ['unsupported', 'not-github'],
    ])(
        'answers 409 when the service %s the follow (%s), naming nothing new',
        async (outcome, reason) => {
            const followMovedRepository = jest.fn().mockResolvedValue({
                outcome,
                changed: false,
                previous: 'ever-jobs/ever-jobs',
                current: 'ever-jobs/ever-jobs',
                reason,
            });
            const { controller } = build({ sourceRefresh: { followMovedRepository } });

            const error = await controller
                .refreshWorkSource(auth, WORK_ID, undefined, {} as never)
                .catch((e) => e);

            expect(error).toBeInstanceOf(ConflictException);
            expect((error as ConflictException).getResponse()).toMatchObject({ outcome, reason });
            expect((error as ConflictException).getResponse()).not.toHaveProperty('current');
        },
    );

    it('answers 503 in a graph without the refresh service, after the editor check', async () => {
        const { controller, workOwnershipService } = build({ sourceRefresh: null });

        await expect(
            controller.refreshWorkSource(auth, WORK_ID, undefined, {} as never),
        ).rejects.toBeInstanceOf(ServiceUnavailableException);
        expect(workOwnershipService.ensureCanEdit).toHaveBeenCalledTimes(1);
    });
});
