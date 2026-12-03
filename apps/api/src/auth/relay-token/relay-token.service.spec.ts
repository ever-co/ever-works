import { ServiceUnavailableException } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import {
    AI_RELAY_TOKEN_EXCHANGE_ENABLED_ENV,
    AI_RELAY_TOKEN_SECRET_ENV,
    AI_RELAY_TOKEN_TTL_SECONDS_ENV,
    RELAY_AUTH_METHODS,
    RELAY_NAMES,
    RELAY_TOKEN_AUDIENCE,
    RELAY_TOKEN_DEFAULT_TTL_SECONDS,
    RELAY_TOKEN_MAX_TTL_SECONDS,
    RELAY_TOKEN_MIN_TTL_SECONDS,
    RELAY_TOKEN_PREFIX,
    RelayTokenService,
    isRelayName,
    isRelayTokenShaped,
} from './relay-token.service';
import { isHumanSession } from '../machine-principal';
import type { AuthenticatedUser } from '../types/auth.types';

const SECRET = 'a-dedicated-relay-secret-of-at-least-32-chars';
const OTHER_SECRET = 'another-dedicated-relay-secret-of-32+chars!';
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);

/** Sign a payload the way the service does, so a test can forge a well-signed but wrong token. */
function forge(payload: Record<string, unknown>, secret = SECRET): string {
    const payloadPart = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const signature = createHmac('sha256', secret)
        .update(`ew-relay-token:v1:${payloadPart}`, 'utf8')
        .digest('base64url');
    return `${RELAY_TOKEN_PREFIX}${payloadPart}.${signature}`;
}

function goodPayload(overrides: Record<string, unknown> = {}) {
    const iat = Math.floor(NOW / 1000);
    return {
        v: 1,
        aud: RELAY_TOKEN_AUDIENCE,
        sub: 'user-1',
        rel: 'mcp',
        iat,
        exp: iat + 600,
        jti: 'tok-1',
        ...overrides,
    };
}

