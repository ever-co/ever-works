import { createHash, createSign, generateKeyPairSync, type KeyObject } from 'node:crypto';
import {
    DemoEverIdTokenError,
    buildDoorAuthorizationUrl,
    newAuthorizationSecrets,
    pkceChallenge,
    verifyDemoIdToken,
    type DemoEverIdJwk,
    type DemoIdTokenExpectations,
} from '../ever-id/demo-ever-id-token';

/**
 * The demo Ever ID sign-in's request to the door (scopes, PKCE) and its ID token checks: only a
 * person of the `ever-demo` organization is accepted; `ever-system` (the owner of the demo
 * clients' project, which Ever ID's project check admits too) and every other organization are
 * refused.
 */

const EVER_DEMO = '402521926712427906';
const EVER_SYSTEM = '402521926712420001';
const ISSUER = 'https://auth-stage.ever.co';
const CLIENT = '402700000000000001';
const NOW = 1_800_000_000;

function rsaKey(bits = 2048): { privateKey: KeyObject; jwk: DemoEverIdJwk } {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: bits });
    const jwk = publicKey.export({ format: 'jwk' }) as { n: string; e: string };
    return {
        privateKey,
        jwk: { kty: 'RSA', kid: `k${bits}`, use: 'sig', alg: 'RS256', n: jwk.n, e: jwk.e },
    };
}

const KEY = rsaKey();
const EXPECT: DemoIdTokenExpectations = {
    issuer: ISSUER,
    clientId: CLIENT,
    nonce: 'the-nonce',
    demoOrgId: EVER_DEMO,
    nowSeconds: NOW,
    skewSeconds: 60,
};

function claims(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        iss: ISSUER,
        sub: '402736890698007938',
        aud: [CLIENT, '402700000000000000'],
        azp: CLIENT,
        exp: NOW + 3_600,
        iat: NOW - 5,
        nonce: 'the-nonce',
        'urn:zitadel:iam:user:resourceowner:id': EVER_DEMO,
        'urn:zitadel:iam:user:resourceowner:name': 'ever-demo',
        ...extra,
    };
}

function sign(
    payload: Record<string, unknown>,
    header: Record<string, unknown> = { alg: 'RS256', kid: KEY.jwk.kid, typ: 'JWT' },
    privateKey: KeyObject = KEY.privateKey,
): string {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const input = `${encode(header)}.${encode(payload)}`;
    const signature = createSign('RSA-SHA256').update(input).sign(privateKey).toString('base64url');
    return `${input}.${signature}`;
}

function refusal(run: () => unknown): string {
    try {
        run();
    } catch (error) {
        if (error instanceof DemoEverIdTokenError) return error.code;
        throw error;
    }
    return 'accepted';
}

describe('the authorization request to the door', () => {
    const settings = {
        doorUrl: 'https://demo.ever.co/auth/demo/login',
        clientId: CLIENT,
        redirectUri: 'https://demo.ever.works/api/auth/ever-id/callback',
    };

    it('goes to the door with exactly the parameters of an authorization request', () => {
        const secrets = newAuthorizationSecrets();
        const url = new URL(buildDoorAuthorizationUrl(settings, secrets));

        expect(`${url.origin}${url.pathname}`).toBe('https://demo.ever.co/auth/demo/login');
        expect(Object.fromEntries(url.searchParams)).toEqual({
            client_id: CLIENT,
            redirect_uri: 'https://demo.ever.works/api/auth/ever-id/callback',
            response_type: 'code',
            scope: 'openid profile email urn:zitadel:iam:user:resourceowner',
            state: secrets.state,
            nonce: secrets.nonce,
            code_challenge: secrets.codeChallenge,
            code_challenge_method: 'S256',
        });
        expect([...url.searchParams.keys()]).toHaveLength(8);
    });

    it('asks for the four scopes only: no offline_access, no reserved audience or role scope', () => {
        const url = new URL(buildDoorAuthorizationUrl(settings, newAuthorizationSecrets()));
        expect(url.searchParams.get('scope')!.split(' ').sort()).toEqual([
            'email',
            'openid',
            'profile',
            'urn:zitadel:iam:user:resourceowner',
        ]);
        expect(url.searchParams.has('prompt')).toBe(false);
        expect(url.searchParams.has('max_age')).toBe(false);
    });

    it('uses PKCE S256: the challenge is the SHA-256 of the kept verifier', () => {
        const secrets = newAuthorizationSecrets();
        expect(secrets.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(secrets.codeChallenge).toBe(
            createHash('sha256').update(secrets.codeVerifier).digest('base64url'),
        );
        expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
            'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
        );
        const url = new URL(buildDoorAuthorizationUrl(settings, secrets));
        expect(url.searchParams.get('code_challenge')).toBe(secrets.codeChallenge);
        expect(url.toString()).not.toContain(secrets.codeVerifier);
    });

    it('makes new secrets for every sign-in', () => {
        const a = newAuthorizationSecrets();
        const b = newAuthorizationSecrets();
        expect(
            new Set([a.state, a.nonce, a.codeVerifier, b.state, b.nonce, b.codeVerifier]).size,
        ).toBe(6);
    });
});

