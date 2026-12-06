/**
 * Retired-model safety net, end to end through the real AiOperations,
 * LangChain and the OpenAI SDK: only the HTTP layer is mocked (global
 * `fetch`), with the error bodies OpenRouter sends
 * (`{ error: { code, message } }`, https://openrouter.ai/docs/api-reference/errors).
 *
 * The other spec file mocks AiOperations; this one must not, so the error a
 * test sees is the one the SDK really builds from the response.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ChatCompletionChunk, PluginContext } from '@ever-works/plugin';
import { OpenRouterPlugin } from '../openrouter.plugin';
import { configuredTierOf, isRetiredModelError } from '../retired-model';

const RETIRED = 'openai/gpt-5-nano';
const CODE_DEFAULT = 'openai/gpt-6.1-sol';
const CODE_SIMPLE = 'openai/gpt-6-luna';

type Reply = { status: number; body: unknown } | { sse: unknown[] };

/** `{ error: { code, message } }`, as OpenRouter answers a request error. */
const openRouterError = (status: number, message: string): Reply => ({
	status,
	body: { error: { code: status, message } }
});

const completion = (model: string, content = 'hello'): Reply => ({
	status: 200,
	body: {
		id: 'gen-1',
		object: 'chat.completion',
		created: 1,
		model,
		choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
		usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 }
	}
});

const streamOf = (model: string, parts: string[]): Reply => ({
	sse: parts.map((content, index) => ({
		id: 'gen-1',
		object: 'chat.completion.chunk',
		created: 1,
		model,
		choices: [
			{
				index: 0,
				delta: index === 0 ? { role: 'assistant', content } : { content },
				finish_reason: index === parts.length - 1 ? 'stop' : null
			}
		]
	}))
});

/** Answers each request with the next reply and records the model it asked for. */
function mockOpenRouter(...replies: Reply[]) {
	const models: string[] = [];
	const fetchMock = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
		const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { model?: string }) : {};
		models.push(String(body.model));
		const reply = replies.shift();
		if (!reply) throw new Error(`unexpected request #${models.length} (model ${body.model})`);
		if ('sse' in reply) {
			const text = reply.sse.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
			return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
		}
		return new Response(JSON.stringify(reply.body), {
			status: reply.status,
			headers: { 'content-type': 'application/json' }
		});
	});
	vi.stubGlobal('fetch', fetchMock);
	return { models, fetchMock };
}

