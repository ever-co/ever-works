import 'server-only';
import { serverFetch, serverMutation, ApiResponseError } from '@/lib/api/server-api';
import { buildEndpoint, type EndpointInput, type HttpMethod } from './endpoint';
import { forgetAssistantRelayToken, getAssistantRelayToken } from './relay-token';

export type { HttpMethod };

export interface ApiCallInput extends EndpointInput {
    method: HttpMethod;
    body?: Record<string, unknown>;
}

export interface ApiCallResult {
    success: boolean;
    status?: number;
    data?: unknown;
    error?: string;
    code?: string;
}

/**
 * Marks every API call that goes through `callApi` (the generated tools and `reports.ts`).
 * Hand-written assistant tools that call `@/lib/api` or server actions directly do not carry it;
 * none of them posts to a Task chat, so keep it that way or route them here. The assistant acts
 * with the person's own session, which the API cannot otherwise tell from the person clicking in
 * the app — so this is what keeps a model there from answering a fleet run's parked owner question
 * (a human gate) through the Task chat. The API reads it as a restriction only (apps/api
 * `isAiRelayedRequest`); it never grants anything. Same literals as `MCP_RELAY_HEADER` /
 * `ASSISTANT_RELAY_HEADER_VALUE` in apps/api `machine-principal.ts`.
 */
export const ASSISTANT_RELAY_HEADER = 'x-ever-works-relay';
export const ASSISTANT_RELAY_HEADER_VALUE = 'assistant';

/**
 * Single entry point every generated chat tool routes through. Runs as the
 * logged-in user — `serverFetch` injects the JWT from the auth cookie, so the
 * API enforces ownership/scope exactly as it does for the UI. Errors are
 * normalised into a structured result the model can summarise gracefully
 * instead of throwing and aborting the tool loop.
 */
export async function callApi(input: ApiCallInput): Promise<ApiCallResult> {
    const endpoint = buildEndpoint(input);
    // The marker goes with every call, whichever credential follows (it is dropped only in slice c).
    const headers = { [ASSISTANT_RELAY_HEADER]: ASSISTANT_RELAY_HEADER_VALUE };

    // Slice (b) of the relay-credential design: when the API's exchange is on, send a relay token
    // minted from THIS request's session instead of the session itself. `null` (exchange off, failed,
    // no session) is today's call exactly: no `authToken` option, the session cookie as the credential.
    const relay = await getAssistantRelayToken();

    const send = async (authToken?: string): Promise<unknown> => {
        if (input.method === 'GET') {
            return serverFetch<unknown>(endpoint, {
                method: 'GET',
                headers,
                ...(authToken ? { authToken } : {}),
            });
        }
        return serverMutation<unknown>({
            endpoint,
            method: input.method,
            data: input.body ?? {},
            wrapInData: false,
            headers,
            ...(authToken ? { authToken } : {}),
        });
    };

    try {
        let data: unknown;
        try {
            data = await send(relay?.token);
        } catch (err) {
            // The API no longer accepts the token (its secret rotated, the switch went off, or it
            // expired between the cache check and the call). A 401 means nothing ran, so repeating
            // the call with the session, as before slice (b), is safe.
            if (relay && err instanceof ApiResponseError && err.statusCode === 401) {
                forgetAssistantRelayToken(relay.sessionKey);
                data = await send();
            } else {
                throw err;
            }
        }
        return { success: true, data };
    } catch (err) {
        if (err instanceof ApiResponseError) {
            return {
                success: false,
                status: err.statusCode,
                error: err.message,
                code: err.code,
            };
        }
        return {
            success: false,
            error: err instanceof Error ? err.message : 'Request failed',
        };
    }
}
