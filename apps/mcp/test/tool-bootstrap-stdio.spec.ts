import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { INestApplicationContext } from '@nestjs/common';
import { McpRegistryService } from '@rekog/mcp-nest';
import { expectedWhitelistToolNames, writeWhitelistOpenApiSpec } from './helpers/whitelist-spec.js';

/**
 * The stdio transport must register the whitelisted API tools at startup too.
 * It runs `NestFactory.createApplicationContext(AppModule)` (no HTTP server),
 * and the same request-scoped `ApiClientService` stopped
 * `onApplicationBootstrap` from running there as well.
 */
describe('whitelisted API tools are registered at startup (stdio transport)', () => {
	let app: INestApplicationContext;
	const registered: string[] = [];
	const savedEnv = { ...process.env };

	beforeAll(async () => {
		// `app.module.ts` reads MCP_TRANSPORT when the module is evaluated; the
		// stdio entrypoint (`main.stdio.ts`) sets it the same way.
		process.env.MCP_TRANSPORT = 'stdio';
		process.env.EVER_WORKS_MCP_AUTH_MODE = 'shared-key';
		process.env.EVER_WORKS_API_KEY = 'stdio-shared-key';
		process.env.EVER_WORKS_API_URL = 'http://127.0.0.1:1';
		process.env.EVER_WORKS_OPENAPI_SPEC_PATH = writeWhitelistOpenApiSpec();
		delete process.env.MCP_PRIVILEGED_TOOLS;
		delete process.env.NODE_ENV;

		// Record every tool handed to the registry, passing the call through.
		const original = McpRegistryService.prototype.registerTool;
		vi.spyOn(McpRegistryService.prototype, 'registerTool').mockImplementation(function (
			this: McpRegistryService,
			...args: Parameters<typeof original>
		) {
			registered.push((args[0] as { name: string }).name);
			return original.apply(this, args);
		});

		const { NestFactory } = await import('@nestjs/core');
		const { AppModule } = await import('../src/app.module.js');
		app = await NestFactory.createApplicationContext(AppModule, { logger: false });
	}, 120_000);

	afterAll(async () => {
		await app?.close();
		vi.restoreAllMocks();
		process.env = savedEnv;
	});

	it('registers every whitelisted tool when the application starts', () => {
		expect(registered).toContain('post_task_chat_message');
		const expected = [...new Set(expectedWhitelistToolNames())];
		for (const name of expected) {
			// Exactly once: a second registration would be a duplicate tool.
			expect(registered.filter((registeredName) => registeredName === name), name).toHaveLength(1);
		}
	});

	it('does not register the gate-answering verbs', () => {
		expect(registered).not.toContain('reply_inbox_item');
		expect(registered.filter((name) => /reply|approve|reject|resume/i.test(name))).toEqual([]);
	});

	it('resolves ApiClientService as a singleton', async () => {
		const { ApiClientService } = await import('../src/api-client/api-client.service.js');
		expect(app.get(ApiClientService, { strict: false })).toBe(app.get(ApiClientService, { strict: false }));
	});
});
