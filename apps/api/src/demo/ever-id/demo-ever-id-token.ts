import {
    createHash,
    createPublicKey,
    randomBytes,
    timingSafeEqual,
    verify as verifySignature,
    type KeyObject,
} from 'node:crypto';
import {
    DEMO_EVER_ID_ORG_CLAIM,
    DEMO_EVER_ID_SCOPE,
    type DemoEverIdSettings,
} from './demo-ever-id.config';

/**
 * The demo Ever ID sign-in's OpenID Connect pieces that need no network: the authorization
 * request to the door, and the ID token checks (OpenID Connect Core 1.0 §3.1.3.7).
 *
 * The ID token arrives straight from Ever ID's token endpoint over TLS, in exchange for the
 * code, this client's secret and the PKCE verifier; its signature is checked all the same,
 * against Ever ID's published keys (RS256 only).
 */

/** Why an ID token was refused. Logged as the code only, never with the token or a claim. */
export type DemoEverIdTokenErrorCode =
    | 'codeRefused'
    | 'malformed'
    | 'badAlg'
    | 'unknownKey'
    | 'badSignature'
    | 'badIssuer'
    | 'badAudience'
    | 'badAuthorizedParty'
    | 'expired'
    | 'notYetValid'
    | 'badNonce'
    | 'badSubject'
    | 'notDemoPerson';

export class DemoEverIdTokenError extends Error {
    constructor(readonly code: DemoEverIdTokenErrorCode) {
        super(code);
        this.name = 'DemoEverIdTokenError';
    }
}

/** The demo visitor an accepted ID token names. */
export interface DemoEverIdPerson {
    readonly issuer: string;
    readonly subject: string;
    readonly organizationId: string;
}

/** The secrets of one sign-in: kept in the sealed transaction, the challenge goes to the door. */
export interface DemoEverIdAuthorizationSecrets {
    readonly state: string;
    readonly nonce: string;
    readonly codeVerifier: string;
    readonly codeChallenge: string;
}

/** 32 random bytes each: a 43-character `state`, `nonce` and PKCE verifier (RFC 7636 §4.1). */
export function newAuthorizationSecrets(
    random: (size: number) => Buffer = randomBytes,
): DemoEverIdAuthorizationSecrets {
    const codeVerifier = random(32).toString('base64url');
    return {
        state: random(32).toString('base64url'),
        nonce: random(32).toString('base64url'),
        codeVerifier,
        codeChallenge: pkceChallenge(codeVerifier),
    };
}

/** RFC 7636 §4.2 `S256`: BASE64URL(SHA256(ASCII(code_verifier))). */
export function pkceChallenge(codeVerifier: string): string {
    return createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
}

/**
 * The address the browser is sent to: the door, with exactly the parameters an authorization
 * request to Ever ID would carry (the door makes that request itself). Code flow, the demo's
 * scopes and nothing else, PKCE `S256`, `state` and `nonce`. No `prompt`, no `max_age`.
 */
export function buildDoorAuthorizationUrl(
    settings: Pick<DemoEverIdSettings, 'doorUrl' | 'clientId' | 'redirectUri'>,
    secrets: Pick<DemoEverIdAuthorizationSecrets, 'state' | 'nonce' | 'codeChallenge'>,
): string {
    const url = new URL(settings.doorUrl);
    url.search = new URLSearchParams({
        client_id: settings.clientId,
        redirect_uri: settings.redirectUri,
        response_type: 'code',
        scope: DEMO_EVER_ID_SCOPE,
        state: secrets.state,
        nonce: secrets.nonce,
        code_challenge: secrets.codeChallenge,
        code_challenge_method: 'S256',
    }).toString();
    return url.toString();
}

/** A public key as a JWKS lists it (RFC 7517); only RSA signing keys are used. */
export interface DemoEverIdJwk {
    readonly kty?: unknown;
    readonly kid?: unknown;
    readonly use?: unknown;
    readonly alg?: unknown;
    readonly n?: unknown;
    readonly e?: unknown;
}

/** What the ID token must say. `nowSeconds` and `skewSeconds` are the clock and its tolerance. */
export interface DemoIdTokenExpectations {
    readonly issuer: string;
    readonly clientId: string;
    readonly nonce: string;
    readonly demoOrgId: string;
    readonly nowSeconds: number;
    readonly skewSeconds: number;
}

const SEGMENT = /^[A-Za-z0-9_-]+$/;
const MIN_RSA_BITS = 2048;
const MAX_SUBJECT_LENGTH = 255;

/**
 * Verify an ID token from the token endpoint and answer the demo visitor it names, or throw
 * {@link DemoEverIdTokenError}. In order: the shape; the header (`RS256`, no `crit`); the key
 * (by `kid`, an RSA signing key of at least 2,048 bits); the signature; then the claims —
 * `iss` exactly the issuer, `aud` holding this client, `azp` this client (required when `aud`
 * names more than one party), `exp` / `iat` / `nbf` within the skew, `nonce` the transaction's,
 * a `sub` of 1–255 characters, and the organization claim equal to the `ever-demo` id.
 */
