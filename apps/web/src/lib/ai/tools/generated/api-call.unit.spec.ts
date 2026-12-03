import { beforeEach, describe, expect, it, vi } from 'vitest';

const serverFetch = vi.fn(async (..._args: unknown[]) => ({ ok: true }));
const serverMutation = vi.fn(async (..._args: unknown[]) => ({ ok: true }));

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

import { ASSISTANT_RELAY_HEADER, ASSISTANT_RELAY_HEADER_VALUE, callApi } from './api-call';
import { ALL_OPERATIONS } from './registry.all';

/**
 * The in-app assistant acts with the person's own session. Its API calls carry a marker so the
 * API never lets one answer a fleet run's parked owner question (a human gate) on the person's
 * behalf — the same restriction the hosted MCP relay has.
 */
describe('callApi marks every assistant call', () => {
    beforeEach(() => {
        serverFetch.mockClear();
        serverMutation.mockClear();
    });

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
