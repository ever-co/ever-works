jest.mock('@ever-works/agent/database', () => ({}));
jest.mock('@ever-works/agent/entities', () => ({
    ActivityActionType: { RELAY_TOKEN_ISSUED: 'relay_token_issued' },
    ActivityStatus: { COMPLETED: 'completed' },
}));
jest.mock('@ever-works/agent/activity-log', () => ({
    ActivityLogService: class ActivityLogService {},
}));

import 'reflect-metadata';
import { ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { RelayTokenController } from './relay-token.controller';
import { CreateRelayTokenDto } from './relay-token.dto';
import { RelayTokenExchangeEnabledGuard } from './relay-token-enabled.guard';
import {
    AI_RELAY_TOKEN_EXCHANGE_ENABLED_ENV,
    AI_RELAY_TOKEN_SECRET_ENV,
    RELAY_TOKEN_DEFAULT_TTL_SECONDS,
    RelayTokenService,
} from './relay-token.service';
import { IntegrationHttpException } from '../integration/integration-http.exception';
import { IntegrationForbiddenGuard } from '../integration/integration-forbidden.guard';
import { isHumanSession } from '../machine-principal';

const SECRET = 'a-dedicated-relay-secret-of-at-least-32-chars';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const session = { userId: USER_ID, authMethod: 'session' };
const personalKey = { userId: USER_ID, authMethod: 'api-key' };
const integration = {
    userId: USER_ID,
    authMethod: 'integration',
    integration: { keyId: 'k1', keyName: 'Gauzy' },
};

function request(user: unknown, headers: Record<string, string> = {}, extra: object = {}) {
    return {
        user,
        headers: { 'user-agent': 'jest', ...headers },
        ip: '203.0.113.9',
        ...extra,
    } as never;
}

describe('RelayTokenController — POST /api/auth/relay-token', () => {
    const saved = { ...process.env };
    let relayTokens: RelayTokenService;
    let activityLog: { log: jest.Mock };
    let controller: RelayTokenController;

    beforeEach(() => {
        delete process.env[AI_RELAY_TOKEN_EXCHANGE_ENABLED_ENV];
        process.env[AI_RELAY_TOKEN_SECRET_ENV] = SECRET;
        relayTokens = new RelayTokenService();
        activityLog = { log: jest.fn().mockResolvedValue(undefined) };
        controller = new RelayTokenController(relayTokens, activityLog as never);
    });

    afterEach(() => {
        process.env = { ...saved };
    });

    const enable = () => {
        process.env[AI_RELAY_TOKEN_EXCHANGE_ENABLED_ENV] = 'true';
    };

    it('is mounted at api/auth/relay-token and answers POST', () => {
        expect(Reflect.getMetadata('path', RelayTokenController)).toBe('api/auth/relay-token');
        expect(Reflect.getMetadata('path', RelayTokenController.prototype.exchange)).toBe('/');
        expect(Reflect.getMetadata('method', RelayTokenController.prototype.exchange)).toBe(1); // POST
    });

    it('keeps integration keys off the route (defence in depth) and is not @Public', () => {
        const guards = Reflect.getMetadata('__guards__', RelayTokenController) as unknown[];
        expect(guards).toContain(IntegrationForbiddenGuard);
        expect(
            Reflect.getMetadata('isPublic', RelayTokenController.prototype.exchange),
        ).toBeUndefined();
    });

    describe('with the flag off (the default)', () => {
        it('answers 404 as if the route did not exist, even for a person’s session', async () => {
            await expect(
                controller.exchange(request(session), { relay: 'mcp' }),
            ).rejects.toBeInstanceOf(NotFoundException);
            expect(activityLog.log).not.toHaveBeenCalled();
        });

        it('answers 404 before judging who is asking, so nothing is revealed', async () => {
            for (const who of [personalKey, integration, undefined]) {
                await expect(
                    controller.exchange(request(who), { relay: 'assistant' }),
                ).rejects.toBeInstanceOf(NotFoundException);
            }
        });

        it('stays off for any value but "true"', async () => {
            process.env[AI_RELAY_TOKEN_EXCHANGE_ENABLED_ENV] = '1';
            await expect(
                controller.exchange(request(session), { relay: 'mcp' }),
            ).rejects.toBeInstanceOf(NotFoundException);
        });

        it('answers 404 from a guard, before the body is validated and before the other guards', () => {
            const guards = Reflect.getMetadata('__guards__', RelayTokenController) as unknown[];
            expect(guards[0]).toBe(RelayTokenExchangeEnabledGuard);
            const guard = new RelayTokenExchangeEnabledGuard(relayTokens);
            expect(() => guard.canActivate()).toThrow(NotFoundException);
            enable();
            expect(guard.canActivate()).toBe(true);
        });
    });

    describe('with the flag on', () => {
        beforeEach(enable);

        it.each(['mcp', 'assistant'] as const)(
            'gives a person’s own session a short-lived %s token',
            async (relay) => {
                const before = Date.now();
                const out = await controller.exchange(request(session), { relay });

                expect(out).toMatchObject({
                    tokenType: 'Bearer',
                    relay,
                    expiresIn: RELAY_TOKEN_DEFAULT_TTL_SECONDS,
                });
                expect(out.token.startsWith('ew_rly_')).toBe(true);
                const expiresAt = Date.parse(out.expiresAt);
                expect(expiresAt).toBeGreaterThan(before);
                // minutes, not hours: the default is 10 minutes.
                expect(expiresAt - before).toBeLessThanOrEqual(
                    RELAY_TOKEN_DEFAULT_TTL_SECONDS * 1000 + 5000,
                );

                // The token verifies, for this user and this relay only.
                expect(relayTokens.verify(out.token)).toMatchObject({ userId: USER_ID, relay });
            },
        );

        it('records the exchange in the activity log: user, relay, expiry, never the token', async () => {
            const out = await controller.exchange(request(session), { relay: 'mcp' });

            expect(activityLog.log).toHaveBeenCalledTimes(1);
            const entry = activityLog.log.mock.calls[0][0];
            expect(entry).toMatchObject({
                userId: USER_ID,
                actionType: 'relay_token_issued',
                action: 'auth.relay_token.issued',
                status: 'completed',
                ipAddress: '203.0.113.9',
                userAgent: 'jest',
                details: {
                    relay: 'mcp',
                    expiresAt: out.expiresAt,
                    ttlSeconds: RELAY_TOKEN_DEFAULT_TTL_SECONDS,
                },
            });
            expect(entry.details.tokenId).toEqual(expect.any(String));
            expect(JSON.stringify(entry)).not.toContain(out.token);
            expect(JSON.stringify(entry)).not.toContain(SECRET);
        });

        it('the token it returns is not a human session once the guard classifies it', async () => {
            // `AuthSessionGuard` stamps these methods (see auth-session.guard.relay.spec.ts).
            expect(isHumanSession({ userId: USER_ID, authMethod: 'mcp-relay' } as never)).toBe(
                false,
            );
            expect(
                isHumanSession({ userId: USER_ID, authMethod: 'assistant-relay' } as never),
            ).toBe(false);
        });

        describe('refuses every principal that is not a person’s own session', () => {
            const cases: Array<[string, unknown, Record<string, string>?, object?]> = [
                [
                    'a fleet-run token',
                    personalKey,
                    undefined,
                    { fleetRunCredential: { jobId: 'j1', nodeId: 'n1', runId: null } },
                ],
                ['a personal API key', personalKey],
                ['an unstamped credential', { userId: USER_ID }],
                ['an already-issued MCP relay token', { userId: USER_ID, authMethod: 'mcp-relay' }],
                [
                    'an already-issued assistant relay token',
                    { userId: USER_ID, authMethod: 'assistant-relay' },
                ],
                ['a delegated Ever ID token', { userId: USER_ID, authMethod: 'ever-id-delegated' }],
                ['no principal at all', undefined],
            ];

            // One object per row: a 4-argument test fn over rows of 2 makes jest-each pass a
            // `done` callback, and the case then times out instead of running.
            it.each(cases.map(([label, who, headers, extra]) => ({ label, who, headers, extra })))(
                '$label',
                async ({ who, headers, extra }) => {
                    await expect(
                        controller.exchange(request(who, headers, extra), { relay: 'mcp' }),
                    ).rejects.toBeInstanceOf(ForbiddenException);
                    expect(activityLog.log).not.toHaveBeenCalled();
                },
            );

            it('an integration key (in its own 422 envelope)', async () => {
                const error = await controller
                    .exchange(request(integration), { relay: 'mcp' })
                    .catch((e: unknown) => e);
                expect(error).toBeInstanceOf(IntegrationHttpException);
                expect((error as IntegrationHttpException).getStatus()).toBe(422);
                expect(activityLog.log).not.toHaveBeenCalled();
            });

            it.each([['mcp'], ['assistant'], ['web, mcp']])(
                'a session request an AI relay made (marker "%s")',
                async (marker) => {
                    await expect(
                        controller.exchange(request(session, { 'x-ever-works-relay': marker }), {
                            relay: 'assistant',
                        }),
                    ).rejects.toBeInstanceOf(ForbiddenException);
                    expect(activityLog.log).not.toHaveBeenCalled();
                },
            );

            it('but a session request with an unrelated relay header value still works', async () => {
                await expect(
                    controller.exchange(request(session, { 'x-ever-works-relay': 'web' }), {
                        relay: 'mcp',
                    }),
                ).resolves.toMatchObject({ relay: 'mcp' });
            });
        });

        it('answers 503 when no dedicated secret is configured, and records nothing', async () => {
            delete process.env[AI_RELAY_TOKEN_SECRET_ENV];
            process.env.BETTER_AUTH_SECRET = SECRET; // the session secret is never a fallback
            await expect(
                controller.exchange(request(session), { relay: 'mcp' }),
            ).rejects.toBeInstanceOf(ServiceUnavailableException);
            expect(activityLog.log).not.toHaveBeenCalled();
        });

        it('hands out no token when the audit row cannot be written (503)', async () => {
            activityLog.log.mockRejectedValue(new Error('database down'));
            const error = await controller
                .exchange(request(session), { relay: 'mcp' })
                .catch((e: unknown) => e);
            expect(error).toBeInstanceOf(ServiceUnavailableException);
            expect(JSON.stringify((error as Error).message)).not.toContain('ew_rly_');
        });
    });

    describe('the body', () => {
        const check = async (body: unknown) =>
            validate(plainToInstance(CreateRelayTokenDto, body as object));

        it.each(['mcp', 'assistant'])('accepts relay "%s"', async (relay) => {
            expect(await check({ relay })).toHaveLength(0);
        });

        it.each([
            ['an unknown relay', { relay: 'cli' }],
            ['a different case', { relay: 'MCP' }],
            ['no relay', {}],
            ['a non-string relay', { relay: 1 }],
            ['an array', { relay: ['mcp'] }],
        ])('rejects %s', async (_label, body) => {
            expect((await check(body)).length).toBeGreaterThan(0);
        });
    });
});