describe('verifyDemoIdToken', () => {
    it('accepts a person of ever-demo and answers the issuer and subject', () => {
        expect(verifyDemoIdToken(sign(claims()), [KEY.jwk], EXPECT)).toEqual({
            issuer: ISSUER,
            subject: '402736890698007938',
            organizationId: EVER_DEMO,
        });
    });

    it('refuses a person of ever-system, whom the project check admits', () => {
        const token = sign(claims({ 'urn:zitadel:iam:user:resourceowner:id': EVER_SYSTEM }));
        expect(refusal(() => verifyDemoIdToken(token, [KEY.jwk], EXPECT))).toBe('notDemoPerson');
    });

    it.each([
        ['another organization', { 'urn:zitadel:iam:user:resourceowner:id': '999' }],
        ['no organization claim', { 'urn:zitadel:iam:user:resourceowner:id': undefined }],
        [
            'an organization claim that is not a string',
            { 'urn:zitadel:iam:user:resourceowner:id': 402521926712427906 },
        ],
        ['the organization only by name', { 'urn:zitadel:iam:user:resourceowner:id': 'ever-demo' }],
    ])('refuses %s', (_label, change) => {
        const token = sign(claims(change));
        expect(refusal(() => verifyDemoIdToken(token, [KEY.jwk], EXPECT))).toBe('notDemoPerson');
    });

    it.each([
        ['another issuer', { iss: 'https://auth.ever.co' }, 'badIssuer'],
        ['another audience', { aud: ['someone-else'], azp: undefined }, 'badAudience'],
        ['no audience', { aud: undefined }, 'badAudience'],
        ['another authorized party', { azp: 'someone-else' }, 'badAuthorizedParty'],
        ['several audiences and no azp', { azp: undefined }, 'badAuthorizedParty'],
        ['an expired token', { exp: NOW - 61 }, 'expired'],
        ['no exp', { exp: undefined }, 'expired'],
        ['a token from the future', { iat: NOW + 120 }, 'notYetValid'],
        ['a token not valid yet', { nbf: NOW + 120 }, 'notYetValid'],
        ['another nonce', { nonce: 'other' }, 'badNonce'],
        ['no nonce', { nonce: undefined }, 'badNonce'],
        ['no subject', { sub: '' }, 'badSubject'],
        ['a subject too long', { sub: 'x'.repeat(256) }, 'badSubject'],
    ])('refuses %s', (_label, change, code) => {
        const token = sign(claims(change));
        expect(refusal(() => verifyDemoIdToken(token, [KEY.jwk], EXPECT))).toBe(code);
    });

    it('accepts a single audience without azp, and the skew at the edges', () => {
        const token = sign(claims({ aud: CLIENT, azp: undefined, exp: NOW - 30, iat: NOW + 30 }));
        expect(verifyDemoIdToken(token, [KEY.jwk], EXPECT).subject).toBe('402736890698007938');
    });

    it('refuses a token signed by another key', () => {
        const other = rsaKey();
        const token = sign(claims(), { alg: 'RS256', kid: KEY.jwk.kid }, other.privateKey);
        expect(refusal(() => verifyDemoIdToken(token, [KEY.jwk], EXPECT))).toBe('badSignature');
    });

    it('refuses a token whose claims changed after signing', () => {
        const [header, , signature] = sign(claims()).split('.');
        const forged = Buffer.from(
            JSON.stringify(
                claims({ 'urn:zitadel:iam:user:resourceowner:id': EVER_DEMO, sub: 'someone' }),
            ),
        ).toString('base64url');
        expect(
            refusal(() => verifyDemoIdToken(`${header}.${forged}.${signature}`, [KEY.jwk], EXPECT)),
        ).toBe('badSignature');
    });

    it.each([
        ['none', { alg: 'none', kid: 'k2048' }],
        ['HS256', { alg: 'HS256', kid: 'k2048' }],
        ['RS512', { alg: 'RS512', kid: 'k2048' }],
    ])('refuses the algorithm %s', (_label, header) => {
        expect(refusal(() => verifyDemoIdToken(sign(claims(), header), [KEY.jwk], EXPECT))).toBe(
            'badAlg',
        );
    });

    it('refuses an unknown kid, a key of another use, and a key shorter than 2048 bits', () => {
        const unknown = sign(claims(), { alg: 'RS256', kid: 'nope' });
        expect(refusal(() => verifyDemoIdToken(unknown, [KEY.jwk], EXPECT))).toBe('unknownKey');

        const encryption = { ...KEY.jwk, use: 'enc' };
        expect(refusal(() => verifyDemoIdToken(sign(claims()), [encryption], EXPECT))).toBe(
            'unknownKey',
        );

        const short = rsaKey(1024);
        const weak = sign(claims(), { alg: 'RS256', kid: short.jwk.kid }, short.privateKey);
        expect(refusal(() => verifyDemoIdToken(weak, [short.jwk], EXPECT))).toBe('unknownKey');
    });

    it('without a kid, needs exactly one candidate key', () => {
        const token = sign(claims(), { alg: 'RS256' });
        expect(verifyDemoIdToken(token, [KEY.jwk], EXPECT).subject).toBe('402736890698007938');
        expect(refusal(() => verifyDemoIdToken(token, [KEY.jwk, rsaKey().jwk], EXPECT))).toBe(
            'unknownKey',
        );
    });

    it.each([
        ['not a string', 42],
        ['two parts', 'a.b'],
        ['an empty part', 'a..c'],
        ['a part that is not base64url', 'a.b+c.d'],
    ])('refuses a token that is %s', (_label, token) => {
        expect(refusal(() => verifyDemoIdToken(token, [KEY.jwk], EXPECT))).toBe('malformed');
    });

    it('refuses a header with crit', () => {
        const token = sign(claims(), { alg: 'RS256', kid: KEY.jwk.kid, crit: ['exp'] });
        expect(refusal(() => verifyDemoIdToken(token, [KEY.jwk], EXPECT))).toBe('malformed');
    });
});