const logger = { log: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
const context = (): PluginContext =>
	({ pluginId: 'openrouter', logger, getSettings: vi.fn().mockResolvedValue({}) }) as unknown as PluginContext;

/** Prod today: a Secret / saved row pins the retired id on the default tier. */
const PROD_SETTINGS = { apiKey: 'sk-or-test', defaultModel: RETIRED };

const ask = (plugin: OpenRouterPlugin, settings: Record<string, unknown>, model?: string) =>
	plugin.createChatCompletion({
		model: model ?? (settings.defaultModel as string | undefined),
		messages: [{ role: 'user', content: 'hi' }],
		settings
	});

describe('OpenRouterPlugin retired-model safety net', () => {
	let plugin: OpenRouterPlugin;

	beforeEach(async () => {
		vi.clearAllMocks();
		plugin = new OpenRouterPlugin();
		await plugin.onLoad(context());
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	describe('a retired configured model', () => {
		it('400 "is not a valid model ID": retries once on the code default and returns its answer', async () => {
			const { models } = mockOpenRouter(
				openRouterError(400, `${RETIRED} is not a valid model ID`),
				completion(CODE_DEFAULT, 'from the default')
			);

			const response = await ask(plugin, PROD_SETTINGS);

			expect(models).toEqual([RETIRED, CODE_DEFAULT]);
			expect(response.model).toBe(CODE_DEFAULT);
			expect(response.choices[0].message.content).toBe('from the default');
		});

		it('404 "No endpoints found for <id>": retries once on the code default', async () => {
			const { models } = mockOpenRouter(
				openRouterError(404, `No endpoints found for ${RETIRED}.`),
				completion(CODE_DEFAULT)
			);

			const response = await ask(plugin, PROD_SETTINGS);

			expect(models).toEqual([RETIRED, CODE_DEFAULT]);
			expect(response.model).toBe(CODE_DEFAULT);
		});

		it('logs one warning naming the configured and the fallback model, and no secret', async () => {
			mockOpenRouter(openRouterError(404, `No endpoints found for ${RETIRED}.`), completion(CODE_DEFAULT));

			await ask(plugin, PROD_SETTINGS);

			expect(logger.warn).toHaveBeenCalledTimes(1);
			const message = String(logger.warn.mock.calls[0][0]);
			expect(message).toContain(`"${RETIRED}"`);
			expect(message).toContain(`"${CODE_DEFAULT}"`);
			expect(message).toContain('defaultModel');
			expect(message).toContain('PLUGIN_OPENROUTER_DEFAULT_MODEL');
			expect(message).not.toContain(PROD_SETTINGS.apiKey);
		});

		it('falls back to the code default of the tier that configured the model (simpleModel → the simple default)', async () => {
			const settings = { apiKey: 'sk-or-test', defaultModel: CODE_DEFAULT, simpleModel: RETIRED };
			const { models } = mockOpenRouter(
				openRouterError(404, `No endpoints found for ${RETIRED}.`),
				completion(CODE_SIMPLE)
			);

			const response = await ask(plugin, settings, RETIRED);

			expect(models).toEqual([RETIRED, CODE_SIMPLE]);
			expect(response.model).toBe(CODE_SIMPLE);
		});

		it('retries only once: a failing fallback is thrown, with no third request', async () => {
			const { models } = mockOpenRouter(
				openRouterError(404, `No endpoints found for ${RETIRED}.`),
				openRouterError(404, `No endpoints found for ${CODE_DEFAULT}.`)
			);

			await expect(ask(plugin, PROD_SETTINGS)).rejects.toThrow(`No endpoints found for ${CODE_DEFAULT}`);
			expect(models).toEqual([RETIRED, CODE_DEFAULT]);
		});

		it('streams the fallback when the stream fails before its first chunk', async () => {
			const { models } = mockOpenRouter(
				openRouterError(404, `No endpoints found for ${RETIRED}.`),
				streamOf(CODE_DEFAULT, ['hel', 'lo'])
			);

			const chunks: ChatCompletionChunk[] = [];
			for await (const chunk of plugin.createStreamingChatCompletion({
				model: RETIRED,
				messages: [{ role: 'user', content: 'hi' }],
				settings: PROD_SETTINGS
			})) {
				chunks.push(chunk);
			}

			expect(models).toEqual([RETIRED, CODE_DEFAULT]);
			expect(chunks.map((c) => c.choices[0].delta.content ?? '').join('')).toBe('hello');
			expect(chunks.every((c) => c.model === CODE_DEFAULT)).toBe(true);
		});

		it('askJson retries once on the code default', async () => {
			const { models } = mockOpenRouter(
				openRouterError(400, `${RETIRED} is not a valid model ID`),
				// AiOperations' own jsonrepair attempt, on the same model, before the error leaves it.
				openRouterError(400, `${RETIRED} is not a valid model ID`),
				completion(CODE_DEFAULT, '{"ok":true}')
			);

			// No schema: BaseAiProvider asks for `z.object({})`, which any JSON object meets.
			const response = await plugin.askJson('Answer', { settings: PROD_SETTINGS });

			expect(models).toEqual([RETIRED, RETIRED, CODE_DEFAULT]);
			expect(logger.warn).toHaveBeenCalledTimes(1);
			expect(response.model).toBe(CODE_DEFAULT);
			expect(response.result).toEqual({});
		});
	});

	describe('no fallback', () => {
		it.each([
			['401 invalid key', openRouterError(401, 'No auth credentials found')],
			[
				'402 out of credits',
				openRouterError(402, 'Insufficient credits. Add more using https://openrouter.ai/credits')
			],
			[
				'403 moderation',
				openRouterError(403, `${RETIRED} requires moderation on OpenAI. Your input was flagged for "violence".`)
			],
			['400 content error', openRouterError(400, "This endpoint's maximum context length is 400000 tokens.")],
			[
				'404 data policy',
				openRouterError(404, 'No endpoints found matching your data policy (Free model publication).')
			],
			['404 tool use', openRouterError(404, 'No endpoints found that support tool use.')]
		])('%s: throws it after one request', async (_label, reply) => {
			const { models } = mockOpenRouter(reply);

			await expect(ask(plugin, PROD_SETTINGS)).rejects.toThrow();
			expect(models).toEqual([RETIRED]);
			expect(logger.warn).not.toHaveBeenCalled();
		});

		it('429 rate limit: thrown as it is, never swapped for another model', async () => {
			// Without a Retry-After header LangChain gives up on a 429 at once.
			const { models } = mockOpenRouter(openRouterError(429, `${RETIRED} is temporarily rate-limited upstream.`));

			await expect(ask(plugin, PROD_SETTINGS)).rejects.toThrow('rate-limited');
			expect(models.length).toBeGreaterThanOrEqual(1);
			expect(models.every((model) => model === RETIRED)).toBe(true);
			expect(logger.warn).not.toHaveBeenCalled();
		});

		it('the configured model IS the code default: one request, no retry loop', async () => {
			const settings = { apiKey: 'sk-or-test', defaultModel: CODE_DEFAULT };
			const { models } = mockOpenRouter(openRouterError(404, `No endpoints found for ${CODE_DEFAULT}.`));

			await expect(ask(plugin, settings)).rejects.toThrow(`No endpoints found for ${CODE_DEFAULT}`);
			expect(models).toEqual([CODE_DEFAULT]);
			expect(logger.warn).not.toHaveBeenCalled();
		});

		it('a model the caller named itself (no tier setting names it) is not swapped', async () => {
			const { models } = mockOpenRouter(openRouterError(400, 'totally/nonexistent is not a valid model ID'));

			await expect(ask(plugin, PROD_SETTINGS, 'totally/nonexistent')).rejects.toThrow('not a valid model ID');
			expect(models).toEqual(['totally/nonexistent']);
		});

		it('a :free model never falls back to a paid default', async () => {
			const free = 'google/gemma-4-31b-it:free';
			const { models } = mockOpenRouter(openRouterError(404, `No endpoints found for ${free}.`));

			await expect(ask(plugin, { apiKey: 'sk-or-test', defaultModel: free })).rejects.toThrow(
				'No endpoints found'
			);
			expect(models).toEqual([free]);
		});

		it('switched off (retiredModelFallback: false): throws after one request', async () => {
			const { models } = mockOpenRouter(openRouterError(404, `No endpoints found for ${RETIRED}.`));

			await expect(ask(plugin, { ...PROD_SETTINGS, retiredModelFallback: false })).rejects.toThrow(
				'No endpoints found'
			);
			expect(models).toEqual([RETIRED]);
		});

		it('a stream that already sent text is not replayed on another model', async () => {
			// The SDK raises an `error` event inside the stream after the first chunk.
			const { models } = mockOpenRouter({
				sse: [
					{
						id: 'gen-1',
						object: 'chat.completion.chunk',
						created: 1,
						model: RETIRED,
						choices: [{ index: 0, delta: { role: 'assistant', content: 'par' }, finish_reason: null }]
					},
					{ error: { code: 404, message: `No endpoints found for ${RETIRED}.` } }
				]
			});

			const chunks: ChatCompletionChunk[] = [];
			await expect(
				(async () => {
					for await (const chunk of plugin.createStreamingChatCompletion({
						model: RETIRED,
						messages: [{ role: 'user', content: 'hi' }],
						settings: PROD_SETTINGS
					})) {
						chunks.push(chunk);
					}
				})()
			).rejects.toThrow();
			expect(models).toEqual([RETIRED]);
			expect(chunks.length).toBeGreaterThan(0);
		});

		it('validateConnection still reports the retired model as failing (no fallback while validating)', async () => {
			const { models } = mockOpenRouter(openRouterError(404, `No endpoints found for ${RETIRED}.`));

			const result = await plugin.validateConnection(PROD_SETTINGS);

			expect(result.success).toBe(false);
			expect(models).toEqual([RETIRED]);
		});
	});
});

describe('isRetiredModelError', () => {
	/** The OpenAI SDK's error shape: `status`, the body's `error`, and `<status> <message>`. */
	const sdkError = (status: number, message: string) =>
		Object.assign(new Error(`${status} ${message}`), { status, error: { code: status, message } });

	it.each([
		[400, 'openai/gpt-5-nano is not a valid model ID'],
		[404, 'No endpoints found for openai/gpt-5-nano.'],
		[404, 'The model `openai/gpt-5-nano` does not exist'],
		[410, 'The model openai/gpt-5-nano has been deprecated']
	])('%i %s → true', (status, message) => {
		expect(isRetiredModelError(sdkError(status, message))).toBe(true);
	});

	it.each([
		[401, 'No auth credentials found'],
		[402, 'Insufficient credits'],
		[403, 'openai/gpt-5-nano is not a valid model ID'],
		[429, 'No endpoints found for openai/gpt-5-nano.'],
		[502, 'No endpoints found for openai/gpt-5-nano.'],
		[503, 'No endpoints found for openai/gpt-5-nano.'],
		[404, 'No endpoints found matching your data policy (Free model publication).'],
		[404, 'No endpoints found that support tool use.'],
		[404, 'No allowed providers are available for the selected model.'],
		[400, 'Input is too long for requested model.']
	])('%i %s → false', (status, message) => {
		expect(isRetiredModelError(sdkError(status, message))).toBe(false);
	});

	it('reads the status from the message when the error carries none, and follows `cause`', () => {
		expect(isRetiredModelError(new Error('404 No endpoints found for x/y.'))).toBe(true);
		expect(isRetiredModelError(new Error('wrapped', { cause: sdkError(400, 'x/y is not a valid model ID') }))).toBe(
			true
		);
		expect(isRetiredModelError(new Error('No endpoints found for x/y.'))).toBe(false);
		expect(isRetiredModelError('404 No endpoints found for x/y.')).toBe(false);
	});
});

describe('configuredTierOf', () => {
	const settings = { defaultModel: 'a', simpleModel: 'a', mediumModel: 'b', complexModel: 'c' };

	it('names the tier whose setting holds the model; the default tier first when several do', () => {
		expect(configuredTierOf('a', settings)).toBe('default');
		expect(configuredTierOf('b', settings)).toBe('medium');
		expect(configuredTierOf('c', settings)).toBe('complex');
		expect(configuredTierOf('z', settings)).toBeUndefined();
	});

	it("prefers the call's own complexity when that tier holds the model", () => {
		expect(configuredTierOf('a', settings, 'simple')).toBe('simple');
		expect(configuredTierOf('a', settings, 'complex')).toBe('default');
		expect(configuredTierOf('a', settings, 'bogus')).toBe('default');
	});
});
