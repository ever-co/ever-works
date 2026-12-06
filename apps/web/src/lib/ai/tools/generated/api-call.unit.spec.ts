import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const serverFetch = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ ok: true }));
const serverMutation = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ ok: true }));
/** The person's session token, as the auth cookie holds it. `undefined` = signed out. */
const getAuthAccessCookie = vi.fn(async (): Promise<string | undefined> => undefined);

vi.mock('@/lib/api/server-api', () => ({
    serverFetch: (...args: unknown[]) => serverFetch(...args),
    serverMutation: (...args: unknown[]) => serverMutation(...args),
    ApiResponseError: class ApiResponseError extends Error {
        constructor(
            message: string,
            public statusCode: number,
            public code?: string,
        ) {
            super(message);
        }
    },
}));
vi.mock('@/lib/auth/cookies', () => ({
    getAuthAccessCookie: () => getAuthAccessCookie(),
}));

import { ApiResponseError } from '@/lib/api/server-api';
import { ASSISTANT_RELAY_HEADER, ASSISTANT_RELAY_HEADER_VALUE, callApi } from './api-call';
import { resetAssistantRelayTokensForTests } from './relay-token';
import { ALL_OPERATIONS } from './registry.all';

beforeEach(() => {
    serverFetch.mockReset();
    serverFetch.mockImplementation(async () => ({ ok: true }));
    serverMutation.mockReset();
    serverMutation.mockImplementation(async () => ({ ok: true }));
    getAuthAccessCookie.mockReset();
    getAuthAccessCookie.mockImplementation(async () => undefined);
    resetAssistantRelayTokensForTests();
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

/**
 * The in-app assistant acts with the person's own session. Its API calls carry a marker so the
 * API never lets one answer a fleet run's parked owner question (a human gate) on the person's
 * behalf — the same restriction the hosted MCP relay has.
 */
describe('callApi marks every assistant call', () => {
    it('pins the literals the API reads (apps/api machine-principal.ts)', () => {
        expect(ASSISTANT_RELAY_HEADER).toBe('x-ever-works-relay');
        expect(ASSISTANT_RELAY_HEADER_VALUE).toBe('assistant');
    });

    it('sends the marker on a mutation (the task-chat post)', async () => {
        await callApi({
            method: 'POST',
            path: '/api/tasks/{id}/chat',
            pathParams: { id: 't1' },
            body: { body: 'answer' },
        });
        expect(serverMutation).toHaveBeenCalledTimes(1);
        const call = serverMutation.mock.calls[0][0] as {
            endpoint: string;
            headers?: Record<string, string>;
        };
        expect(call.endpoint).toContain('/tasks/t1/chat');
        expect(call.headers).toEqual({ 'x-ever-works-relay': 'assistant' });
    });

    it('sends the marker on a read too', async () => {
        await callApi({ method: 'GET', path: '/api/tasks/{id}', pathParams: { id: 't1' } });
        const options = serverFetch.mock.calls[0][1] as { headers?: Record<string, string> };
        expect(options.headers).toEqual({ 'x-ever-works-relay': 'assistant' });
    });

    it('tells the model a post never answers a parked question, so it does not claim it did', () => {
        const op = ALL_OPERATIONS.find((candidate) => candidate.toolName === 'post_task_chat');
        expect(op?.bodyHint).toMatch(/never answers a question a run is waiting on/);
        expect(op?.bodyHint).toMatch(/Task page or the Inbox/);
    });
});

/**
 * AI-relay credential, slice (b): when the API's exchange is on, the assistant sends a relay
 * token minted from the person's own session instead of the session. Switched off (404) or
 * failing, it sends exactly what it sent before.
 */
describe('callApi with the relay-token exchange (slice b)', () => {
    const EXCHANGE = '/auth/relay-token';

    /** Whose session the request in flight holds; the exchange mints for it, like the real API. */
    let session: string | undefined;
    let minted: number;
    let exchange: () => unknown;

    const exchangeCalls = () => serverFetch.mock.calls.filter((call) => call[0] === EXCHANGE);
    const apiCalls = () => serverFetch.mock.calls.filter((call) => call[0] !== EXCHANGE);

    beforeEach(() => {
        session = 'session-a';
        minted = 0;
        exchange = () => {
            minted += 1;
            return {
                token: `ew_rly_${minted}_for_${session}`,
                tokenType: 'Bearer',
                relay: 'assistant',
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
                expiresIn: 600,
            };
        };
        getAuthAccessCookie.mockImplementation(async () => session);
        serverFetch.mockImplementation(async (...args: unknown[]) => {
            if (args[0] === EXCHANGE) {
                const answer = exchange();
                if (answer instanceof Error) throw answer;
                return answer;
            }
            return { ok: true };
        });
    });

    const post = () =>
        callApi({
            method: 'POST',
            path: '/api/tasks/{id}/chat',
            pathParams: { id: 't1' },
            body: { body: 'a note' },
        });
    const read = () =>
        callApi({ method: 'GET', path: '/api/tasks/{id}', pathParams: { id: 't1' } });

    const mutationOf = (index = 0) =>
        serverMutation.mock.calls[index][0] as {
            headers?: Record<string, string>;
            authToken?: string;
        };

    it('exchanges the session as the person (no marker) and sends the token on a mutation, marker kept', async () => {
        await expect(post()).resolves.toEqual({ success: true, data: { ok: true } });

        expect(exchangeCalls()).toHaveLength(1);
        const [, init] = exchangeCalls()[0] as [
            string,
            { method: string; body: string; headers?: unknown },
        ];
        expect(init.method).toBe('POST');
        expect(JSON.parse(init.body)).toEqual({ relay: 'assistant' });
        // The API refuses to mint for a request that says an AI relay made it.
        expect(init.headers).toBeUndefined();

        expect(mutationOf().authToken).toBe('ew_rly_1_for_session-a');
        expect(mutationOf().headers).toEqual({ 'x-ever-works-relay': 'assistant' });
    });

    it('sends the token on a read, marker kept', async () => {
        await read();
        const options = apiCalls()[0][1] as { headers?: unknown; authToken?: string };
        expect(options.authToken).toBe('ew_rly_1_for_session-a');
        expect(options.headers).toEqual({ 'x-ever-works-relay': 'assistant' });
    });

    it('reuses the token across a turn’s tool calls, and refreshes it shortly before expiry', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-12-03T10:00:00Z'));

        await read();
        vi.setSystemTime(new Date('2026-12-03T10:05:00Z'));
        await post();
        expect(exchangeCalls()).toHaveLength(1);
        expect((apiCalls()[0][1] as { authToken?: string }).authToken).toBe(
            'ew_rly_1_for_session-a',
        );
        expect(mutationOf().authToken).toBe('ew_rly_1_for_session-a');

        // 20 s before expiry is inside the 30 s refresh margin.
        vi.setSystemTime(new Date('2026-12-03T10:09:40Z'));
        await post();
        expect(exchangeCalls()).toHaveLength(2);
        expect(mutationOf(1).authToken).toBe('ew_rly_2_for_session-a');
    });

    it('shares one exchange between overlapping tool calls of one session', async () => {
        await Promise.all([read(), read(), post()]);
        expect(exchangeCalls()).toHaveLength(1);
    });

    it('never hands one person’s token to another session', async () => {
        await post();
        session = 'session-b';
        await post();
        session = 'session-a';
        await post();

        expect(exchangeCalls()).toHaveLength(2);
        expect(mutationOf(0).authToken).toBe('ew_rly_1_for_session-a');
        expect(mutationOf(1).authToken).toBe('ew_rly_2_for_session-b');
        expect(mutationOf(2).authToken).toBe('ew_rly_1_for_session-a');
    });

    it('falls back to the session and the marker on 404 (switch off), and stops asking for a while', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-12-03T10:00:00Z'));
        exchange = () => new ApiResponseError('Cannot POST /api/auth/relay-token', 404);

        await expect(post()).resolves.toEqual({ success: true, data: { ok: true } });
        await read();

        expect(exchangeCalls()).toHaveLength(1);
        // Exactly today's call: the marker and no credential override.
        expect(mutationOf().headers).toEqual({ 'x-ever-works-relay': 'assistant' });
        expect('authToken' in mutationOf()).toBe(false);
        const options = apiCalls()[0][1] as Record<string, unknown>;
        expect(options.headers).toEqual({ 'x-ever-works-relay': 'assistant' });
        expect('authToken' in options).toBe(false);

        // Switched on later: noticed once the back-off has passed.
        exchange = () => ({ token: 'ew_rly_late', expiresIn: 600 });
        vi.setSystemTime(new Date('2026-12-03T10:06:00Z'));
        await post();
        expect(mutationOf(1).authToken).toBe('ew_rly_late');
    });

    it.each([
        ['a 503', () => new ApiResponseError('down', 503)],
        // What Node's fetch throws when the API cannot be reached.
        ['a network error', () => new TypeError('fetch failed')],
        ['a 200 with no token', () => ({ items: [] })],
        ['a 200 with a token that is not a relay token', () => ({ token: 'abc', expiresIn: 600 })],
    ])('falls back to the session and the marker on %s', async (_name, answer) => {
        exchange = answer;
        await expect(post()).resolves.toEqual({ success: true, data: { ok: true } });
        expect('authToken' in mutationOf()).toBe(false);
        expect(mutationOf().headers).toEqual({ 'x-ever-works-relay': 'assistant' });
    });

    it('does not let one person’s refusal (403) push another off the relay token', async () => {
        session = 'session-bad';
        exchange = () => new ApiResponseError('forbidden', 403);
        await post();
        expect('authToken' in mutationOf(0)).toBe(false);

        session = 'session-good';
        exchange = () => ({ token: 'ew_rly_ok', expiresIn: 600 });
        await post();
        expect(mutationOf(1).authToken).toBe('ew_rly_ok');
    });

    it('does not let one request’s own failure (a bad workspace header) push others off the token', async () => {
        session = 'session-bad';
        exchange = () => new Error('Invalid workspace scope');
        await post();
        expect('authToken' in mutationOf(0)).toBe(false);

        session = 'session-good';
        exchange = () => ({ token: 'ew_rly_ok', expiresIn: 600 });
        await post();
        expect(mutationOf(1).authToken).toBe('ew_rly_ok');
    });

    it('keeps using a cached token while another session’s failure backs the exchange off', async () => {
        await post(); // token cached for session-a
        session = 'session-b';
        exchange = () => new ApiResponseError('down', 503);
        await post();
        session = 'session-a';
        await post();

        expect(mutationOf(0).authToken).toBe('ew_rly_1_for_session-a');
        expect('authToken' in mutationOf(1)).toBe(false);
        expect(mutationOf(2).authToken).toBe('ew_rly_1_for_session-a');
    });

    it('does not exchange for a signed-out request', async () => {
        session = undefined;
        await post();
        expect(exchangeCalls()).toHaveLength(0);
        expect('authToken' in mutationOf()).toBe(false);
    });

    it('retries once with the session when the API refuses the token (401)', async () => {
        serverMutation.mockImplementation(async (...args: unknown[]) => {
            if ((args[0] as { authToken?: string }).authToken) {
                throw new ApiResponseError('Unauthorized', 401);
            }
            return { ok: true };
        });

        await expect(post()).resolves.toEqual({ success: true, data: { ok: true } });
        expect(serverMutation).toHaveBeenCalledTimes(2);
        expect(mutationOf(0).authToken).toBe('ew_rly_1_for_session-a');
        expect('authToken' in mutationOf(1)).toBe(false);
        expect(mutationOf(1).headers).toEqual({ 'x-ever-works-relay': 'assistant' });

        await post(); // the refused token was forgotten, so it is asked for again
        expect(exchangeCalls()).toHaveLength(2);
    });

    it('still reports a 401 that came back for the plain session, without a retry', async () => {
        exchange = () => new ApiResponseError('Cannot POST', 404);
        serverMutation.mockImplementation(async () => {
            throw new ApiResponseError('Unauthorized', 401, 'unauthorized');
        });
        await expect(post()).resolves.toEqual({
            success: false,
            status: 401,
            error: 'Unauthorized',
            code: 'unauthorized',
        });
        expect(serverMutation).toHaveBeenCalledTimes(1);
    });

    it('never logs a token or a session', async () => {
        const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
        const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        exchange = () => new ApiResponseError('Cannot POST', 404);
        await post();
        await post();
        expect(debug).toHaveBeenCalledTimes(1); // once, however often the fallback is taken
        for (const call of [...debug.mock.calls, ...log.mock.calls]) {
            expect(String(call[0])).not.toContain('session-a');
        }
    });
});
