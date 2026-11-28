import { UnknownElementException } from '@nestjs/core/errors/exceptions/unknown-element.exception';

import { FleetNodeRepository } from '../../fleet/fleet-node.repository';
import { AppProvisioningService } from '../app-provisioning.service';
import { detectAppRepository } from '../app-repository-detector';

/**
 * FR-12 (owner decision 2026-09-25): while cloud App Work pushes are off, an Agent's run
 * on an App Work publishes only from a Fleet node, and the router holds the run for the
 * owner's fleet. An Agent the resolution rule picked for an owner with NO usable node
 * would be held for a fleet that does not exist and never open the provisioning pull
 * request, so "run any repository" stalled for everyone without a node. The start now
 * takes the agent-less path in exactly that case: the validated draft is delivered as
 * the platform's own pull request, and the Task waits, unassigned, for the owner.
 *
 * Every other case keeps the Agent as before: cloud pushes on, an owner with a node that
 * can take work, an Agent a person chose, and a process that cannot read the nodes.
 */
describe('App provisioning: an Agent that cannot publish (FR-12)', () => {
    const savedEnv = { ...process.env };
    const PR = 'https://github.com/me/helpdesk/pull/7';

    function appWork() {
        return {
            id: 'w1',
            userId: 'owner',
            name: 'Helpdesk',
            slug: 'helpdesk',
            kind: 'app',
            tenantId: null,
            organizationId: null,
            gitProvider: 'github',
            sourceRepository: {
                type: 'app_link',
                owner: 'me',
                repo: 'helpdesk',
                relatedRepositories: { website: { owner: 'me', repo: 'helpdesk' } },
            },
            getRepoOwner: () => 'me',
            getDataRepo: () => 'helpdesk-data',
            getWebsiteRepo: () => 'helpdesk',
        } as never;
    }

    /** What the inspection found: a runnable repository and a draft the validator accepts. */
    const detection = detectAppRepository({
        rootEntries: ['Dockerfile'],
        files: { Dockerfile: 'FROM node:22\nEXPOSE 3000\n' },
    });
    const inspection = {
        repository: { owner: 'me', repo: 'helpdesk', defaultBranch: 'main' },
        detection,
        draft: 'schemaVersion: 1\nkind: app\n',
        draftValid: true,
        draftIssues: [],
        files: {},
    };

    function setup(options: {
        nodes?: { status: string }[] | Error;
        /** The graph has no Fleet node repository at all (a lean process). */
        noRepository?: boolean;
        /** No ModuleRef bound. */
        noModuleRef?: boolean;
    }) {
        const tasks = {
            create: jest.fn(async (_userId: string, input: Record<string, unknown>) => ({
                id: 't-new',
                slug: 'T-9',
                ...input,
            })),
            runTask: jest.fn(
                async (_userId: string, _taskId: string, _options: unknown, _scope: unknown) => ({
                    taskId: 't-new',
                    agentId: 'a1',
                    runId: 'r1',
                }),
            ),
        };
        const taskRepository = {
            findByUserIdFiltered: jest.fn(async () => ({ rows: [], total: 0 })),
        };
        const resolver = {
            resolve: jest.fn(async () => ({ agentId: 'a1', source: 'tenant-default' as const })),
        };
        const notifications = { create: jest.fn(async (_notice: unknown) => undefined) };
        const nodes = {
            findByUser: jest.fn(async (_userId: string) => {
                if (options.nodes instanceof Error) throw options.nodes;
                return options.nodes ?? [];
            }),
        };
        const moduleRef = {
            get: jest.fn((token: unknown) => {
                if (token === FleetNodeRepository && !options.noRepository) return nodes;
                throw new UnknownElementException();
            }),
        };
        const service = new AppProvisioningService(
            { findById: jest.fn(async () => appWork()) } as never,
            undefined,
            tasks as never,
            taskRepository as never,
            resolver,
            notifications as never,
            undefined,
            undefined,
            (options.noModuleRef ? undefined : moduleRef) as never,
        );
        jest.spyOn(service, 'inspect').mockResolvedValue(inspection as never);
        const commitDraft = jest
            .spyOn(
                service as unknown as { commitDraft: () => Promise<string | null> },
                'commitDraft',
            )
            .mockResolvedValue(PR);
        return { service, tasks, nodes, notifications, commitDraft, moduleRef };
    }

    const ownerStart = { workId: 'w1', trigger: 'manual' as const, userId: 'owner' };

    beforeEach(() => {
        delete process.env.APP_WORKS_CLOUD_PUSH_ENABLED;
    });

    afterEach(() => {
        process.env = { ...savedEnv };
    });

    it('an owner with no Fleet node: the draft is delivered as a pull request, and no run is started', async () => {
        const { service, tasks, nodes, notifications, commitDraft } = setup({ nodes: [] });

        const result = await service.start(ownerStart);

        expect(detection.runnable).toBe(true);
        expect(nodes.findByUser).toHaveBeenCalledWith('owner');
        expect(result).toMatchObject({
            started: true,
            reason: null,
            agentId: null,
            pullRequestUrl: PR,
        });
        expect(commitDraft).toHaveBeenCalledTimes(1);
        // The Task is filed for the owner, unassigned, and nothing is run in the cloud.
        expect(tasks.create.mock.calls[0][1]).toMatchObject({ agentId: null, workId: 'w1' });
        expect(tasks.runTask).not.toHaveBeenCalled();
        // The owner is told why, and where the pull request is to review.
        expect(notifications.create).toHaveBeenCalledTimes(1);
        const notice = notifications.create.mock.calls[0][0] as {
            message: string;
            metadata: Record<string, unknown>;
        };
        expect(notice.metadata).toMatchObject({ code: 'appProvisioning.agentNeedsFleet' });
        expect(notice.message).toContain('Fleet node');
    });

    it.each([['enrolling'], ['disabled']])(
        'an owner whose only node is %s has no fleet to wait for: the same',
        async (status) => {
            const { service, tasks, commitDraft } = setup({ nodes: [{ status }] });
            const result = await service.start(ownerStart);
            expect(result).toMatchObject({ started: true, reason: null, agentId: null });
            expect(commitDraft).toHaveBeenCalledTimes(1);
            expect(tasks.runTask).not.toHaveBeenCalled();
        },
    );

    it.each([['online'], ['offline'], ['paused']])(
        'an owner with a node that is %s: the Agent runs, held for the fleet, and no draft is committed',
        async (status) => {
            const { service, tasks, commitDraft, notifications } = setup({
                nodes: [{ status: 'disabled' }, { status }],
            });
            const result = await service.start(ownerStart);
            expect(result).toMatchObject({
                started: true,
                reason: null,
                agentId: 'a1',
                runId: 'r1',
            });
            expect(tasks.runTask).toHaveBeenCalledWith(
                'owner',
                't-new',
                { agentId: 'a1' },
                expect.anything(),
            );
            expect(commitDraft).not.toHaveBeenCalled();
            expect(notifications.create).not.toHaveBeenCalled();
        },
    );

    it('cloud App Work pushes on: the Agent runs, and the nodes are not read', async () => {
        process.env.APP_WORKS_CLOUD_PUSH_ENABLED = 'true';
        const { service, tasks, nodes, commitDraft } = setup({ nodes: [] });
        const result = await service.start(ownerStart);
        expect(result).toMatchObject({ started: true, reason: null, agentId: 'a1' });
        expect(tasks.runTask).toHaveBeenCalledTimes(1);
        expect(nodes.findByUser).not.toHaveBeenCalled();
        expect(commitDraft).not.toHaveBeenCalled();
    });

    it('an Agent a person chose is never second-guessed', async () => {
        const { service, tasks, nodes } = setup({ nodes: [] });
        const result = await service.start({ ...ownerStart, agentId: 'a2' });
        expect(result.agentId).toBe('a2');
        expect(tasks.runTask).toHaveBeenCalledWith(
            'owner',
            't-new',
            { agentId: 'a2' },
            expect.anything(),
        );
        expect(nodes.findByUser).not.toHaveBeenCalled();
    });

    it.each([
        ['the graph has no Fleet node repository', { noRepository: true }],
        ['no ModuleRef is bound', { noModuleRef: true }],
        ['reading the nodes fails', { nodes: new Error('db down') }],
    ])('%s: the Agent is kept, as before', async (_name, options) => {
        const { service, tasks, commitDraft } = setup(options);
        const result = await service.start(ownerStart);
        expect(result).toMatchObject({ started: true, reason: null, agentId: 'a1' });
        expect(tasks.runTask).toHaveBeenCalledTimes(1);
        expect(commitDraft).not.toHaveBeenCalled();
    });
});
