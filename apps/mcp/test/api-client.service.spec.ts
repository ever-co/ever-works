import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Logger } from '@nestjs/common';
import { ApiClientService, MCP_RELAY_HEADER, MCP_RELAY_HEADER_VALUE } from '../src/api-client/api-client.service.js';
import { ApiError } from '../src/api-client/api-error.js';
import { McpConfigService } from '../src/config/mcp-config.service.js';
import { CallerContextService } from '../src/context/caller-context.service.js';

describe('ApiClientService', () => {
	let service: ApiClientService;
	let fetchSpy: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		const config = {
			apiUrl: 'http://localhost:3100/api',
			apiKey: 'ew_test_key',
			httpPort: 3200,
			transport: 'stdio'
		} as McpConfigService;

		// No caller-context frame is open here, which is exactly the stdio
		// transport's situation: no HTTP request, no per-user JWT, so the
		// shared key remains the credential. `sends correct headers` below
		// pins that fallback.
		service = new ApiClientService(config, new CallerContextService());
		fetchSpy = vi.fn();
		globalThis.fetch = fetchSpy;
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	function mockResponse(data: unknown, status = 200) {
		fetchSpy.mockResolvedValueOnce({
			ok: status >= 200 && status < 300,
			status,
			statusText: status === 200 ? 'OK' : 'Error',
			headers: new Headers({ 'content-type': 'application/json' }),
			json: () => Promise.resolve(data)
		});
	}

	it('sends correct headers', async () => {
		mockResponse({ id: '1' });
		await service.request('GET', '/works');
		expect(fetchSpy).toHaveBeenCalledWith(
			'http://localhost:3100/api/works',
			expect.objectContaining({
				headers: {
					'Content-Type': 'application/json',
					'x-ever-works-relay': 'mcp',
					'x-api-key': 'ew_test_key'
				}
			})
		);
	});

	describe('relay marker (an MCP client must not answer a parked owner question)', () => {
		const headersOfLastCall = () =>
			fetchSpy.mock.calls[fetchSpy.mock.calls.length - 1][1].headers as Record<string, string>;

		function build(caller: CallerContextService, apiKey: string | null) {
			return new ApiClientService(
				{
					apiUrl: 'http://localhost:3100/api',
					apiKey,
					httpPort: 3200,
					transport: 'http'
				} as unknown as McpConfigService,
				caller
			);
		}

		it('marks the shared-key path', async () => {
			mockResponse({ id: '1' });
			await service.request('GET', '/works');
			expect(MCP_RELAY_HEADER).toBe('x-ever-works-relay');
			expect(headersOfLastCall()[MCP_RELAY_HEADER]).toBe(MCP_RELAY_HEADER_VALUE);
		});

		it('marks the per-user-JWT path, which carries the person’s own session JWT', async () => {
			const caller = new CallerContextService();
			const jwtService = build(caller, null);
			// The relay-token exchange is asked first (slice b); this API has it switched off (404),
			// so the call falls back to the session JWT — today's behaviour.
			mockResponse({ message: 'Cannot POST /api/auth/relay-token' }, 404);
			mockResponse({ id: '1' });
			await caller.run(async () => {
				caller.setCallerJwt('person-session-jwt');
				await jwtService.request('POST', '/tasks/t1/chat', { body: 'answer' });
			});
			const headers = headersOfLastCall();
			expect(headers['Authorization']).toBe('Bearer person-session-jwt');
			// Literals, not the imported constants: the API reads exactly this header and value,
			// and a missing export must not make the check pass as `undefined === undefined`.
			expect(headers['x-ever-works-relay']).toBe('mcp');
			expect(headers[MCP_RELAY_HEADER]).toBe(MCP_RELAY_HEADER_VALUE);
		});
	});

	/**
	 * AI-relay credential, slice (b): in per-user-JWT mode the caller's session JWT is exchanged
	 * for a short-lived `mcp` relay token, which is what goes upstream. The API double below
	 * stands in for `POST /api/auth/relay-token` and for any other route.
	 */
	describe('relay token (per-user-JWT mode, slice b)', () => {
		const API = 'http://localhost:3100/api';
		const EXCHANGE = `${API}/auth/relay-token`;

		interface Seen {
			url: string;
			method: string;
			headers: Record<string, string>;
			body: string | undefined;
		}

		let seen: Seen[];
		let minted: number;
		/** What the exchange route answers; a function so a test can vary it per call. */
		let exchangeAnswer: (jwt: string) => { status: number; body?: unknown } | Error;
		/** What every other route answers, given the Authorization header it received. */
		let upstreamAnswer: (authorization: string | undefined) => { status: number; body: unknown };
		let ttlSeconds: number;

		function response(status: number, body: unknown) {
			return {
				ok: status >= 200 && status < 300,
				status,
				statusText: status === 200 ? 'OK' : 'Error',
				headers: new Headers({ 'content-type': 'application/json' }),
				json: () => Promise.resolve(body)
			};
		}

		beforeEach(() => {
			seen = [];
			minted = 0;
			ttlSeconds = 600;
			upstreamAnswer = () => ({ status: 200, body: { ok: true } });
			exchangeAnswer = (jwt) => {
				minted += 1;
				return {
					status: 200,
					body: {
						token: `ew_rly_minted-${minted}-for-${jwt}`,
						tokenType: 'Bearer',
						relay: 'mcp',
						expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
						expiresIn: ttlSeconds
					}
				};
			};
			fetchSpy.mockImplementation(async (url: string, init: RequestInit) => {
				const headers = init.headers as Record<string, string>;
				seen.push({
					url,
					method: String(init.method),
					headers,
					body: typeof init.body === 'string' ? init.body : undefined
				});
				if (url === EXCHANGE) {
					// Yield, so two overlapping callers really do interleave inside the exchange.
					await new Promise((resolve) => setImmediate(resolve));
					const answer = exchangeAnswer(String(headers['Authorization']).replace('Bearer ', ''));
					if (answer instanceof Error) throw answer;
					return response(answer.status, answer.body ?? {});
				}
				const answer = upstreamAnswer(headers['Authorization']);
				return response(answer.status, answer.body);
			});
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		function build(caller: CallerContextService, apiKey: string | null = null) {
			return new ApiClientService(
				{ apiUrl: API, apiKey, httpPort: 3200, transport: 'http' } as unknown as McpConfigService,
				caller
			);
		}

		/** One tool call as the person holding `jwt`: its own caller-context frame, as in production. */
		function callAs(caller: CallerContextService, client: ApiClientService, jwt: string, path = '/tasks') {
			return caller.run(async () => {
				caller.setCallerJwt(jwt);
				return client.request('GET', path);
			});
		}

		const upstreamCalls = () => seen.filter((call) => call.url !== EXCHANGE);
		const exchangeCalls = () => seen.filter((call) => call.url === EXCHANGE);

		it('exchanges the session JWT for an mcp token and sends the token upstream, marker kept', async () => {
			const caller = new CallerContextService();
			await callAs(caller, build(caller), 'session-a');

			expect(exchangeCalls()).toHaveLength(1);
			const exchange = exchangeCalls()[0];
			expect(exchange.method).toBe('POST');
			expect(JSON.parse(exchange.body as string)).toEqual({ relay: 'mcp' });
			expect(exchange.headers['Authorization']).toBe('Bearer session-a');
			// The API refuses to mint for a request that says an AI relay made it.
			expect(exchange.headers['x-ever-works-relay']).toBeUndefined();

			const [call] = upstreamCalls();
			expect(call.headers['Authorization']).toBe('Bearer ew_rly_minted-1-for-session-a');
			expect(call.headers['x-ever-works-relay']).toBe('mcp');
			expect(call.headers['x-api-key']).toBeUndefined();
			// The session JWT itself no longer goes upstream.
			expect(Object.values(call.headers)).not.toContain('Bearer session-a');
		});

		it('keeps overlapping callers apart: each upstream call carries the token minted for its own session', async () => {
			const caller = new CallerContextService();
			const client = build(caller);
			await Promise.all([
				callAs(caller, client, 'session-a', '/tasks/a'),
				callAs(caller, client, 'session-b', '/tasks/b'),
				callAs(caller, client, 'session-a', '/tasks/a2')
			]);

			const byPath = (suffix: string) => upstreamCalls().find((call) => call.url.endsWith(suffix))!;
			const tokenOf = (call: Seen) => call.headers['Authorization'];
			expect(tokenOf(byPath('/tasks/a'))).toContain('for-session-a');
			expect(tokenOf(byPath('/tasks/a2'))).toContain('for-session-a');
			expect(tokenOf(byPath('/tasks/b'))).toContain('for-session-b');
			expect(tokenOf(byPath('/tasks/b'))).not.toContain('session-a');
			// Two sessions, so two exchanges: the overlapping calls of caller A share one.
			expect(
				exchangeCalls()
					.map((call) => call.headers['Authorization'])
					.sort()
			).toEqual(['Bearer session-a', 'Bearer session-b']);
			expect(tokenOf(byPath('/tasks/a'))).toBe(tokenOf(byPath('/tasks/a2')));
		});

		it('reuses a caller’s token until shortly before it expires, then exchanges again', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			vi.setSystemTime(new Date('2026-12-03T10:00:00Z'));
			const caller = new CallerContextService();
			const client = build(caller);

			await callAs(caller, client, 'session-a');
			vi.setSystemTime(new Date('2026-12-03T10:05:00Z')); // 5 min of 10
			await callAs(caller, client, 'session-a');
			expect(exchangeCalls()).toHaveLength(1);
			expect(upstreamCalls().map((c) => c.headers['Authorization'])).toEqual([
				'Bearer ew_rly_minted-1-for-session-a',
				'Bearer ew_rly_minted-1-for-session-a'
			]);

			// 20 s before expiry is inside the 30 s refresh margin.
			vi.setSystemTime(new Date('2026-12-03T10:09:40Z'));
			await callAs(caller, client, 'session-a');
			expect(exchangeCalls()).toHaveLength(2);
			expect(upstreamCalls()[2].headers['Authorization']).toBe('Bearer ew_rly_minted-2-for-session-a');
		});

		it('never reuses one caller’s token for another session', async () => {
			const caller = new CallerContextService();
			const client = build(caller);
			await callAs(caller, client, 'session-a');
			await callAs(caller, client, 'session-b');
			expect(exchangeCalls()).toHaveLength(2);
			expect(upstreamCalls()[1].headers['Authorization']).toBe('Bearer ew_rly_minted-2-for-session-b');
		});

		it('falls back to the session JWT and the marker on 404 (switch off), and stops asking for a while', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			vi.setSystemTime(new Date('2026-12-03T10:00:00Z'));
			exchangeAnswer = () => ({ status: 404, body: { message: 'Cannot POST /api/auth/relay-token' } });
			const caller = new CallerContextService();
			const client = build(caller);

			await callAs(caller, client, 'session-a');
			await callAs(caller, client, 'session-b');

			expect(exchangeCalls()).toHaveLength(1);
			for (const [i, jwt] of ['session-a', 'session-b'].entries()) {
				expect(upstreamCalls()[i].headers['Authorization']).toBe(`Bearer ${jwt}`);
				expect(upstreamCalls()[i].headers['x-ever-works-relay']).toBe('mcp');
			}

			// Switched on later: it is noticed once the back-off has passed.
			exchangeAnswer = (jwt) => ({
				status: 200,
				body: { token: `ew_rly_late-${jwt}`, expiresAt: new Date(Date.now() + 600_000).toISOString() }
			});
			vi.setSystemTime(new Date('2026-12-03T10:06:00Z'));
			await callAs(caller, client, 'session-a');
			expect(upstreamCalls()[2].headers['Authorization']).toBe('Bearer ew_rly_late-session-a');
		});

		it.each([
			['a 503', () => ({ status: 503, body: { message: 'no secret' } })],
			['a network error', () => new Error('ECONNREFUSED')],
			['a 200 with no token in it', () => ({ status: 200, body: { items: [] } })],
			[
				'a 200 with a token that is not a relay token',
				() => ({ status: 200, body: { token: 'abc', expiresIn: 600 } })
			]
		] as const)('falls back to the session JWT and the marker on %s', async (_name, answer) => {
			exchangeAnswer = answer;
			const caller = new CallerContextService();
			await callAs(caller, build(caller), 'session-a');
			expect(upstreamCalls()[0].headers['Authorization']).toBe('Bearer session-a');
			expect(upstreamCalls()[0].headers['x-ever-works-relay']).toBe('mcp');
		});

		it('does not let one caller’s refusal (403) push another caller off the relay token', async () => {
			exchangeAnswer = (jwt) =>
				jwt === 'session-bad'
					? { status: 403, body: { message: 'forbidden' } }
					: { status: 200, body: { token: `ew_rly_ok-${jwt}`, expiresIn: 600 } };
			const caller = new CallerContextService();
			const client = build(caller);

			await callAs(caller, client, 'session-bad');
			await callAs(caller, client, 'session-good');

			expect(upstreamCalls()[0].headers['Authorization']).toBe('Bearer session-bad');
			expect(upstreamCalls()[1].headers['Authorization']).toBe('Bearer ew_rly_ok-session-good');
		});

		it.each([
			['a fleet-run token', 'ew_run_0123456789abcdef'],
			['a personal API key', 'ew_live_0123456789abcdef'],
			['an integration key', 'ew_int_0123456789abcdef'],
			['a relay token', 'ew_rly_payload.signature']
		])('never asks to exchange %s, which is not a session', async (_name, credential) => {
			const caller = new CallerContextService();
			const client = build(caller);
			await callAs(caller, client, credential);
			await callAs(caller, client, credential);
			expect(exchangeCalls()).toHaveLength(0);
			expect(upstreamCalls().map((c) => c.headers['Authorization'])).toEqual([
				`Bearer ${credential}`,
				`Bearer ${credential}`
			]);
			expect(upstreamCalls().every((c) => c.headers['x-ever-works-relay'] === 'mcp')).toBe(true);
		});

		it('remembers a refused exchange for that caller only: no refused round trip per call', async () => {
			exchangeAnswer = (jwt) =>
				jwt === 'session-bad'
					? { status: 401, body: { message: 'Unauthorized' } }
					: { status: 200, body: { token: `ew_rly_ok-${jwt}`, expiresIn: 600 } };
			const caller = new CallerContextService();
			const client = build(caller);

			for (let i = 0; i < 5; i++) await callAs(caller, client, 'session-bad');
			await callAs(caller, client, 'session-good');

			expect(exchangeCalls().map((c) => c.headers['Authorization'])).toEqual([
				'Bearer session-bad',
				'Bearer session-good'
			]);
			expect(upstreamCalls().at(-1)!.headers['Authorization']).toBe('Bearer ew_rly_ok-session-good');
		});

		it('keeps using a cached token while another caller’s exchange failure backs the exchange off', async () => {
			const caller = new CallerContextService();
			const client = build(caller);
			await callAs(caller, client, 'session-a'); // token cached for A
			exchangeAnswer = () => ({ status: 503, body: { message: 'audit row could not be written' } });
			await callAs(caller, client, 'session-b'); // B's exchange fails: 30 s back-off
			await callAs(caller, client, 'session-a');

			expect(upstreamCalls().map((c) => c.headers['Authorization'])).toEqual([
				'Bearer ew_rly_minted-1-for-session-a',
				'Bearer session-b',
				'Bearer ew_rly_minted-1-for-session-a'
			]);
		});

		it('retries once with the session when the API refuses the token (401), and asks again next call', async () => {
			upstreamAnswer = (authorization) =>
				authorization?.startsWith('Bearer ew_rly_')
					? { status: 401, body: { message: 'Unauthorized' } }
					: { status: 200, body: { ok: true } };
			const caller = new CallerContextService();
			const client = build(caller);

			await expect(callAs(caller, client, 'session-a')).resolves.toEqual({ ok: true });
			expect(upstreamCalls().map((c) => c.headers['Authorization'])).toEqual([
				'Bearer ew_rly_minted-1-for-session-a',
				'Bearer session-a'
			]);
			expect(upstreamCalls().every((c) => c.headers['x-ever-works-relay'] === 'mcp')).toBe(true);

			await callAs(caller, client, 'session-a');
			expect(exchangeCalls()).toHaveLength(2); // the refused token was forgotten
		});

		it('does not retry a 401 that came back for the plain session', async () => {
			exchangeAnswer = () => ({ status: 404 });
			upstreamAnswer = () => ({ status: 401, body: { message: 'Unauthorized' } });
			const caller = new CallerContextService();
			await expect(callAs(caller, build(caller), 'session-a')).rejects.toThrow(ApiError);
			expect(upstreamCalls()).toHaveLength(1);
		});

		it('exchanges nothing without a caller JWT: the shared key path is unchanged', async () => {
			const caller = new CallerContextService();
			await build(caller, 'ew_shared_key').request('GET', '/tasks');
			expect(exchangeCalls()).toHaveLength(0);
			expect(upstreamCalls()[0].headers).toEqual({
				'Content-Type': 'application/json',
				'x-ever-works-relay': 'mcp',
				'x-api-key': 'ew_shared_key'
			});
		});

		it('logs the fallback once, at debug, and never a credential', async () => {
			const debug = vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
			exchangeAnswer = () => ({ status: 404 });
			const caller = new CallerContextService();
			const client = build(caller);
			await callAs(caller, client, 'session-secret-jwt');
			await callAs(caller, client, 'session-secret-jwt');
			expect(debug).toHaveBeenCalledTimes(1);
			expect(String(debug.mock.calls[0][0])).not.toContain('session-secret-jwt');
			debug.mockRestore();
		});
	});

	describe('Organization scope (EVER_WORKS_SCOPE_SLUG)', () => {
		it('sends no x-scope-slug header when no scope is configured (personal scope)', async () => {
			mockResponse({ id: '1' });
			await service.request('GET', '/fleet/agents/a1/node-affinity');
			const headers = fetchSpy.mock.calls[0][1].headers as Record<string, string>;
			expect(headers['x-scope-slug']).toBeUndefined();
		});

		it('forwards the configured Organization slug as x-scope-slug on every call', async () => {
			const scoped = new ApiClientService(
				{
					apiUrl: 'http://localhost:3100/api',
					apiKey: 'ew_test_key',
					httpPort: 3200,
					transport: 'stdio',
					scopeSlug: 'ever'
				} as McpConfigService,
				new CallerContextService()
			);
			mockResponse({ agentId: 'a1', nodeId: 'n1' });
			await scoped.request('PUT', '/fleet/agents/a1/node-affinity', { nodeId: 'n1' });
			expect(fetchSpy).toHaveBeenCalledWith(
				'http://localhost:3100/api/fleet/agents/a1/node-affinity',
				expect.objectContaining({
					headers: {
						'Content-Type': 'application/json',
						'x-ever-works-relay': 'mcp',
						'x-api-key': 'ew_test_key',
						'x-scope-slug': 'ever'
					}
				})
			);
		});
	});

	it('parses JSON responses', async () => {
		mockResponse({ id: '1', name: 'Test' });
		const result = await service.request('GET', '/works/1');
		expect(result).toEqual({ id: '1', name: 'Test' });
	});

	it('throws ApiError on non-OK status', async () => {
		mockResponse({ message: 'Not Found' }, 404);
		await expect(service.request('GET', '/works/missing')).rejects.toThrow(ApiError);
	});

	it('strips sensitive fields from responses', async () => {
		mockResponse({
			id: '1',
			name: 'Test',
			user: {
				id: 'u1',
				email: 'test@example.com',
				password: '$2b$10$hash',
				lastLoginIp: '127.0.0.1'
			}
		});
		const result = await service.request<Record<string, unknown>>('GET', '/works/1');
		const user = result.user as Record<string, unknown>;
		expect(user.password).toBeUndefined();
		expect(user.lastLoginIp).toBeUndefined();
		expect(user.email).toBe('test@example.com');
	});

	it('includes AbortSignal.timeout in requests', async () => {
		mockResponse({ id: '1' });
		await service.request('GET', '/works');
		const callArgs = fetchSpy.mock.calls[0];
		expect(callArgs[1].signal).toBeDefined();
	});

	it('sends body for POST requests', async () => {
		mockResponse({ id: '1' });
		await service.request('POST', '/works', { name: 'New Dir' });
		const callArgs = fetchSpy.mock.calls[0];
		expect(callArgs[1].method).toBe('POST');
		expect(callArgs[1].body).toBe(JSON.stringify({ name: 'New Dir' }));
	});
});
