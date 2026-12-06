import { createSign, generateKeyPairSync } from 'node:crypto';
import type { DemoEverIdSettings } from '../ever-id/demo-ever-id.config';
import {
    DemoEverIdOidcClient,
    DemoEverIdUnavailableError,
    type DemoEverIdFetch,
} from '../ever-id/demo-ever-id-oidc.client';
import { DemoEverIdTokenError } from '../ever-id/demo-ever-id-token';

/**
 * The demo Ever ID sign-in's calls to Ever ID, against a fake provider: the discovery document
 * must be the issuer's, the code goes back with the client's Basic credentials and the PKCE
 * verifier, a refused code is a refusal (never retried), and only an ever-demo person passes.
 */

const ISSUER = 'https://auth-stage.ever.co';
const EVER_DEMO = '402521926712427906';
const SETTINGS: DemoEverIdSettings = {
    issuer: ISSUER,
    clientId: '402700000000000001',
    clientSecret: 'the secret',
    demoOrgId: EVER_DEMO,
    doorUrl: 'https://demo.ever.co/auth/demo/login',
    redirectUri: 'https://demo.ever.works/api/auth/ever-id/callback',
};

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PUBLIC_JWK = {
    ...(publicKey.export({ format: 'jwk' }) as object),
    kid: 'k1',
    use: 'sig',
    alg: 'RS256',
};

function idToken(organizationId: string, nonce = 'n-1'): string {
    const now = Math.floor(Date.now() / 1000);
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const input = `${encode({ alg: 'RS256', kid: 'k1' })}.${encode({
        iss: ISSUER,
        sub: 'visitor-1',
        aud: [SETTINGS.clientId, 'project-1'],
        azp: SETTINGS.clientId,
        exp: now + 3_600,
        iat: now,
        nonce,
        'urn:zitadel:iam:user:resourceowner:id': organizationId,
    })}`;
    return `${input}.${createSign('RSA-SHA256').update(input).sign(privateKey).toString('base64url')}`;
}

type Call = { url: string; init: RequestInit };

function fakeProvider(options: {
    discoveryIssuer?: string;
    tokenEndpoint?: string;
    tokenStatus?: number;
    idToken?: string;
}): { fetch: DemoEverIdFetch; calls: Call[] } {
    const calls: Call[] = [];
    const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), {
            status,
            headers: { 'Content-Type': 'application/json' },
        });
    const fetch: DemoEverIdFetch = async (url, init) => {
        calls.push({ url, init });
        if (url === `${ISSUER}/.well-known/openid-configuration`) {
            return json(200, {
                issuer: options.discoveryIssuer ?? ISSUER,
                authorization_endpoint: `${ISSUER}/oauth/v2/authorize`,
                token_endpoint: options.tokenEndpoint ?? `${ISSUER}/oauth/v2/token`,
                jwks_uri: `${ISSUER}/oauth/v2/keys`,
            });
        }
        if (url === `${ISSUER}/oauth/v2/keys`) return json(200, { keys: [PUBLIC_JWK] });
        if (url.endsWith('/oauth/v2/token')) {
            const status = options.tokenStatus ?? 200;
            if (status !== 200) return json(status, { error: 'invalid_grant' });
            return json(200, {
                access_token: 'not-read',
                token_type: 'Bearer',
                expires_in: 3_600,
                id_token: options.idToken ?? idToken(EVER_DEMO),
            });
        }
        return json(404, {});
    };
    return { fetch, calls };
}

async function outcome(promise: Promise<unknown>): Promise<string> {
    try {
        await promise;
        return 'accepted';
    } catch (error) {
        if (error instanceof DemoEverIdTokenError) return `refused:${error.code}`;
        if (error instanceof DemoEverIdUnavailableError) return `unavailable:${error.step}`;
        throw error;
    }
}

