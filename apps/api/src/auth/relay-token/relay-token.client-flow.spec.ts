jest.mock('@ever-works/agent/tasks-domain', () => ({
    TasksService: class {},
    TaskChatService: class {},
    TaskReviewRejectionService: class {},
    TaskWorkspaceService: class {},
    TaskPrStatusService: class {},
    TaskStatus: {
        BACKLOG: 'backlog',
        TODO: 'todo',
        IN_PROGRESS: 'in_progress',
        IN_REVIEW: 'in_review',
        BLOCKED: 'blocked',
        DONE: 'done',
        CANCELLED: 'cancelled',
    },
    TaskPriority: { P3: 'p3' },
    RUN_BATCH_MAX_TASKS: 20,
}));
jest.mock('@ever-works/agent/database', () => ({
    UserRepository: class UserRepository {},
    PluginUsageRepository: class {},
    AgentRepository: class {},
    ownershipScopeOf: () => ({ tenantId: null, organizationId: null }),
}));
jest.mock('@ever-works/agent/fleet', () => ({
    FleetRunCredentialService: class FleetRunCredentialService {},
}));
jest.mock('@ever-works/agent/services', () => ({ DecisionConflictService: class {} }));
jest.mock('@ever-works/agent/activity-log', () => ({ ActivityLogService: class {} }));
jest.mock('@ever-works/agent/agents', () => ({ AgentEscalationService: class {} }));

import 'reflect-metadata';
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { UserRepository } from '@ever-works/agent/database';
import { AuthSessionGuard } from '../guards/auth-session.guard';
import { ApiKeyService } from '../services/api-key.service';
import { InboxController } from '../../inbox/inbox.controller';
import { TasksController } from '../../tasks/tasks.controller';
import {
    AI_RELAY_TOKEN_EXCHANGE_ENABLED_ENV,
    AI_RELAY_TOKEN_SECRET_ENV,
    RelayTokenService,
    type RelayName,
} from './relay-token.service';

/**
 * AI-relay credential, slice (b), API side: the hosted MCP server and the in-app assistant now send
 * a relay token (`ew_rly_…`) instead of the person's session, and they still send the header
 * marker. This drives the REAL token service and the REAL `AuthSessionGuard` into the REAL Task and
 * Inbox controllers, with the exchange switched ON, and pins what such a call can and cannot do:
 *
 *   can    — read Tasks, post an ordinary chat message as the person;
 *   cannot — answer a fleet run's parked question (through the Task chat or the Inbox), answer an
 *            Inbox approval or escalation, or resolve a Task escalation.
 *
 * (The exchange endpoint itself, and the guard's refusals, are pinned in the slice (a) specs.)
 */
const SECRET = 'a-dedicated-relay-secret-of-at-least-32-chars';
const OWNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TASK = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ESCALATION = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ITEM = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const scope = { tenantId: 't-1', organizationId: 'o-1' };
const USER = {
    id: OWNER,
    email: 'person@example.com',
    username: 'person',
    registrationProvider: 'email',
    emailVerified: true,
    isActive: true,
    avatar: null,
};

function buildGuard(relayTokens: RelayTokenService) {
    const userRepository = { findById: jest.fn().mockResolvedValue(USER) };
    const moduleRef = {
        get: jest.fn((token: unknown) => {
            if (token === RelayTokenService) return relayTokens;
            if (token === UserRepository) return userRepository;
            if (token === ApiKeyService) return { validateKey: jest.fn() };
            throw new Error(`Unexpected token: ${String(token)}`);
        }),
    };
    const reflector = { getAllAndOverride: jest.fn().mockReturnValue(undefined) };
    const authProvider = { authenticate: jest.fn().mockResolvedValue(null) };
    return new AuthSessionGuard(reflector as never, moduleRef as never, authProvider as never);
}

function http(request: unknown) {
    return {
        getType: () => 'http',
        switchToHttp: () => ({ getRequest: () => request }),
        getHandler: () => () => undefined,
        getClass: () => class {},
    } as never;
}

function buildTasks() {
    const service = {
        getReadable: jest.fn().mockResolvedValue({ id: TASK, visibility: 'organization' }),
        getOne: jest.fn().mockResolvedValue({ id: TASK }),
    };
    const chat = { post: jest.fn().mockResolvedValue({ id: 'm-1' }) };
    const escalations = { resolveForTask: jest.fn().mockResolvedValue({}) };
    const agents = { findByUserIdScoped: jest.fn().mockResolvedValue({ rows: [] }) };
    const controller = new TasksController(
        service as never,
        chat as never,
        {} as never,
        agents as never,
        {} as never,
        {} as never,
        {} as never,
        escalations as never,
        {} as never,
        { getScope: () => scope } as never,
    );
    return { controller, service, chat, escalations };
}

function buildInbox() {
    const service = {
        getForUser: jest.fn(),
        reply: jest.fn().mockResolvedValue({ item: { id: ITEM }, routed: 'steered' }),
    };
    return { controller: new InboxController(service as never), service };
}

