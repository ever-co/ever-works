import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { ASSISTANT_RELAY_HEADER_VALUE, MCP_RELAY_HEADER_VALUE } from '../machine-principal';

/**
 * AI-relay credential, slice (a) — see `docs/specs/security/ai-relay-credential-design.md`.
 *
 * The hosted MCP server and the in-app assistant act with a person's own session while an AI
 * drives them. A relay token is the credential the API classifies as NON-human by itself: a
 * person's interactive session is exchanged (`POST /api/auth/relay-token`) for a short-lived
 * token bound to that user and to one relay name, and `AuthSessionGuard` stamps requests that
 * carry it `authMethod: 'mcp-relay' | 'assistant-relay'`, which `isHumanSession` refuses.
 *
 * ## Why the API signs it
 *
 * Session tokens are opaque rows the auth provider looks up (`AuthProviderService.authenticate`);
 * the provider has no way to mint a second audience from one. So the API signs the relay token
 * itself, with HMAC-SHA256 under a DEDICATED secret (`AI_RELAY_TOKEN_SECRET`). The session
 * secret is never reused, not even as a fallback: with no relay secret configured the exchange
 * answers 503 and every relay token verifies as invalid.
 *
 * ## Format
 *
 *     ew_rly_<base64url(payload JSON)>.<base64url(HMAC-SHA256)>
 *
 * Payload: `{ v: 1, aud: 'ever-works-relay', sub: <userId>, rel: 'mcp' | 'assistant', iat, exp,
 * jti }` (seconds). The signature covers a fixed label plus the payload part, so the same secret
 * can never validate a payload signed for some other purpose. Lifetime is bounded on both sides:
 * minted tokens last `AI_RELAY_TOKEN_TTL_SECONDS` (default 600, clamped to 60..3600) and a
 * verified token whose own `exp - iat` exceeds the maximum is refused whatever its signature.
 *
 * Everything is OFF unless `AI_RELAY_TOKEN_EXCHANGE_ENABLED=true`: the endpoint answers 404 and
 * a bearer in this format is refused like any unknown credential.
 */

/** Operator switch. Default off: anything but the literal `true` (any case) is off. */
export const AI_RELAY_TOKEN_EXCHANGE_ENABLED_ENV = 'AI_RELAY_TOKEN_EXCHANGE_ENABLED';
/** The dedicated signing secret (at least {@link RELAY_TOKEN_MIN_SECRET_LENGTH} characters). */
export const AI_RELAY_TOKEN_SECRET_ENV = 'AI_RELAY_TOKEN_SECRET';
/** Lifetime of a minted token in seconds. Optional; clamped to the bounds below. */
export const AI_RELAY_TOKEN_TTL_SECONDS_ENV = 'AI_RELAY_TOKEN_TTL_SECONDS';

export const RELAY_TOKEN_PREFIX = 'ew_rly_';
export const RELAY_TOKEN_AUDIENCE = 'ever-works-relay';
export const RELAY_TOKEN_DEFAULT_TTL_SECONDS = 600;
export const RELAY_TOKEN_MIN_TTL_SECONDS = 60;
export const RELAY_TOKEN_MAX_TTL_SECONDS = 3600;
export const RELAY_TOKEN_MIN_SECRET_LENGTH = 32;
/** Clock skew tolerated on `iat` (a token minted "in the future" beyond this is refused). */
const CLOCK_SKEW_SECONDS = 60;
/** A real token is ~250 characters; refuse anything absurd before parsing it. */
const MAX_TOKEN_LENGTH = 1024;
const SIGNING_LABEL = 'ew-relay-token:v1:';

/** The two AI relays that exist today; the value is the same word the header marker carries. */
export const RELAY_NAMES = [MCP_RELAY_HEADER_VALUE, ASSISTANT_RELAY_HEADER_VALUE] as const;
export type RelayName = (typeof RELAY_NAMES)[number];

/** The `authMethod` stamped for each relay's token. */
export const RELAY_AUTH_METHODS: Readonly<Record<RelayName, 'mcp-relay' | 'assistant-relay'>> =
    Object.freeze({
        mcp: 'mcp-relay',
        assistant: 'assistant-relay',
    });

export function isRelayName(value: unknown): value is RelayName {
    return typeof value === 'string' && (RELAY_NAMES as readonly string[]).includes(value);
}

/** True when `bearer` is in the relay-token format (it is then handled as one, valid or not). */
export function isRelayTokenShaped(bearer: string | null | undefined): boolean {
    return typeof bearer === 'string' && bearer.startsWith(RELAY_TOKEN_PREFIX);
}

function isBoundedString(value: unknown, max: number): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= max;
}

export interface IssuedRelayToken {
    token: string;
    relay: RelayName;
    /** Epoch milliseconds. */
    expiresAt: number;
    expiresInSeconds: number;
    /** Identifier of this one token, for the activity log. Never the token itself. */
    tokenId: string;
}