export function verifyDemoIdToken(
    idToken: unknown,
    keys: readonly DemoEverIdJwk[],
    expect: DemoIdTokenExpectations,
): DemoEverIdPerson {
    if (typeof idToken !== 'string') throw new DemoEverIdTokenError('malformed');
    const parts = idToken.split('.');
    if (parts.length !== 3 || !parts.every((part) => SEGMENT.test(part))) {
        throw new DemoEverIdTokenError('malformed');
    }
    const [encodedHeader, encodedPayload, encodedSignature] = parts;

    const header = decodeJsonObject(encodedHeader);
    if (header.alg !== 'RS256') throw new DemoEverIdTokenError('badAlg');
    if (header.crit !== undefined) throw new DemoEverIdTokenError('malformed');
    if (header.kid !== undefined && typeof header.kid !== 'string') {
        throw new DemoEverIdTokenError('malformed');
    }

    const key = signingKeyFor(keys, header.kid as string | undefined);
    const signed = verifySignature(
        'sha256',
        Buffer.from(`${encodedHeader}.${encodedPayload}`, 'ascii'),
        key,
        Buffer.from(encodedSignature, 'base64url'),
    );
    if (!signed) throw new DemoEverIdTokenError('badSignature');

    const claims = decodeJsonObject(encodedPayload);

    if (claims.iss !== expect.issuer) throw new DemoEverIdTokenError('badIssuer');

    const audience = claims.aud;
    const audiences =
        typeof audience === 'string'
            ? [audience]
            : Array.isArray(audience) && audience.every((entry) => typeof entry === 'string')
              ? (audience as string[])
              : null;
    if (!audiences || !audiences.includes(expect.clientId)) {
        throw new DemoEverIdTokenError('badAudience');
    }
    if (claims.azp !== undefined && claims.azp !== expect.clientId) {
        throw new DemoEverIdTokenError('badAuthorizedParty');
    }
    if (audiences.length > 1 && claims.azp === undefined) {
        throw new DemoEverIdTokenError('badAuthorizedParty');
    }

    const { nowSeconds, skewSeconds } = expect;
    const expiresAt = claims.exp;
    if (!isFiniteNumber(expiresAt) || expiresAt + skewSeconds <= nowSeconds) {
        throw new DemoEverIdTokenError('expired');
    }
    const issuedAt = claims.iat;
    if (!isFiniteNumber(issuedAt) || issuedAt - skewSeconds > nowSeconds) {
        throw new DemoEverIdTokenError('notYetValid');
    }
    const notBefore = claims.nbf;
    if (
        notBefore !== undefined &&
        (!isFiniteNumber(notBefore) || notBefore - skewSeconds > nowSeconds)
    ) {
        throw new DemoEverIdTokenError('notYetValid');
    }

    if (!equalsInConstantTime(claims.nonce, expect.nonce)) {
        throw new DemoEverIdTokenError('badNonce');
    }

    const subject = claims.sub;
    if (
        typeof subject !== 'string' ||
        subject.length === 0 ||
        subject.length > MAX_SUBJECT_LENGTH
    ) {
        throw new DemoEverIdTokenError('badSubject');
    }

    const organizationId = claims[DEMO_EVER_ID_ORG_CLAIM];
    if (typeof organizationId !== 'string' || organizationId !== expect.demoOrgId) {
        throw new DemoEverIdTokenError('notDemoPerson');
    }

    return { issuer: expect.issuer, subject, organizationId };
}

/**
 * The one RSA signing key for `kid`. Without a `kid` the key set must hold exactly one
 * candidate; a key that names another use or algorithm is never a candidate.
 */
function signingKeyFor(keys: readonly DemoEverIdJwk[], kid: string | undefined): KeyObject {
    const candidates = keys.filter(
        (jwk) =>
            jwk &&
            jwk.kty === 'RSA' &&
            (jwk.use === undefined || jwk.use === 'sig') &&
            (jwk.alg === undefined || jwk.alg === 'RS256') &&
            (kid === undefined || jwk.kid === kid),
    );
    if (candidates.length !== 1) throw new DemoEverIdTokenError('unknownKey');
    const { n, e } = candidates[0];
    if (typeof n !== 'string' || typeof e !== 'string') {
        throw new DemoEverIdTokenError('unknownKey');
    }

    let key: KeyObject;
    try {
        // Only the public parts: whatever else a key set entry carries is ignored.
        key = createPublicKey({ key: { kty: 'RSA', n, e }, format: 'jwk' });
    } catch {
        throw new DemoEverIdTokenError('unknownKey');
    }
    const bits = key.asymmetricKeyDetails?.modulusLength;
    if (typeof bits !== 'number' || bits < MIN_RSA_BITS) {
        throw new DemoEverIdTokenError('unknownKey');
    }
    return key;
}

function decodeJsonObject(segment: string): Record<string, unknown> {
    let value: unknown;
    try {
        value = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    } catch {
        throw new DemoEverIdTokenError('malformed');
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new DemoEverIdTokenError('malformed');
    }
    return value as Record<string, unknown>;
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

/** Compare two strings without an early exit on the first differing byte. */
export function equalsInConstantTime(received: unknown, expected: string): boolean {
    if (typeof received !== 'string') return false;
    const a = Buffer.from(received, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length) {
        timingSafeEqual(b, b);
        return false;
    }
    return timingSafeEqual(a, b);
}
