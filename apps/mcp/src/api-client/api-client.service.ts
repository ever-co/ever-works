import { Injectable, Inject } from '@nestjs/common';
import { McpConfigService } from '../config/mcp-config.service.js';
import { CallerContextService } from '../context/caller-context.service.js';
import { ApiError } from './api-error.js';
import { RelayTokenExchange } from './relay-token-exchange.js';
import { sanitizeResponse } from './sanitize.js';

/** Same literals as `MCP_RELAY_HEADER` / `MCP_RELAY_HEADER_VALUE` in apps/api `machine-principal.ts`. */
export const MCP_RELAY_HEADER = 'x-ever-works-relay';
export const MCP_RELAY_HEADER_VALUE = 'mcp';

/**
 * H-21 — HTTP client that acts as the caller of the request in flight.
 *
 * A SINGLETON on purpose. It used to be `Scope.REQUEST`, and request scope
 * propagates to every consumer: `ToolRegistrationService` (and so the module
 * that registers the whitelisted API tools in `onApplicationBootstrap`)
 * became request-scoped too, and Nest never runs lifecycle hooks for
 * request-scoped classes — so none of the whitelisted tools were registered.
 * Per-caller identity does not need request scope: it travels in the
 * `AsyncLocalStorage` frame that `CallerContextMiddleware` opens per request,
 * and this class reads it again on EVERY call, so it keeps no per-caller
 * state of its own and two overlapping callers never see each other's JWT.
 *
 * Reads the per-user JWT (if any) for the request in flight and
 * forwards it to the upstream API. The shared `EVER_WORKS_API_KEY` is
 * still used as a fallback when the request didn't carry a JWT (`hybrid`
 * or `shared-key` modes) and by the stdio transport, which has no HTTP
 * request at all. In `per-user-jwt` mode the shared key is null on the
 * config, so it is never sent — only the caller's JWT — and cross-tenant
 * access via a leaked platform key stays impossible.
 *
 * The caller's identity arrives via `CallerContextService`
 * (`AsyncLocalStorage`), NOT via the injected `REQUEST`. See that
 * service for why: the MCP transport binds its own adapter wrapper to
 * the `REQUEST` token, so `httpRequest.__callerJwt` was always
 * `undefined` and every data tool 401'd.
 */
@Injectable()
export class ApiClientService {
	/**
	 * AI-relay credential, slice (b): per-user-JWT callers are exchanged for a short-lived `mcp`
	 * relay token when the API offers the exchange. Its cache is keyed by the session JWT the token
	 * came from (see `RelayTokenExchange`), so it holds no notion of "the current caller".
	 */
	private readonly relayTokens = new RelayTokenExchange(() => this.config.apiUrl, 'mcp');

	constructor(
		@Inject(McpConfigService) private readonly config: McpConfigService,
		@Inject(CallerContextService) private readonly callerContext: CallerContextService
	) {}

	async request<T>(method: string, path: string, body?: unknown): Promise<T> {
		const url = `${this.config.apiUrl}${path}`;

		// H-21: forward the per-user JWT if present, fall back to shared key.
		// In `per-user-jwt` mode the shared key is null on the config, so
		// we never send it even if a JWT is missing — the upstream will reject.
		// A missing caller identity must stay a rejection: silently upgrading
		// it to the shared platform key would turn an auth bug into a
		// privilege-escalation bug.
		const callerJwt = this.callerContext.getCallerJwt();

		// Slice (b): when the API's exchange is on, send a relay token minted from THIS caller's
		// session instead of the session itself. `null` (exchange off, failed, or no JWT) keeps
		// today's behaviour exactly. The shared-key and stdio paths never exchange anything.
		const relayToken = callerJwt ? await this.relayTokens.tokenFor(callerJwt) : null;

		let response = await this.send(method, url, body, callerJwt, relayToken);
		if (relayToken && callerJwt && response.status === 401) {
			// The API no longer accepts the token (its secret rotated, the switch went off, or it
			// expired between the cache check and the call). A 401 means nothing ran, so repeating
			// the call with the session, as before slice (b), is safe.
			this.relayTokens.forget(callerJwt);
			response = await this.send(method, url, body, callerJwt, null);
		}

		let data: unknown;
		const contentType = response.headers.get('content-type');
		if (contentType?.includes('application/json')) {
			data = await response.json();
		} else {
			data = await response.text();
		}

		if (!response.ok) {
			const message =
				data && typeof data === 'object' && 'message' in data
					? String((data as Record<string, unknown>).message)
					: `HTTP ${response.status} ${response.statusText}`;
			throw new ApiError(response.status, message, data);
		}

		return sanitizeResponse(data as T);
	}

	private send(
		method: string,
		url: string,
		body: unknown,
		callerJwt: string | null,
		relayToken: string | null
	): Promise<Response> {
		const headers: Record<string, string> = {
			'Content-Type': 'application/json',
			// Marks every upstream call as relayed by the MCP server. In per-user-JWT mode the
			// credential is the person's own session JWT, which the API otherwise cannot tell from
			// the web app, so this is what keeps an MCP client's agent from answering a parked
			// owner question through the Task chat. The API reads it as a restriction only
			// (apps/api `isMcpRelayedRequest`); the MCP client never builds these headers. It is
			// sent whichever credential follows, including a relay token (removed only in slice c).
			[MCP_RELAY_HEADER]: MCP_RELAY_HEADER_VALUE
		};

		if (callerJwt) {
			headers['Authorization'] = `Bearer ${relayToken ?? callerJwt}`;
		} else if (this.config.apiKey) {
			headers['x-api-key'] = this.config.apiKey;
		}

		// Organization scope selection. Every whitelisted path is unprefixed,
		// so this header is the only way an upstream call can run under an
		// Organization (the API resolves it exactly as it does for the web
		// client, then authorises the caller against it). Absent = personal.
		if (this.config.scopeSlug) {
			headers['x-scope-slug'] = this.config.scopeSlug;
		}

		const init: RequestInit = {
			method,
			headers,
			signal: AbortSignal.timeout(30_000)
		};

		if (body !== undefined) {
			init.body = JSON.stringify(body);
		}

		return fetch(url, init);
	}
}