export interface VerifiedRelayToken {
    userId: string;
    relay: RelayName;
    /** Epoch milliseconds. */
    expiresAt: number;
    tokenId: string;
}

interface RelayTokenPayload {
    v: 1;
    aud: typeof RELAY_TOKEN_AUDIENCE;
    sub: string;
    rel: RelayName;
    iat: number;
    exp: number;
    jti: string;
}

@Injectable()
export class RelayTokenService {
    /** True only when the operator set `AI_RELAY_TOKEN_EXCHANGE_ENABLED=true`. */
    isEnabled(): boolean {
        const raw = process.env[AI_RELAY_TOKEN_EXCHANGE_ENABLED_ENV] ?? '';
        return raw.trim().toLowerCase() === 'true';
    }

    /** Lifetime of a minted token, clamped so a bad value can neither disable nor stretch it. */
    ttlSeconds(): number {
        const raw = Number((process.env[AI_RELAY_TOKEN_TTL_SECONDS_ENV] ?? '').trim());
        const wanted =
            Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : RELAY_TOKEN_DEFAULT_TTL_SECONDS;
        return Math.min(RELAY_TOKEN_MAX_TTL_SECONDS, Math.max(RELAY_TOKEN_MIN_TTL_SECONDS, wanted));
    }

    /** Mint a token for `userId` and `relay`. Throws 503 when no dedicated secret is configured. */
    issue(userId: string, relay: RelayName, nowMs: number = Date.now()): IssuedRelayToken {
        const secret = this.secret();
        if (!secret) {
            throw new ServiceUnavailableException(
                'Relay tokens are not available: no signing secret is configured on this server.',
            );
        }
        if (!userId || !isRelayName(relay)) {
            throw new TypeError('A relay token needs a user and a known relay name.');
        }
        const iat = Math.floor(nowMs / 1000);
        const ttl = this.ttlSeconds();
        const payload: RelayTokenPayload = {
            v: 1,
            aud: RELAY_TOKEN_AUDIENCE,
            sub: userId,
            rel: relay,
            iat,
            exp: iat + ttl,
            jti: randomUUID(),
        };
        const payloadPart = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
        return {
            token: `${RELAY_TOKEN_PREFIX}${payloadPart}.${this.sign(secret, payloadPart)}`,
            relay,
            expiresAt: payload.exp * 1000,
            expiresInSeconds: ttl,
            tokenId: payload.jti,
        };
    }

    /**
     * The facts of a valid, unexpired token, or `null` for everything else: the exchange is off,
     * no secret is configured, a wrong shape, a bad or foreign signature, a wrong audience, an
     * unknown relay, an expired or over-long lifetime. The caller cannot tell which, by design.
     */
    verify(token: string, nowMs: number = Date.now()): VerifiedRelayToken | null {
        if (!this.isEnabled()) return null;
        const secret = this.secret();
        if (!secret) return null;
        if (!isRelayTokenShaped(token) || token.length > MAX_TOKEN_LENGTH) return null;

        const body = token.slice(RELAY_TOKEN_PREFIX.length);
        const parts = body.split('.');
        if (parts.length !== 2) return null;
        const [payloadPart, signaturePart] = parts;
        if (!payloadPart || !signaturePart) return null;

        const expected = Buffer.from(this.sign(secret, payloadPart), 'utf8');
        const given = Buffer.from(signaturePart, 'utf8');
        if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;

        let payload: Partial<RelayTokenPayload>;
        try {
            payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
        } catch {
            return null;
        }
        if (!payload || typeof payload !== 'object') return null;
        if (payload.v !== 1 || payload.aud !== RELAY_TOKEN_AUDIENCE) return null;
        if (!isRelayName(payload.rel)) return null;
        if (!isBoundedString(payload.sub, 128) || !isBoundedString(payload.jti, 64)) return null;
        const { iat, exp } = payload;
        if (typeof iat !== 'number' || typeof exp !== 'number') return null;
        if (!Number.isInteger(iat) || !Number.isInteger(exp)) return null;
        const nowSeconds = Math.floor(nowMs / 1000);
        if (exp <= nowSeconds) return null;
        if (iat > nowSeconds + CLOCK_SKEW_SECONDS) return null;
        if (exp - iat <= 0 || exp - iat > RELAY_TOKEN_MAX_TTL_SECONDS) return null;

        return {
            userId: payload.sub,
            relay: payload.rel,
            expiresAt: exp * 1000,
            tokenId: payload.jti,
        };
    }

    /** The dedicated secret, or `null` when it is missing or too short to be one. */
    private secret(): string | null {
        const value = process.env[AI_RELAY_TOKEN_SECRET_ENV] ?? '';
        return value.length >= RELAY_TOKEN_MIN_SECRET_LENGTH ? value : null;
    }

    private sign(secret: string, payloadPart: string): string {
        return createHmac('sha256', secret)
            .update(`${SIGNING_LABEL}${payloadPart}`, 'utf8')
            .digest('base64url');
    }
}
