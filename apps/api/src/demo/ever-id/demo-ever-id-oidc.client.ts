import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { DEMO_EVER_ID_SETTINGS, type DemoEverIdSettings } from './demo-ever-id.config';
import {
    DemoEverIdTokenError,
    verifyDemoIdToken,
    type DemoEverIdJwk,
    type DemoEverIdPerson,
} from './demo-ever-id-token';

/** A `fetch` (tests hand in a fake). */
export type DemoEverIdFetch = (url: string, init: RequestInit) => Promise<Response>;

/** DI token of an optional {@link DemoEverIdFetch}; the global `fetch` without it. */
export const DEMO_EVER_ID_FETCH = Symbol('DEMO_EVER_ID_FETCH');

/** Ever ID could not be asked (network, timeout, an answer that is not the protocol's). */
export class DemoEverIdUnavailableError extends Error {
    constructor(readonly step: 'discovery' | 'keys' | 'token') {
        super(`Ever ID unavailable at ${step}`);
        this.name = 'DemoEverIdUnavailableError';
    }
}

/** Each call to Ever ID gets this long, and is never retried. */
export const DEMO_EVER_ID_TIMEOUT_MS = 5_000;
/** The discovery document and the key set are reused this long. */
export const DEMO_EVER_ID_CACHE_MS = 3_600_000;
/** An unknown `kid` re-reads the key set at most this often (a key rotation). */
export const DEMO_EVER_ID_KEYS_REFRESH_MS = 60_000;
/** Clock tolerance for `exp`, `iat` and `nbf`. */
export const DEMO_EVER_ID_SKEW_SECONDS = 60;

interface Endpoints {
    readonly tokenEndpoint: string;
    readonly jwksUri: string;
}

/**
 * The demo Ever ID sign-in's calls to Ever ID: the discovery document (whose `issuer` must be
 * the configured one, and whose endpoints must be on the issuer's origin), the code exchange
 * (`client_secret_basic`, the PKCE verifier, one try) and the key set. Every answer is read
 * with a 5 s budget and redirects refused. Nothing it reads is stored but the two caches; no
 * Ever ID token is kept (the access token is not even read).
 */
@Injectable()
export class DemoEverIdOidcClient {
    private readonly logger = new Logger(DemoEverIdOidcClient.name);
    private readonly fetchImpl: DemoEverIdFetch;
    private endpoints: { readAt: number; value: Endpoints } | null = null;
    private keys: { readAt: number; value: DemoEverIdJwk[] } | null = null;

    constructor(
        @Inject(DEMO_EVER_ID_SETTINGS) private readonly settings: DemoEverIdSettings,
        @Optional() @Inject(DEMO_EVER_ID_FETCH) fetchImpl?: DemoEverIdFetch,
    ) {
        this.fetchImpl = fetchImpl ?? ((url, init) => fetch(url, init));
    }

    /**
     * Exchange the code for an ID token and verify it. Throws {@link DemoEverIdTokenError} when
     * Ever ID refused the code or the token fails a check, {@link DemoEverIdUnavailableError}
     * when Ever ID could not be asked.
     */
    async redeem(input: {
        code: string;
        codeVerifier: string;
        nonce: string;
    }): Promise<DemoEverIdPerson> {
        const endpoints = await this.discover();
        const idToken = await this.exchange(endpoints.tokenEndpoint, input);

        const expect = {
            issuer: this.settings.issuer,
            clientId: this.settings.clientId,
            nonce: input.nonce,
            demoOrgId: this.settings.demoOrgId,
            nowSeconds: Math.floor(Date.now() / 1000),
            skewSeconds: DEMO_EVER_ID_SKEW_SECONDS,
        };
        try {
            return verifyDemoIdToken(idToken, await this.signingKeys(endpoints.jwksUri), expect);
        } catch (error) {
            // A key Ever ID started signing with after the cached set was read.
            if (
                !(error instanceof DemoEverIdTokenError) ||
                error.code !== 'unknownKey' ||
                !this.keysMayRefresh()
            ) {
                throw error;
            }
            this.keys = null;
            return verifyDemoIdToken(idToken, await this.signingKeys(endpoints.jwksUri), expect);
        }
    }

