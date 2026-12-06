import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EVER_AI_FAILED_CODE, isEverAiUnavailableError, type PluginContext } from '@ever-works/plugin';
import { EVER_AI_DEFAULT_MODEL, EverAiPlugin, usageWithCredits } from '../ever-ai.plugin';
import {
	chunk,
	completion,
	eventStream,
	fakeService,
	refusal,
	streamed,
	USAGE,
	type FakeService
} from './fake-service';

/**
 * The plugin the AI facade calls: its requests go through the host's Ever AI
 * service only, what Ever Platform debited is reported as the cost, and every
 * refusal becomes an `EverAiUnavailableError` the facade answers with the
 * installation's own keys. Nothing reaches the network.
 */
const SCOPE = { userId: 'user-1', workId: 'work-1' };
const MESSAGES = [{ role: 'user' as const, content: 'Name three directories' }];

async function loaded(service?: FakeService): Promise<EverAiPlugin> {
	const plugin = new EverAiPlugin();
	await plugin.onLoad({
		pluginId: 'ever-ai',
		logger: { log: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
		services: service ? { everAi: service } : {}
	} as unknown as PluginContext);
	return plugin;
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error('expected a rejection');
}

describe('EverAiPlugin', () => {
	let network: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		network = vi.fn(async () => new Response('the network must not be used', { status: 599 }));
		vi.stubGlobal('fetch', network);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		expect(network).not.toHaveBeenCalled();
	});

	describe('a request Ever Platform answers', () => {
		it('createChatCompletion: the answer, and the credits debited as its cost', async () => {
			const service = fakeService(() => completion('Directories: A, B, C'));
			const plugin = await loaded(service);

			const response = await plugin.createChatCompletion({
				model: 'openai/gpt-6-luna',
				messages: MESSAGES,
				scope: SCOPE
			});

			expect(response.choices[0]?.message.content).toBe('Directories: A, B, C');
			expect(response.usage).toMatchObject({ costCents: USAGE.credits });
			expect(service.requests).toHaveLength(1);
			expect(service.requests[0]?.body).toMatchObject({ model: 'openai/gpt-6-luna' });
		});

		it('never sends a temperature the caller did not set; sends the one it set', async () => {
			const service = fakeService();
			const plugin = await loaded(service);
			await plugin.createChatCompletion({ messages: MESSAGES, scope: SCOPE });
			expect(service.requests[0]?.body).not.toHaveProperty('temperature');

			await plugin.createChatCompletion({ messages: MESSAGES, temperature: 0.3, scope: SCOPE });
			expect(service.requests[1]?.body.temperature).toBe(0.3);
		});

		it('never asks for more than 4096 tokens', async () => {
			const service = fakeService();
			const plugin = await loaded(service);
			await plugin.createChatCompletion({ messages: MESSAGES, maxTokens: 100_000, scope: SCOPE });
			expect(service.requests[0]?.body.max_tokens).toBeLessThanOrEqual(4096);
			expect(service.requests[0]?.body).not.toHaveProperty('max_completion_tokens');
		});

		it('the default model when the caller names none', async () => {
			const service = fakeService();
			await (await loaded(service)).createChatCompletion({ messages: MESSAGES, scope: SCOPE });
			expect(service.requests[0]?.body.model).toBe(EVER_AI_DEFAULT_MODEL);
		});

		it('createChatCompletion is sent as a stream and answered whole, with its cost', async () => {
			const service = fakeService(() => streamed(['Directories: ', 'A, B, C']));
			const plugin = await loaded(service);

			const response = await plugin.createChatCompletion({ messages: MESSAGES, scope: SCOPE });

			expect(service.requests[0]).toMatchObject({ stream: true, body: { stream: true } });
			expect(response.choices[0]?.message.content).toBe('Directories: A, B, C');
			expect(response.usage).toMatchObject({ costCents: USAGE.credits });
		});

		it('askJson is sent as a stream and its JSON read from the whole answer', async () => {
			const { z } = await import('zod');
			const service = fakeService(() => streamed(['{"title":', '"Directories"}']));
			const plugin = await loaded(service);

			const response = await plugin.askJson('Name the site', {
				schema: z.object({ title: z.string() }),
				scope: SCOPE
			});

			expect(service.requests[0]).toMatchObject({ stream: true, body: { stream: true } });
			expect(response.result).toEqual({ title: 'Directories' });
			expect(response.usage).toMatchObject({ costCents: USAGE.credits });
		});

		it('createStreamingChatCompletion: the text, then one last chunk with the usage and its cost', async () => {
			const service = fakeService(() => streamed(['Hel', 'lo']));
			const plugin = await loaded(service);
			let text = '';
			const usages: unknown[] = [];
			for await (const chunk of plugin.createStreamingChatCompletion({ messages: MESSAGES, scope: SCOPE })) {
				const content = chunk.choices[0]?.delta.content;
				if (typeof content === 'string') text += content;
				if (chunk.usage) usages.push(chunk.usage);
			}
			expect(text).toBe('Hello');
			expect(service.requests[0]).toMatchObject({
				stream: true,
				body: { stream_options: { include_usage: true } }
			});
			expect(usages[usages.length - 1]).toMatchObject({
				totalTokens: USAGE.total_tokens,
				costCents: USAGE.credits
			});
		});
	});

	describe('a request Ever Platform does not answer: the facade must use the own keys', () => {
		it.each([
			[402, 'credits_exhausted', 'credits_exhausted', true],
			[403, 'integration_disabled', 'not_consented', true],
			[404, 'module_disabled', 'not_offered', true],
			[503, 'overloaded', 'busy', true],
			[429, 'cooling_down', 'cooling_down', true],
			[400, 'unsupported_value', 'refused', false]
		] as const)('%i %s: EverAiUnavailableError(%s), asked once', async (status, code, reason, remembered) => {
			const service = fakeService(() => refusal(status, code));
			const plugin = await loaded(service);

			const error = await caught(plugin.createChatCompletion({ messages: MESSAGES, scope: SCOPE }));

			expect(isEverAiUnavailableError(error)).toBe(true);
			expect(error).toMatchObject({ reason, remembered });
			// No client retried it.
			expect(service.requests).toHaveLength(1);
			expect(service.refusals).toEqual(remembered ? [reason] : []);
		});

		it('a call Ever Platform started and debited (502 error.credits): EverAiFailedError, not the own keys', async () => {
			const service = fakeService(() => refusal(502, 'model_upstream', 7));
			const plugin = await loaded(service);

			const error = await caught(plugin.createChatCompletion({ messages: MESSAGES, scope: SCOPE }));

			expect(isEverAiUnavailableError(error)).toBe(false);
			expect(error).toMatchObject({ code: EVER_AI_FAILED_CODE, failure: 'model_upstream', credits: 7 });
			expect((error as Error).message).toContain('debited 7 credits');
			expect(service.requests).toHaveLength(1);
			expect(service.missed).toEqual([{ reason: 'refused', code: 'model_upstream', ownKeys: false, credits: 7 }]);
		});

		it('askJson debited and cut short: EverAiFailedError, not the own keys', async () => {
			const { z } = await import('zod');
			const service = fakeService(() =>
				eventStream([
					chunk({ role: 'assistant', content: '{"ti' }),
					{ error: { message: 'x', type: 'api_error', code: 'model_timeout', credits: 5 } }
				])
			);
			const plugin = await loaded(service);
			const error = await caught(
				plugin.askJson('Name the site', { schema: z.object({ title: z.string() }), scope: SCOPE })
			);
			expect(error).toMatchObject({ code: EVER_AI_FAILED_CODE, failure: 'model_timeout', credits: 5 });
		});

		it('a stream refused before its first chunk: EverAiUnavailableError', async () => {
			const service = fakeService(() => refusal(402, 'credits_exhausted'));
			const plugin = await loaded(service);
			const error = await caught(
				(async () => {
					for await (const _chunk of plugin.createStreamingChatCompletion({
						messages: MESSAGES,
						scope: SCOPE
					})) {
						// nothing comes
					}
				})()
			);
			expect(error).toMatchObject({ code: 'ever_ai_unavailable', reason: 'credits_exhausted' });
		});

		it('askJson refused: EverAiUnavailableError', async () => {
			const { z } = await import('zod');
			const service = fakeService(() => refusal(403, 'integration_disabled'));
			const plugin = await loaded(service);
			const error = await caught(
				plugin.askJson('Name the site', { schema: z.object({ title: z.string() }), scope: SCOPE })
			);
			expect(error).toMatchObject({ code: 'ever_ai_unavailable', reason: 'not_consented' });
		});

		it('not available now (the host remembers a refusal): refused before anything is sent', async () => {
			const service = fakeService();
			service.setStatus({ available: false, reason: 'credits_exhausted' });
			const plugin = await loaded(service);
			const error = await caught(plugin.createChatCompletion({ messages: MESSAGES, scope: SCOPE }));
			expect(error).toMatchObject({ code: 'ever_ai_unavailable', reason: 'credits_exhausted', remembered: true });
			expect(service.requests).toEqual([]);
			// Settings shows it as the last request the own keys answered.
			expect(service.missed).toEqual([{ reason: 'credits_exhausted', ownKeys: true }]);
		});

		it('no connection in this process: not connected, nothing sent', async () => {
			const plugin = await loaded(undefined);
			const error = await caught(plugin.createChatCompletion({ messages: MESSAGES, scope: SCOPE }));
			expect(error).toMatchObject({ code: 'ever_ai_unavailable', reason: 'not_connected' });
			expect(await plugin.isAvailable()).toBe(false);
		});
	});

	describe('what it says about itself', () => {
		it('available as the host says, and why not', async () => {
			const service = fakeService();
			const plugin = await loaded(service);
			expect(await plugin.isAvailable()).toBe(true);
			expect((await plugin.validateConnection()).success).toBe(true);

			service.setStatus({ available: false, reason: 'not_consented' });
			expect(await plugin.isAvailable()).toBe(false);
			const validation = await plugin.validateConnection();
			expect(validation.success).toBe(false);
			expect(validation.message).toContain('hosted chat completions');
			expect(validation.message).toContain('Your own AI keys are used instead.');
			expect((await plugin.healthCheck()).status).toBe('degraded');
		});

		it('every model is free here: Ever Platform debits its own credits', async () => {
			const plugin = await loaded(fakeService());
			const models = await plugin.listModels({ defaultModel: 'a/b', complexModel: 'c/d' });
			expect(models.map((model) => model.id)).toEqual([EVER_AI_DEFAULT_MODEL, 'a/b', 'c/d']);
			for (const model of models) {
				expect(model.inputCostPer1k).toBe(0);
				expect(model.outputCostPer1k).toBe(0);
				expect(model.capabilities.maxOutputTokens).toBe(4096);
				expect(model.capabilities.supportsVision).toBe(false);
			}
		});

		it('no key field and no temperature default in its settings', async () => {
			const plugin = await loaded(fakeService());
			const properties = (
				plugin.settingsSchema as unknown as { properties: Record<string, Record<string, unknown>> }
			).properties;
			expect(properties).not.toHaveProperty('apiKey');
			expect(properties.temperature).not.toHaveProperty('default');
		});
	});
});

describe('usageWithCredits', () => {
	it('the counted tokens with the credits Ever Platform reported as the cost in cents', () => {
		expect(
			usageWithCredits(
				{ promptTokens: 1, completionTokens: 2, totalTokens: 3 },
				{ promptTokens: 9, completionTokens: 9, totalTokens: 18, credits: 4 }
			)
		).toEqual({ usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3, costCents: 4 } });
	});

	it("Ever Platform's tokens when none were counted; no cost when none was stated", () => {
		expect(usageWithCredits(undefined, { promptTokens: 5, completionTokens: 1, totalTokens: 6 })).toEqual({
			usage: { promptTokens: 5, completionTokens: 1, totalTokens: 6 }
		});
		expect(usageWithCredits(undefined, null)).toEqual({});
	});
});