describe('RelayTokenService', () => {
    const saved = { ...process.env };
    let service: RelayTokenService;

    beforeEach(() => {
        delete process.env[AI_RELAY_TOKEN_EXCHANGE_ENABLED_ENV];
        delete process.env[AI_RELAY_TOKEN_SECRET_ENV];
        delete process.env[AI_RELAY_TOKEN_TTL_SECONDS_ENV];
        service = new RelayTokenService();
    });

    afterEach(() => {
        process.env = { ...saved };
    });

    // `null` = switch on with NO relay secret (an explicit `undefined` would take the default).
    function enable(secret: string | null = SECRET) {
        process.env[AI_RELAY_TOKEN_EXCHANGE_ENABLED_ENV] = 'true';
        if (secret !== null) process.env[AI_RELAY_TOKEN_SECRET_ENV] = secret;
    }

    describe('the switch', () => {
        it('is off by default and for anything but "true"', () => {
            expect(service.isEnabled()).toBe(false);
            for (const value of ['', 'false', '0', '1', 'yes', 'on']) {
                process.env[AI_RELAY_TOKEN_EXCHANGE_ENABLED_ENV] = value;
                expect(service.isEnabled()).toBe(false);
            }
        });

        it('is on for "true", whatever the case or padding', () => {
            for (const value of ['true', 'TRUE', ' True ']) {
                process.env[AI_RELAY_TOKEN_EXCHANGE_ENABLED_ENV] = value;
                expect(service.isEnabled()).toBe(true);
            }
        });

        it('verifies nothing while off, even a token that was validly signed', () => {
            enable();
            const { token } = service.issue('user-1', 'mcp', NOW);
            process.env[AI_RELAY_TOKEN_EXCHANGE_ENABLED_ENV] = 'false';
            expect(service.verify(token, NOW)).toBeNull();
        });
    });

    describe('issue + verify', () => {
        it('round-trips the user, the relay and the expiry', () => {
            enable();
            const issued = service.issue('user-1', 'assistant', NOW);
            expect(issued.token.startsWith(RELAY_TOKEN_PREFIX)).toBe(true);
            expect(issued.relay).toBe('assistant');
            expect(issued.expiresInSeconds).toBe(RELAY_TOKEN_DEFAULT_TTL_SECONDS);
            expect(issued.expiresAt).toBe(NOW + RELAY_TOKEN_DEFAULT_TTL_SECONDS * 1000);

            expect(service.verify(issued.token, NOW + 1000)).toEqual({
                userId: 'user-1',
                relay: 'assistant',
                expiresAt: issued.expiresAt,
                tokenId: issued.tokenId,
            });
        });

        it('binds each token to its own relay name', () => {
            enable();
            for (const relay of RELAY_NAMES) {
                const { token } = service.issue('user-1', relay, NOW);
                expect(service.verify(token, NOW)?.relay).toBe(relay);
            }
        });

        it('gives every token its own id', () => {
            enable();
            const a = service.issue('user-1', 'mcp', NOW);
            const b = service.issue('user-1', 'mcp', NOW);
            expect(a.tokenId).not.toBe(b.tokenId);
            expect(a.token).not.toBe(b.token);
        });

        it('expires: valid until exp, refused at and after it', () => {
            enable();
            const { token, expiresAt } = service.issue('user-1', 'mcp', NOW);
            expect(service.verify(token, expiresAt - 1000)).not.toBeNull();
            expect(service.verify(token, expiresAt)).toBeNull();
            expect(service.verify(token, expiresAt + 60_000)).toBeNull();
        });

        it('never puts the user’s email or any secret in the token body', () => {
            enable();
            const { token } = service.issue('user-1', 'mcp', NOW);
            const body = Buffer.from(
                token.slice(RELAY_TOKEN_PREFIX.length).split('.')[0],
                'base64url',
            ).toString('utf8');
            expect(body).not.toContain(SECRET);
            expect(Object.keys(JSON.parse(body)).sort()).toEqual(
                ['aud', 'exp', 'iat', 'jti', 'rel', 'sub', 'v'].sort(),
            );
        });
    });

    describe('lifetime bounds', () => {
        it.each([
            ['unset', undefined, RELAY_TOKEN_DEFAULT_TTL_SECONDS],
            ['not a number', 'soon', RELAY_TOKEN_DEFAULT_TTL_SECONDS],
            ['zero', '0', RELAY_TOKEN_DEFAULT_TTL_SECONDS],
            ['negative', '-30', RELAY_TOKEN_DEFAULT_TTL_SECONDS],
            ['below the minimum', '5', RELAY_TOKEN_MIN_TTL_SECONDS],
            ['inside the bounds', '300', 300],
            ['above the maximum', '86400', RELAY_TOKEN_MAX_TTL_SECONDS],
            ['fractional', '120.9', 120],
        ])('a %s TTL setting becomes %d seconds', (_label, raw, expected) => {
            if (raw === undefined) delete process.env[AI_RELAY_TOKEN_TTL_SECONDS_ENV];
            else process.env[AI_RELAY_TOKEN_TTL_SECONDS_ENV] = raw;
            expect(service.ttlSeconds()).toBe(expected);
        });

        it('refuses a correctly signed token whose own lifetime exceeds the maximum', () => {
            enable();
            const iat = Math.floor(NOW / 1000);
            const longLived = forge(goodPayload({ exp: iat + RELAY_TOKEN_MAX_TTL_SECONDS + 1 }));
            expect(service.verify(longLived, NOW)).toBeNull();
            const atMax = forge(goodPayload({ exp: iat + RELAY_TOKEN_MAX_TTL_SECONDS }));
            expect(service.verify(atMax, NOW)).not.toBeNull();
        });

        it('refuses a token minted in the future beyond the skew allowance', () => {
            enable();
            const iat = Math.floor(NOW / 1000) + 3600;
            expect(service.verify(forge(goodPayload({ iat, exp: iat + 600 })), NOW)).toBeNull();
        });
    });

    describe('the dedicated secret', () => {
        it('refuses to issue without one (503), and never falls back to another secret', () => {
            enable(null);
            process.env.BETTER_AUTH_SECRET = SECRET;
            process.env.JWT_SECRET = SECRET;
            process.env.AUTH_SECRET = SECRET;
            expect(() => service.issue('user-1', 'mcp', NOW)).toThrow(ServiceUnavailableException);
        });

        it('refuses a secret shorter than the minimum', () => {
            enable('too-short');
            expect(() => service.issue('user-1', 'mcp', NOW)).toThrow(ServiceUnavailableException);
            expect(service.verify(forge(goodPayload(), 'too-short'), NOW)).toBeNull();
        });

        it('refuses a token signed under a different secret', () => {
            enable();
            expect(service.verify(forge(goodPayload(), OTHER_SECRET), NOW)).toBeNull();
            expect(service.verify(forge(goodPayload(), SECRET), NOW)).not.toBeNull();
        });

        it('stops verifying once the secret is rotated', () => {
            enable();
            const { token } = service.issue('user-1', 'mcp', NOW);
            process.env[AI_RELAY_TOKEN_SECRET_ENV] = OTHER_SECRET;
            expect(service.verify(token, NOW)).toBeNull();
        });
    });

    describe('tampered and malformed tokens', () => {
        beforeEach(() => enable());

        it('refuses a payload edited after signing (user swapped)', () => {
            const { token } = service.issue('user-1', 'mcp', NOW);
            const [payloadPart, signature] = token.slice(RELAY_TOKEN_PREFIX.length).split('.');
            const edited = Buffer.from(
                JSON.stringify({
                    ...JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')),
                    sub: 'victim',
                }),
                'utf8',
            ).toString('base64url');
            expect(service.verify(`${RELAY_TOKEN_PREFIX}${edited}.${signature}`, NOW)).toBeNull();
        });

        it('refuses a relay name edited after signing (mcp → assistant)', () => {
            const { token } = service.issue('user-1', 'mcp', NOW);
            const [payloadPart, signature] = token.slice(RELAY_TOKEN_PREFIX.length).split('.');
            const edited = Buffer.from(
                JSON.stringify({
                    ...JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')),
                    rel: 'assistant',
                }),
                'utf8',
            ).toString('base64url');
            expect(service.verify(`${RELAY_TOKEN_PREFIX}${edited}.${signature}`, NOW)).toBeNull();
        });

        it('refuses a flipped signature character and a truncated signature', () => {
            const { token } = service.issue('user-1', 'mcp', NOW);
            const last = token.slice(-1);
            const flipped = token.slice(0, -1) + (last === 'A' ? 'B' : 'A');
            expect(service.verify(flipped, NOW)).toBeNull();
            expect(service.verify(token.slice(0, -4), NOW)).toBeNull();
        });

        it('refuses a correctly signed token for the wrong audience', () => {
            expect(service.verify(forge(goodPayload({ aud: 'ever-works-users' })), NOW)).toBeNull();
            expect(service.verify(forge(goodPayload({ aud: undefined })), NOW)).toBeNull();
            expect(service.verify(forge(goodPayload()), NOW)).not.toBeNull();
        });

        it.each([
            ['an unknown relay', { rel: 'cli' }],
            ['no relay', { rel: undefined }],
            ['a different version', { v: 2 }],
            ['no subject', { sub: undefined }],
            ['an empty subject', { sub: '' }],
            ['a non-string subject', { sub: 42 }],
            ['an oversized subject', { sub: 'x'.repeat(129) }],
            ['no token id', { jti: undefined }],
            ['a fractional expiry', { exp: Math.floor(NOW / 1000) + 600.5 }],
            ['a string expiry', { exp: String(Math.floor(NOW / 1000) + 600) }],
            ['an expiry before issue', { exp: Math.floor(NOW / 1000) - 5 }],
        ])('refuses a correctly signed token with %s', (_label, overrides) => {
            expect(service.verify(forge(goodPayload(overrides)), NOW)).toBeNull();
        });

        it.each([
            ['empty', ''],
            ['a session-like opaque bearer', 'abcdef0123456789abcdef0123456789'],
            ['a personal API key', 'ew_live_abcdef'],
            ['the prefix alone', RELAY_TOKEN_PREFIX],
            ['no signature', `${RELAY_TOKEN_PREFIX}abc`],
            ['an empty signature', `${RELAY_TOKEN_PREFIX}abc.`],
            ['an empty payload', `${RELAY_TOKEN_PREFIX}.abc`],
            ['three parts', `${RELAY_TOKEN_PREFIX}a.b.c`],
            ['an oversized token', `${RELAY_TOKEN_PREFIX}${'a'.repeat(2000)}.${'b'.repeat(43)}`],
        ])('refuses %s', (_label, token) => {
            expect(service.verify(token, NOW)).toBeNull();
        });

        it('refuses a correctly signed payload that is not JSON or not an object', () => {
            const notJson = `${RELAY_TOKEN_PREFIX}${Buffer.from('not json').toString('base64url')}`;
            const sign = (part: string) =>
                createHmac('sha256', SECRET)
                    .update(`ew-relay-token:v1:${part}`, 'utf8')
                    .digest('base64url');
            const part = notJson.slice(RELAY_TOKEN_PREFIX.length);
            expect(service.verify(`${notJson}.${sign(part)}`, NOW)).toBeNull();
            const nullPart = Buffer.from('null').toString('base64url');
            const nullToken = `${RELAY_TOKEN_PREFIX}${nullPart}.${sign(nullPart)}`;
            expect(service.verify(nullToken, NOW)).toBeNull();
        });

        it('refuses a signature made without the relay label (a payload signed for another purpose)', () => {
            const payloadPart = Buffer.from(JSON.stringify(goodPayload()), 'utf8').toString(
                'base64url',
            );
            const bare = createHmac('sha256', SECRET)
                .update(payloadPart, 'utf8')
                .digest('base64url');
            expect(service.verify(`${RELAY_TOKEN_PREFIX}${payloadPart}.${bare}`, NOW)).toBeNull();
        });
    });

    describe('helpers', () => {
        it('isRelayName admits exactly the two relays', () => {
            expect(isRelayName('mcp')).toBe(true);
            expect(isRelayName('assistant')).toBe(true);
            expect(isRelayName('MCP')).toBe(false);
            expect(isRelayName('web')).toBe(false);
            expect(isRelayName(undefined)).toBe(false);
        });

        it('isRelayTokenShaped reads the prefix only', () => {
            expect(isRelayTokenShaped(`${RELAY_TOKEN_PREFIX}x`)).toBe(true);
            expect(isRelayTokenShaped('ew_live_x')).toBe(false);
            expect(isRelayTokenShaped(null)).toBe(false);
        });

        it('every relay stamps an authMethod that is not a human session', () => {
            for (const relay of RELAY_NAMES) {
                const authMethod = RELAY_AUTH_METHODS[relay];
                expect(isHumanSession({ userId: 'u1', authMethod } as AuthenticatedUser)).toBe(
                    false,
                );
            }
            expect(RELAY_AUTH_METHODS).toEqual({ mcp: 'mcp-relay', assistant: 'assistant-relay' });
        });
    });
});