    private async discover(): Promise<Endpoints> {
        if (this.endpoints && Date.now() - this.endpoints.readAt < DEMO_EVER_ID_CACHE_MS) {
            return this.endpoints.value;
        }
        const document = await this.readJson(
            `${this.settings.issuer}/.well-known/openid-configuration`,
            { method: 'GET', headers: { Accept: 'application/json' } },
            'discovery',
        );
        if (document.issuer !== this.settings.issuer) {
            this.logger.warn('demo Ever ID: the discovery document names another issuer');
            throw new DemoEverIdUnavailableError('discovery');
        }
        const tokenEndpoint = this.onIssuerOrigin(document.token_endpoint);
        const jwksUri = this.onIssuerOrigin(document.jwks_uri);
        if (!tokenEndpoint || !jwksUri) {
            this.logger.warn(
                'demo Ever ID: the discovery document lacks an endpoint on the issuer',
            );
            throw new DemoEverIdUnavailableError('discovery');
        }
        const value = { tokenEndpoint, jwksUri };
        this.endpoints = { readAt: Date.now(), value };
        return value;
    }

    /** RFC 6749 §4.1.3 with RFC 7636's verifier; the client authenticates with HTTP Basic. */
    private async exchange(
        tokenEndpoint: string,
        input: { code: string; codeVerifier: string },
    ): Promise<unknown> {
        const credentials = Buffer.from(
            `${formEncode(this.settings.clientId)}:${formEncode(this.settings.clientSecret)}`,
            'utf8',
        ).toString('base64');
        let response: Response;
        try {
            response = await this.fetchImpl(tokenEndpoint, {
                method: 'POST',
                headers: {
                    Accept: 'application/json',
                    Authorization: `Basic ${credentials}`,
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: new URLSearchParams({
                    grant_type: 'authorization_code',
                    code: input.code,
                    redirect_uri: this.settings.redirectUri,
                    code_verifier: input.codeVerifier,
                }).toString(),
                redirect: 'error',
                signal: AbortSignal.timeout(DEMO_EVER_ID_TIMEOUT_MS),
            });
        } catch {
            throw new DemoEverIdUnavailableError('token');
        }
        // 400 / 401: a used, expired or foreign code, or a verifier that does not match.
        if (response.status === 400 || response.status === 401) {
            await response.body?.cancel().catch(() => undefined);
            throw new DemoEverIdTokenError('codeRefused');
        }
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            throw new DemoEverIdUnavailableError('token');
        }
        let body: unknown;
        try {
            body = await response.json();
        } catch {
            throw new DemoEverIdUnavailableError('token');
        }
        const idToken =
            body && typeof body === 'object'
                ? (body as Record<string, unknown>).id_token
                : undefined;
        if (typeof idToken !== 'string') throw new DemoEverIdTokenError('malformed');
        return idToken;
    }

    private async signingKeys(jwksUri: string): Promise<DemoEverIdJwk[]> {
        if (this.keys && Date.now() - this.keys.readAt < DEMO_EVER_ID_CACHE_MS) {
            return this.keys.value;
        }
        const document = await this.readJson(
            jwksUri,
            { method: 'GET', headers: { Accept: 'application/json' } },
            'keys',
        );
        if (!Array.isArray(document.keys)) throw new DemoEverIdUnavailableError('keys');
        const value = (document.keys as unknown[]).filter(
            (entry): entry is DemoEverIdJwk => !!entry && typeof entry === 'object',
        );
        this.keys = { readAt: Date.now(), value };
        return value;
    }

    private keysMayRefresh(): boolean {
        return !this.keys || Date.now() - this.keys.readAt >= DEMO_EVER_ID_KEYS_REFRESH_MS;
    }

    private async readJson(
        url: string,
        init: RequestInit,
        step: DemoEverIdUnavailableError['step'],
    ): Promise<Record<string, unknown>> {
        try {
            const response = await this.fetchImpl(url, {
                ...init,
                redirect: 'error',
                signal: AbortSignal.timeout(DEMO_EVER_ID_TIMEOUT_MS),
            });
            if (!response.ok) {
                await response.body?.cancel().catch(() => undefined);
                throw new DemoEverIdUnavailableError(step);
            }
            const value: unknown = await response.json();
            if (!value || typeof value !== 'object' || Array.isArray(value)) {
                throw new DemoEverIdUnavailableError(step);
            }
            return value as Record<string, unknown>;
        } catch (error) {
            if (error instanceof DemoEverIdUnavailableError) throw error;
            throw new DemoEverIdUnavailableError(step);
        }
    }

    /** An https endpoint on the issuer's own origin, else `null`. */
    private onIssuerOrigin(value: unknown): string | null {
        if (typeof value !== 'string' || !value) return null;
        try {
            const url = new URL(value);
            return url.protocol === 'https:' && url.origin === new URL(this.settings.issuer).origin
                ? url.toString()
                : null;
        } catch {
            return null;
        }
    }
}

/** `application/x-www-form-urlencoded` for the Basic credentials (RFC 6749 §2.3.1). */
function formEncode(value: string): string {
    return encodeURIComponent(value).replace(/%20/g, '+');
}