describe('DemoEverIdOidcClient', () => {
    it('exchanges the code with Basic credentials and the verifier, and answers the ever-demo visitor', async () => {
        const provider = fakeProvider({});
        const client = new DemoEverIdOidcClient(SETTINGS, provider.fetch);

        const person = await client.redeem({
            code: 'the-code',
            codeVerifier: 'the-verifier',
            nonce: 'n-1',
        });
        expect(person).toEqual({ issuer: ISSUER, subject: 'visitor-1', organizationId: EVER_DEMO });

        const token = provider.calls.find((call) => call.url === `${ISSUER}/oauth/v2/token`)!;
        expect(token.init.method).toBe('POST');
        expect(token.init.redirect).toBe('error');
        const headers = token.init.headers as Record<string, string>;
        expect(headers.Authorization).toBe(
            `Basic ${Buffer.from('402700000000000001:the+secret').toString('base64')}`,
        );
        expect(Object.fromEntries(new URLSearchParams(String(token.init.body)))).toEqual({
            grant_type: 'authorization_code',
            code: 'the-code',
            redirect_uri: 'https://demo.ever.works/api/auth/ever-id/callback',
            code_verifier: 'the-verifier',
        });
    });

    it('refuses an ID token of an ever-system person', async () => {
        const provider = fakeProvider({ idToken: idToken('402521926712420001') });
        const client = new DemoEverIdOidcClient(SETTINGS, provider.fetch);
        expect(await outcome(client.redeem({ code: 'c', codeVerifier: 'v', nonce: 'n-1' }))).toBe(
            'refused:notDemoPerson',
        );
    });

    it('refuses an ID token for another sign-in (nonce)', async () => {
        const provider = fakeProvider({ idToken: idToken(EVER_DEMO, 'n-other') });
        const client = new DemoEverIdOidcClient(SETTINGS, provider.fetch);
        expect(await outcome(client.redeem({ code: 'c', codeVerifier: 'v', nonce: 'n-1' }))).toBe(
            'refused:badNonce',
        );
    });

    it('answers a code Ever ID refused as a refusal, after one try', async () => {
        const provider = fakeProvider({ tokenStatus: 400 });
        const client = new DemoEverIdOidcClient(SETTINGS, provider.fetch);
        expect(await outcome(client.redeem({ code: 'c', codeVerifier: 'v', nonce: 'n-1' }))).toBe(
            'refused:codeRefused',
        );
        expect(provider.calls.filter((call) => call.url.endsWith('/oauth/v2/token'))).toHaveLength(
            1,
        );
    });

    it('answers a failing token endpoint as unavailable', async () => {
        const provider = fakeProvider({ tokenStatus: 502 });
        const client = new DemoEverIdOidcClient(SETTINGS, provider.fetch);
        expect(await outcome(client.redeem({ code: 'c', codeVerifier: 'v', nonce: 'n-1' }))).toBe(
            'unavailable:token',
        );
    });

    it('refuses a discovery document of another issuer, and sends no code', async () => {
        const provider = fakeProvider({ discoveryIssuer: 'https://evil.example' });
        const client = new DemoEverIdOidcClient(SETTINGS, provider.fetch);
        expect(await outcome(client.redeem({ code: 'c', codeVerifier: 'v', nonce: 'n-1' }))).toBe(
            'unavailable:discovery',
        );
        expect(provider.calls.some((call) => call.url.endsWith('/token'))).toBe(false);
    });

    it('refuses a token endpoint off the issuer, and sends no code there', async () => {
        const provider = fakeProvider({ tokenEndpoint: 'https://evil.example/oauth/v2/token' });
        const client = new DemoEverIdOidcClient(SETTINGS, provider.fetch);
        expect(await outcome(client.redeem({ code: 'c', codeVerifier: 'v', nonce: 'n-1' }))).toBe(
            'unavailable:discovery',
        );
        expect(provider.calls.some((call) => call.url.startsWith('https://evil.example'))).toBe(
            false,
        );
    });

    it('answers a network failure as unavailable', async () => {
        const client = new DemoEverIdOidcClient(SETTINGS, async () => {
            throw new TypeError('fetch failed');
        });
        expect(await outcome(client.redeem({ code: 'c', codeVerifier: 'v', nonce: 'n-1' }))).toBe(
            'unavailable:discovery',
        );
    });
});