describe('relay tokens in the Task and Inbox flows (slice b, exchange on)', () => {
    const saved = { ...process.env };

    beforeEach(() => {
        process.env[AI_RELAY_TOKEN_EXCHANGE_ENABLED_ENV] = 'true';
        process.env[AI_RELAY_TOKEN_SECRET_ENV] = SECRET;
    });

    afterEach(() => {
        process.env = { ...saved };
    });

    /**
     * What a relay sends after slice (b): the token as the bearer, plus (or, for a client that left
     * it out, without) the advisory marker. Returns the request after the real guard stamped it.
     */
    async function relayRequest(relay: RelayName, withMarker: boolean) {
        const relayTokens = new RelayTokenService();
        const { token } = relayTokens.issue(OWNER, relay);
        const request: Record<string, any> = {
            headers: {
                authorization: `Bearer ${token}`,
                ...(withMarker ? { 'x-ever-works-relay': relay } : {}),
            },
        };
        await expect(buildGuard(relayTokens).canActivate(http(request))).resolves.toBe(true);
        return request;
    }

    describe.each([
        ['mcp', true],
        ['mcp', false],
        ['assistant', true],
        ['assistant', false],
    ] as const)('a %s relay token (marker sent: %s)', (relay, withMarker) => {
        it('is stamped as the relay, for the person who owns the session it came from', async () => {
            const request = await relayRequest(relay, withMarker);
            expect(request.user).toMatchObject({
                userId: OWNER,
                authMethod: relay === 'mcp' ? 'mcp-relay' : 'assistant-relay',
            });
        });

        it('can read a Task', async () => {
            const request = await relayRequest(relay, withMarker);
            const { controller, service } = buildTasks();
            await expect(controller.getOne(request.user, TASK)).resolves.toMatchObject({
                id: TASK,
            });
            expect(service.getReadable).toHaveBeenCalledWith(OWNER, TASK, scope);
        });

        it('can post a plain chat message as the person, but never answers the parked question', async () => {
            const request = await relayRequest(relay, withMarker);
            const { controller, chat } = buildTasks();
            await controller.postChat(
                request.user,
                TASK,
                { body: 'a note' } as never,
                request as never,
            );

            expect(chat.post).toHaveBeenCalledTimes(1);
            const [owner, input] = chat.post.mock.calls[0];
            expect(owner).toBe(OWNER);
            expect(input).toMatchObject({ authorType: 'user', authorId: OWNER, body: 'a note' });
            expect(input.answersParkedQuestion).toBeUndefined();
        });

        it.each(['question', 'approval', 'escalation'])(
            'cannot answer an Inbox %s',
            async (kind) => {
                const request = await relayRequest(relay, withMarker);
                const { controller, service } = buildInbox();
                service.getForUser.mockResolvedValue({ id: ITEM, kind });
                await expect(
                    controller.reply(request.user, ITEM, { text: 'Use Postgres' }),
                ).rejects.toBeInstanceOf(ForbiddenException);
                expect(service.reply).not.toHaveBeenCalled();
            },
        );

        it('cannot resolve a Task escalation', async () => {
            const request = await relayRequest(relay, withMarker);
            const { controller, service, escalations } = buildTasks();
            await expect(
                controller.resolveEscalation(request.user, TASK, ESCALATION, {
                    note: 'ok',
                } as never),
            ).rejects.toBeInstanceOf(ForbiddenException);
            expect(service.getOne).not.toHaveBeenCalled();
            expect(escalations.resolveForTask).not.toHaveBeenCalled();
        });
    });

    describe('the same calls with the person’s own session keep working (nothing was taken from a person)', () => {
        const session = { userId: OWNER, authMethod: 'session' } as never;

        it('a session chat post with no marker still answers the parked question', async () => {
            const { controller, chat } = buildTasks();
            await controller.postChat(
                session,
                TASK,
                { body: 'answer' } as never,
                {
                    headers: {},
                } as never,
            );
            expect(chat.post.mock.calls[0][1].answersParkedQuestion).toBe(true);
        });

        it('a session can answer an Inbox question', async () => {
            const { controller, service } = buildInbox();
            await controller.reply(session, ITEM, { text: 'Use Postgres' });
            expect(service.reply).toHaveBeenCalledTimes(1);
        });
    });

    describe('with the exchange switched off the same token is not a credential at all', () => {
        it('is refused with a 401 and never reaches a controller', async () => {
            const relayTokens = new RelayTokenService();
            const { token } = relayTokens.issue(OWNER, 'mcp');
            process.env[AI_RELAY_TOKEN_EXCHANGE_ENABLED_ENV] = 'false';
            const request = { headers: { authorization: `Bearer ${token}` } };
            await expect(buildGuard(relayTokens).canActivate(http(request))).rejects.toBeInstanceOf(
                UnauthorizedException,
            );
        });
    });
});
