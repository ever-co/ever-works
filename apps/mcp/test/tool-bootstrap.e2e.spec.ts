import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import {
	BUILT_IN_TOOLS,
	GATE_ANSWERING_TOOLS,
	expectedWhitelistToolNames,
	writeWhitelistOpenApiSpec
} from './helpers/whitelist-spec.js';

/**
 * Regression suite for "the hosted MCP server registers none of its
 * whitelisted API tools".
 *
 * The cause: `ApiClientService` was `Scope.REQUEST`, which made
 * `ToolRegistrationService` request-scoped, and Nest never runs
 * `onApplicationBootstrap` for request-scoped classes — so
 * `AppModule.onApplicationBootstrap()` never registered the tools and
 * `tools/list` served only the seven `@Tool()` built-ins.
 *
 * These tests boot the REAL `AppModule` over the REAL Streamable-HTTP
 * transport, against a spec that holds every whitelisted operation, and
 * check both halves of the fix: the tools are there, and a caller's identity
 * still reaches the upstream API per call.
 */

interface UpstreamCall {
	url: string;
	method: string;
	authorization: string | undefined;
	apiKeyHeader: string | undefined;
}

/** Stand-in for the API. Can hold responses open so two calls overlap. */
class Upstream {
	readonly calls: UpstreamCall[] = [];
	maxConcurrent = 0;
	private inFlight = 0;
	private gateSize = 0;
	private waiting: Array<() => void> = [];
	private server!: Server;

	async start(): Promise<string> {
		this.server = createServer((req, res) => {
			// The relay-token exchange (slice b) is asked before a per-user-JWT caller's first call.
			// Answer it as an API with the switch off does (404), outside the recorded tool calls, so
			// every call below goes up with the caller's own JWT, as before slice (b).
			if ((req.url ?? '').endsWith('/auth/relay-token')) {
				res.writeHead(404, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ message: 'Cannot POST /api/auth/relay-token' }));
				return;
			}
			this.calls.push({
				url: req.url ?? '',
				method: req.method ?? '',
				authorization: single(req.headers['authorization']),
				apiKeyHeader: single(req.headers['x-api-key'])
			});
			this.inFlight += 1;
			this.maxConcurrent = Math.max(this.maxConcurrent, this.inFlight);

			const finish = () => {
				this.inFlight -= 1;
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ ok: true }));
			};

			if (this.gateSize > 0) {
				this.waiting.push(finish);
				if (this.waiting.length >= this.gateSize) {
					const release = this.waiting;
					this.waiting = [];
					this.gateSize = 0;
					for (const fn of release) fn();
				}
				return;
			}
			finish();
		});
		await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
		return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
	}

	/** Hold the next `n` upstream requests until all `n` have arrived. */
	gateFor(n: number): void {
		this.gateSize = n;
		this.waiting = [];
		this.maxConcurrent = 0;
	}

	async stop(): Promise<void> {
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
	}
}

function single(value: string | string[] | undefined): string | undefined {
	return Array.isArray(value) ? value[0] : value;
}

async function rpc(baseUrl: string, method: string, params: Record<string, unknown>, jwt?: string) {
	const headers: Record<string, string> = {
		'Content-Type': 'application/json',
		Accept: 'application/json, text/event-stream'
	};
	if (jwt) headers['x-ever-works-jwt'] = jwt;
	const response = await fetch(`${baseUrl}/mcp`, {
		method: 'POST',
		headers,
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
	});
	return { status: response.status, body: await response.text() };
}

async function listToolNames(baseUrl: string, jwt: string): Promise<string[]> {
	const { status, body } = await rpc(baseUrl, 'tools/list', {}, jwt);
	expect(status).toBe(200);
	const parsed = JSON.parse(body) as { result?: { tools?: Array<{ name: string }> } };
	return (parsed.result?.tools ?? []).map((tool) => tool.name);
}

const TASK_A = '11111111-1111-4111-8111-111111111111';
const TASK_B = '22222222-2222-4222-8222-222222222222';
const JWT_A = 'caller-a-token-aaaaaaaaaaaaaaaa';
const JWT_B = 'caller-b-token-bbbbbbbbbbbbbbbb';

