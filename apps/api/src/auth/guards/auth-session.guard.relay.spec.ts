jest.mock('@ever-works/agent/database', () => ({
    UserRepository: class UserRepository {},
}));
jest.mock('@ever-works/agent/fleet', () => ({
    FleetRunCredentialService: class FleetRunCredentialService {},
}));

import { createHmac } from 'node:crypto';
import { ExecutionContext, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { AuthSessionGuard } from './auth-session.guard';
import { SessionOnlyGuard } from './session-only.guard';
import { IntegrationForbiddenGuard } from '../integration/integration-forbidden.guard';
import { SESSION_CREDENTIAL_ONLY_KEY } from '../integration/integration.decorators';
import { ApiKeyService } from '../services/api-key.service';
import {
    AI_RELAY_TOKEN_EXCHANGE_ENABLED_ENV,
    AI_RELAY_TOKEN_SECRET_ENV,
    RELAY_TOKEN_AUDIENCE,
    RELAY_TOKEN_PREFIX,
    RelayTokenService,
} from '../relay-token/relay-token.service';
import { isHumanSession, machinePrincipalKind, requireHumanSession } from '../machine-principal';
import { UserRepository } from '@ever-works/agent/database';

/**
 * AI-relay credential, slice (a): `AuthSessionGuard` recognises an `ew_rly_…` bearer and stamps
 * `authMethod: 'mcp-relay' | 'assistant-relay'`. The relay service is the REAL one here (signing,
 * expiry, audience); only the user lookup and the auth provider are doubles.
 */
const SECRET = 'a-dedicated-relay-secret-of-at-least-32-chars';
const USER = {
    id: 'user-1',
    email: 'person@example.com',
    username: 'person',
    registrationProvider: 'email',
    emailVerified: true,
    isActive: true,
    avatar: null,
};

function context(request: unknown): ExecutionContext {
    return {
        getType: () => 'http',
        switchToHttp: () => ({ getRequest: () => request }),
        getHandler: () => () => undefined,
        getClass: () => class {},
    } as unknown as ExecutionContext;
}

function build(opts: { user?: unknown; noRelayService?: boolean; isPublic?: boolean } = {}) {
    const relayTokens = new RelayTokenService();
    const found = 'user' in opts ? opts.user : USER;
    const userRepository = { findById: jest.fn().mockResolvedValue(found) };
    const apiKeyService = { validateKey: jest.fn() };
    const moduleRef = {
        get: jest.fn((token: unknown) => {
            if (token === RelayTokenService) {
                if (opts.noRelayService) throw new Error('RelayTokenService is not bound');
                return relayTokens;
            }
            if (token === UserRepository) return userRepository;
            if (token === ApiKeyService) return apiKeyService;
            throw new Error(`Unexpected token: ${String(token)}`);
        }),
    };
    const reflector = {
        getAllAndOverride: jest.fn().mockReturnValue(opts.isPublic ? true : undefined),
    };
    const authProvider = { authenticate: jest.fn().mockResolvedValue(null) };
    const guard = new AuthSessionGuard(
        reflector as never,
        moduleRef as never,
        authProvider as never,
    );
    return { guard, relayTokens, userRepository, apiKeyService, authProvider };
}

function bearer(token: string) {
    return { headers: { authorization: `Bearer ${token}` } } as Record<string, any>;
}

describe('AuthSessionGuard — relay tokens (AI-relay credential, slice a)', () => {
    const saved = { ...process.env };

    beforeEach(() => {
        process.env[AI_RELAY_TOKEN_EXCHANGE_ENABLED_ENV] = 'true';
        process.env[AI_RELAY_TOKEN_SECRET_ENV] = SECRET;
    });

    afterEach(() => {
        process.env = { ...saved };
    });

    function mint(relay: 'mcp' | 'assistant', nowMs = Date.now()) {
        return new RelayTokenService().issue('user-1', relay, nowMs).token;
    }

    describe('a valid token', () => {
        it.each([
            ['mcp', 'mcp-relay'],
            ['assistant', 'assistant-relay'],
        ] as const)(
            'stamps the %s relay as %s, with the token’s user id',
            async (relay, method) => {
                const { guard, authProvider, apiKeyService } = build();
                const request = bearer(mint(relay));

                await expect(guard.canActivate(context(request))).resolves.toBe(true);

                expect(request.user).toMatchObject({
                    userId: 'user-1',
                    email: 'person@example.com',
                    authMethod: method,
                });
                expect(authProvider.authenticate).not.toHaveBeenCalled();
                expect(apiKeyService.validateKey).not.toHaveBeenCalled();
            },
        );

        it('is NOT a human session, and not a machine principal either (no new kind)', async () => {
            const { guard } = build();
            const request = bearer(mint('mcp'));
            await guard.canActivate(context(request));

            expect(isHumanSession(request.user)).toBe(false);
            expect(() => requireHumanSession(request.user, 'approve something')).toThrow(
                ForbiddenException,
            );
            expect(machinePrincipalKind(request.user, request)).toBeNull();
            expect(request.fleetRunCredential).toBeUndefined();
        });

        it('is refused by SessionOnlyGuard and by a @SessionCredentialOnly route', async () => {
            const { guard } = build();
            const request = bearer(mint('assistant'));
            await guard.canActivate(context(request));

            expect(() => new SessionOnlyGuard().canActivate(context(request))).toThrow();

            const reflector = {
                getAllAndOverride: jest.fn((key: string) => key === SESSION_CREDENTIAL_ONLY_KEY),
            };
            const forbidden = new IntegrationForbiddenGuard(reflector as never);
            expect(() => forbidden.canActivate(context(request))).toThrow(ForbiddenException);
        });

        it('passes IntegrationForbiddenGuard on a route that is not session-only', async () => {
            const { guard } = build();
            const request = bearer(mint('mcp'));
            await guard.canActivate(context(request));
            const reflector = { getAllAndOverride: jest.fn().mockReturnValue(undefined) };
            const forbidden = new IntegrationForbiddenGuard(reflector as never);
            expect(forbidden.canActivate(context(request))).toBe(true);
        });

        it('is re-verified when a controller applies the guard a second time', async () => {
            const { guard } = build();
            const request = bearer(mint('mcp'));
            await guard.canActivate(context(request));
            await expect(guard.canActivate(context(request))).resolves.toBe(true);
            expect(request.user.authMethod).toBe('mcp-relay');
        });
    });

    describe('refused with the same 401', () => {
        it('while the exchange is switched off, even for a token signed under the secret', async () => {
            const token = mint('mcp');
            process.env[AI_RELAY_TOKEN_EXCHANGE_ENABLED_ENV] = 'false';
            const { guard, authProvider } = build();
            await expect(guard.canActivate(context(bearer(token)))).rejects.toThrow(
                UnauthorizedException,
            );
            expect(authProvider.authenticate).not.toHaveBeenCalled();
        });

        it('once expired', async () => {
            const { guard } = build();
            const old = mint('mcp', Date.now() - 3600_000);
            await expect(guard.canActivate(context(bearer(old)))).rejects.toThrow(
                UnauthorizedException,
            );
        });

        it('when tampered with (user swapped, signature kept)', async () => {
            const { guard } = build();
            const [payloadPart, signature] = mint('mcp')
                .slice(RELAY_TOKEN_PREFIX.length)
                .split('.');
            const payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
            const edited = Buffer.from(JSON.stringify({ ...payload, sub: 'victim' })).toString(
                'base64url',
            );
            await expect(
                guard.canActivate(context(bearer(`${RELAY_TOKEN_PREFIX}${edited}.${signature}`))),
            ).rejects.toThrow(UnauthorizedException);
        });

        it('for the wrong audience, even correctly signed', async () => {
            const { guard } = build();
            const iat = Math.floor(Date.now() / 1000);
            const payloadPart = Buffer.from(
                JSON.stringify({
                    v: 1,
                    aud: 'ever-works-users',
                    sub: 'user-1',
                    rel: 'mcp',
                    iat,
                    exp: iat + 600,
                    jti: 't',
                }),
            ).toString('base64url');
            const signature = createHmac('sha256', SECRET)
                .update(`ew-relay-token:v1:${payloadPart}`)
                .digest('base64url');
            expect(RELAY_TOKEN_AUDIENCE).toBe('ever-works-relay');
            await expect(
                guard.canActivate(
                    context(bearer(`${RELAY_TOKEN_PREFIX}${payloadPart}.${signature}`)),
                ),
            ).rejects.toThrow(UnauthorizedException);
        });

        it('when signed under a different secret', async () => {
            const forged = mint('mcp');
            process.env[AI_RELAY_TOKEN_SECRET_ENV] =
                'rotated-relay-secret-of-at-least-32-characters';
            const { guard } = build();
            await expect(guard.canActivate(context(bearer(forged)))).rejects.toThrow(
                UnauthorizedException,
            );
        });

        it('when the account is gone or inactive', async () => {
            const missing = build({ user: null });
            await expect(missing.guard.canActivate(context(bearer(mint('mcp'))))).rejects.toThrow(
                UnauthorizedException,
            );
            const inactive = build({ user: { ...USER, isActive: false } });
            await expect(inactive.guard.canActivate(context(bearer(mint('mcp'))))).rejects.toThrow(
                UnauthorizedException,
            );
        });

        it('when the relay service is not bound at all', async () => {
            const { guard } = build({ noRelayService: true });
            await expect(guard.canActivate(context(bearer(mint('mcp'))))).rejects.toThrow(
                UnauthorizedException,
            );
        });

        it('never falls through to the session provider', async () => {
            const { guard, authProvider } = build();
            await expect(
                guard.canActivate(context(bearer(`${RELAY_TOKEN_PREFIX}garbage`))),
            ).rejects.toThrow(UnauthorizedException);
            expect(authProvider.authenticate).not.toHaveBeenCalled();
        });
    });

    describe('everything else keeps its old result', () => {
        it('a session bearer still goes to the provider and is stamped session', async () => {
            const { guard, authProvider } = build();
            authProvider.authenticate.mockResolvedValue({ userId: 'user-1' });
            const request = bearer('an-opaque-session-token');
            await expect(guard.canActivate(context(request))).resolves.toBe(true);
            expect(request.user).toMatchObject({ userId: 'user-1', authMethod: 'session' });
            expect(isHumanSession(request.user)).toBe(true);
        });

        it('a request with no bearer (a cookie session) is untouched by the relay branch', async () => {
            const { guard, authProvider } = build();
            authProvider.authenticate.mockResolvedValue({ userId: 'user-1' });
            const request = { headers: { cookie: 'session=abc' } } as Record<string, any>;
            await guard.canActivate(context(request));
            expect(request.user.authMethod).toBe('session');
        });

        it('a @Public() route ignores the header entirely', async () => {
            const { guard, authProvider } = build({ isPublic: true });
            const request = bearer(`${RELAY_TOKEN_PREFIX}garbage`);
            await expect(guard.canActivate(context(request))).resolves.toBe(true);
            expect(request.user).toBeUndefined();
            expect(authProvider.authenticate).not.toHaveBeenCalled();
        });

        it('a personal API key is still stamped api-key, not a relay', async () => {
            const { guard, apiKeyService, userRepository } = build();
            apiKeyService.validateKey.mockResolvedValue({ userId: 'user-1', id: 'k1' });
            const request = { headers: { 'x-api-key': 'ew_live_abc' } } as Record<string, any>;
            await guard.canActivate(context(request));
            expect(request.user.authMethod).toBe('api-key');
            expect(userRepository.findById).toHaveBeenCalledWith('user-1');
        });
    });
});
