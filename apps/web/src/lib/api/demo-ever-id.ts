import 'server-only';
import { clientIpHeaders } from './client-ip';
import { toRequestError } from './ever-id';
import { serverFetch } from './server-api';

/**
 * Demo mode — the API's demo Ever ID sign-in (`POST /api/auth/demo/ever-id/*`, only on a demo
 * with `DEMO_EVER_ID_ENABLED`). A refusal is thrown as an `EverIdRequestError`, so the
 * regular Ever ID error page words it (`toEverIdFailure`).
 */

const BASE = '/auth/demo/ever-id';

export interface DemoEverIdAuthorizeResponse {
    /** The demo door's address, with the authorization request's parameters. */
    authorizationUrl: string;
    /** The API's sealed transaction, kept in a cookie until the callback. */
    transaction: string;
}

/** A session of the visitor's own demo sandbox (the shape `POST /api/auth/demo` answers). */
export interface DemoEverIdSignInResponse {
    access_token: string;
    user: { id: string; username: string; isDemo: true };
    expiresAt: string;
}

async function post<T>(path: string, body: unknown, headers?: Record<string, string>): Promise<T> {
    const response = await serverFetch<Response>(`${BASE}${path}`, {
        method: 'POST',
        body: JSON.stringify(body),
        ...(headers ? { headers } : {}),
        rawResponse: true,
        publicRouteScope: 'personal',
    });
    if (!response.ok) {
        throw await toRequestError(response);
    }
    return (await response.json()) as T;
}

/**
 * Both calls pass the visitor's address on (as "Start the demo" does), so the API's per-address
 * limits, and the session's `ipAddress`, are the visitor's and not the web's.
 */
export const demoEverIdAPI = {
    /** Start a demo sign-in. */
    authorize: async () =>
        post<DemoEverIdAuthorizeResponse>('/authorize', {}, await clientIpHeaders()),

    /** Finish it with what the provider returned. */
    callback: async (body: { code: string; state: string; iss?: string; transaction: string }) =>
        post<DemoEverIdSignInResponse>('/callback', body, await clientIpHeaders()),
};