describe('whitelisted API tools are registered at startup (HTTP transport)', () => {
	let app: INestApplication;
	let baseUrl: string;
	let upstream: Upstream;
	const savedEnv = { ...process.env };

	beforeAll(async () => {
		upstream = new Upstream();
		const upstreamUrl = await upstream.start();

		// `app.module.ts` reads MCP_TRANSPORT when the module is evaluated.
		process.env.MCP_TRANSPORT = 'streamable-http';
		process.env.EVER_WORKS_MCP_AUTH_MODE = 'per-user-jwt';
		process.env.EVER_WORKS_API_URL = upstreamUrl;
		process.env.EVER_WORKS_OPENAPI_SPEC_PATH = writeWhitelistOpenApiSpec();
		delete process.env.EVER_WORKS_API_KEY;
		delete process.env.MCP_PRIVILEGED_TOOLS;
		delete process.env.NODE_ENV;

		const { NestFactory } = await import('@nestjs/core');
		const { AppModule } = await import('../src/app.module.js');
		app = await NestFactory.create(AppModule, { logger: false });
		await app.listen(0, '127.0.0.1');
		baseUrl = await app.getUrl();
	}, 120_000);

	afterAll(async () => {
		await app?.close();
		await upstream?.stop();
		process.env = savedEnv;
	});

	it('lists every whitelisted tool plus the built-ins, and nothing else', async () => {
		const names = await listToolNames(baseUrl, JWT_A);

		// The tool the review found missing.
		expect(names).toContain('post_task_chat_message');

		const expected = new Set<string>([...BUILT_IN_TOOLS, ...expectedWhitelistToolNames()]);
		expect([...names].sort()).toEqual([...expected].sort());
		// Exact count, so a duplicate registration cannot hide behind the set.
		expect(names).toHaveLength(expected.size);
	});

	it('keeps the gate-answering verbs out of the tool list', async () => {
		const names = await listToolNames(baseUrl, JWT_A);
		// Answering a human gate (the Inbox reply, an escalation's resolve, a
		// Goal's DoD approval) is a person's call, never a tool's. The whitelist
		// omits those verbs and must keep doing so.
		for (const name of GATE_ANSWERING_TOOLS) {
			expect(names, name).not.toContain(name);
		}
	});

	it('resolves ApiClientService as a singleton (request scope would skip bootstrap)', async () => {
		const { ApiClientService } = await import('../src/api-client/api-client.service.js');
		// `app.get` throws InvalidClassScopeException for a request-scoped provider.
		const first = app.get(ApiClientService, { strict: false });
		const second = app.get(ApiClientService, { strict: false });
		expect(first).toBe(second);
	});

	it('sends each of two overlapping callers upstream as themselves', async () => {
		const before = upstream.calls.length;
		upstream.gateFor(2);

		// Both upstream requests are held until both have arrived, so the two
		// tool calls are in flight together. A client that kept per-call state
		// in a shared field would send one caller's JWT for both.
		const [resA, resB] = await Promise.all([
			rpc(
				baseUrl,
				'tools/call',
				{ name: 'post_task_chat_message', arguments: { id: TASK_A, message: 'a' } },
				JWT_A
			),
			rpc(
				baseUrl,
				'tools/call',
				{ name: 'post_task_chat_message', arguments: { id: TASK_B, message: 'b' } },
				JWT_B
			)
		]);

		expect(resA.status).toBe(200);
		expect(resB.status).toBe(200);
		expect(resA.body).not.toContain('API Error');
		expect(resB.body).not.toContain('API Error');

		const calls = upstream.calls.slice(before);
		expect(calls).toHaveLength(2);
		expect(upstream.maxConcurrent).toBe(2);

		const callA = calls.find((call) => call.url.includes(TASK_A));
		const callB = calls.find((call) => call.url.includes(TASK_B));
		expect(callA, 'upstream call for caller A').toBeDefined();
		expect(callB, 'upstream call for caller B').toBeDefined();
		expect(callA!.method).toBe('POST');
		expect(callA!.url).toContain(`/tasks/${TASK_A}/chat`);
		expect(callA!.authorization).toBe(`Bearer ${JWT_A}`);
		expect(callB!.authorization).toBe(`Bearer ${JWT_B}`);
	});

	it('never falls back to a shared key for an HTTP caller', async () => {
		for (const call of upstream.calls) {
			expect(call.apiKeyHeader).toBeUndefined();
		}
	});
});
