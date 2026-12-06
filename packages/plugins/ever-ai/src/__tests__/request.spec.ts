import { describe, expect, it } from 'vitest';
import {
	EVER_AI_MAX_OUTPUT_TOKENS,
	EVER_AI_MAX_SCHEMA_BYTES,
	EVER_AI_MAX_SCHEMA_DEPTH,
	EVER_AI_MAX_STOP_BYTES,
	EVER_AI_MAX_STOP_SEQUENCES,
	EVER_AI_OMITTED_PART_TEXT,
	EVER_AI_REQUEST_FIELDS,
	prepareChatRequest
} from '../request';

/**
 * What is sent to Ever Platform: never a field it refuses, never over a bound.
 * Ever Platform answers such a request `400`, and Ever AI must never be why a
 * request fails, so the request is brought within bounds before it is sent.
 */
const MESSAGES = [{ role: 'user', content: 'Name three directories' }];

describe('prepareChatRequest — refused fields are never sent', () => {
	it.each([
		['seed', 42],
		['frequency_penalty', 0.5],
		['presence_penalty', -0.2],
		['logit_bias', { '50256': -100 }],
		['logprobs', true],
		['top_logprobs', 3],
		['reasoning_effort', 'high'],
		['reasoning', { effort: 'low' }],
		['functions', [{ name: 'f' }]],
		['function_call', 'auto'],
		['prediction', { type: 'content', content: 'x' }],
		['audio', { voice: 'alloy', format: 'mp3' }],
		['web_search_options', {}]
	])('%s is dropped, whatever its value', (field, value) => {
		const { body, adjusted } = prepareChatRequest({ model: 'm', messages: MESSAGES, [field]: value });
		expect(body).not.toHaveProperty(field);
		expect(adjusted).toContain(field);
	});

	it('top_p is never sent: 1 asks nothing, another value is named as changed', () => {
		const changed = prepareChatRequest({ messages: MESSAGES, top_p: 0.9 });
		expect(changed.body).not.toHaveProperty('top_p');
		expect(changed.adjusted).toEqual(['top_p']);
		const neutral = prepareChatRequest({ messages: MESSAGES, top_p: 1 });
		expect(neutral.body).not.toHaveProperty('top_p');
		expect(neutral.adjusted).toEqual([]);
	});

	it('parallel_tool_calls is never sent: false is named as changed, true asks nothing', () => {
		expect(prepareChatRequest({ messages: MESSAGES, parallel_tool_calls: false }).adjusted).toEqual([
			'parallel_tool_calls'
		]);
		const neutral = prepareChatRequest({ messages: MESSAGES, parallel_tool_calls: true });
		expect(neutral.body).not.toHaveProperty('parallel_tool_calls');
		expect(neutral.adjusted).toEqual([]);
	});

	it('n is never sent: one answer per request', () => {
		const { body, adjusted } = prepareChatRequest({ messages: MESSAGES, n: 3 });
		expect(body).not.toHaveProperty('n');
		expect(adjusted).toContain('n');
		expect(prepareChatRequest({ messages: MESSAGES, n: 1 }).adjusted).toEqual([]);
	});

	it('modalities, verbosity and a service tier are never sent; only values that ask something are named', () => {
		const { body, adjusted } = prepareChatRequest({
			messages: MESSAGES,
			modalities: ['text', 'audio'],
			verbosity: 'high',
			service_tier: 'flex'
		});
		expect(body).not.toHaveProperty('modalities');
		expect(body).not.toHaveProperty('verbosity');
		expect(body).not.toHaveProperty('service_tier');
		expect(adjusted).toEqual(['modalities', 'verbosity', 'service_tier']);
		const neutral = prepareChatRequest({
			messages: MESSAGES,
			modalities: ['text'],
			verbosity: 'medium',
			service_tier: 'auto'
		});
		expect(neutral.body).not.toHaveProperty('modalities');
		expect(neutral.adjusted).toEqual([]);
	});
});

describe('prepareChatRequest — the body is an allow-list', () => {
	it('only the fields the consent covers leave the installation', () => {
		const { body, adjusted } = prepareChatRequest({
			model: 'openai/gpt-6-luna',
			messages: MESSAGES,
			temperature: 0.2,
			max_tokens: 100,
			response_format: { type: 'json_object' },
			tool_choice: 'auto',
			tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
			stop: ['END'],
			stream: false,
			user: 'person@example.com',
			metadata: { tenant: 't-1' },
			store: true,
			prompt_cache_key: 'k',
			safety_identifier: 'person-1',
			a_field_not_known_yet: 'x'
		});
		expect(Object.keys(body).sort()).toEqual([...EVER_AI_REQUEST_FIELDS, 'stream_options'].sort());
		expect(body).toMatchObject({
			temperature: 0.2,
			max_tokens: 100,
			response_format: { type: 'json_object' },
			tool_choice: 'auto',
			stop: ['END']
		});
		expect(adjusted).toEqual([
			'user',
			'metadata',
			'store',
			'prompt_cache_key',
			'safety_identifier',
			'a_field_not_known_yet'
		]);
	});

	it("a client's stream options are not passed on: only the usage is asked for", () => {
		const { body } = prepareChatRequest({
			messages: MESSAGES,
			stream: true,
			stream_options: { include_usage: false, include_obfuscation: true }
		});
		expect(body.stream_options).toEqual({ include_usage: true });
	});

	it('a field sent as null is not sent, and is not named', () => {
		const { body, adjusted } = prepareChatRequest({
			messages: MESSAGES,
			temperature: null,
			max_tokens: null,
			user: null
		});
		expect(body).not.toHaveProperty('temperature');
		expect(body).not.toHaveProperty('max_tokens');
		expect(adjusted).toEqual([]);
	});
});

describe('prepareChatRequest — bounds', () => {
	it(`max_tokens: at most ${EVER_AI_MAX_OUTPUT_TOKENS}, from either field, at least 1`, () => {
		expect(prepareChatRequest({ messages: MESSAGES, max_tokens: 100_000 }).body.max_tokens).toBe(
			EVER_AI_MAX_OUTPUT_TOKENS
		);
		const completionTokens = prepareChatRequest({ messages: MESSAGES, max_completion_tokens: 9000 });
		expect(completionTokens.body.max_tokens).toBe(EVER_AI_MAX_OUTPUT_TOKENS);
		expect(completionTokens.body).not.toHaveProperty('max_completion_tokens');
		expect(completionTokens.adjusted).toContain('max_tokens');
		expect(prepareChatRequest({ messages: MESSAGES, max_tokens: 0 }).body.max_tokens).toBe(1);
		expect(prepareChatRequest({ messages: MESSAGES, max_tokens: 512.7 }).body.max_tokens).toBe(512);
	});

	it('max_tokens within the bound is sent as it is; none stays none', () => {
		const within = prepareChatRequest({ messages: MESSAGES, max_tokens: 2048 });
		expect(within.body.max_tokens).toBe(2048);
		expect(within.adjusted).toEqual([]);
		expect(prepareChatRequest({ messages: MESSAGES }).body).not.toHaveProperty('max_tokens');
	});

	it(`stop: at most ${EVER_AI_MAX_STOP_SEQUENCES} sequences of 1 to ${EVER_AI_MAX_STOP_BYTES} bytes`, () => {
		const long = 'x'.repeat(EVER_AI_MAX_STOP_BYTES + 1);
		const { body, adjusted } = prepareChatRequest({
			messages: MESSAGES,
			stop: ['a', '', long, 'b', 'c', 'd', 'e']
		});
		expect(body.stop).toEqual(['a', 'b', 'c', 'd']);
		expect(adjusted).toContain('stop');
		expect(prepareChatRequest({ messages: MESSAGES, stop: long }).body).not.toHaveProperty('stop');
		expect(prepareChatRequest({ messages: MESSAGES, stop: 'END' }).body.stop).toBe('END');
		// Multi-byte characters count in bytes.
		expect(prepareChatRequest({ messages: MESSAGES, stop: 'é'.repeat(65) }).body).not.toHaveProperty('stop');
	});
});

describe('prepareChatRequest — text only', () => {
	it('an image part becomes a short note; the text parts are kept, in order', () => {
		const { body, adjusted } = prepareChatRequest({
			messages: [
				{ role: 'system', content: 'You are helpful' },
				{
					role: 'user',
					content: [
						{ type: 'text', text: 'What is in this picture?' },
						{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
						{ type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } },
						{ type: 'text', text: 'Answer briefly.' }
					]
				}
			]
		});
		const messages = body.messages as Array<{ role: string; content: unknown }>;
		expect(messages[0]).toEqual({ role: 'system', content: 'You are helpful' });
		expect(messages[1]?.content).toBe(
			['What is in this picture?', EVER_AI_OMITTED_PART_TEXT, 'Answer briefly.'].join('\n')
		);
		expect(JSON.stringify(body)).not.toContain('base64');
		expect(adjusted).toContain('messages');
	});

	it('text parts alone are sent as they came', () => {
		const content = [{ type: 'text', text: 'Hello' }];
		const { body, adjusted } = prepareChatRequest({ messages: [{ role: 'user', content }] });
		expect((body.messages as Array<{ content: unknown }>)[0]?.content).toBe(content);
		expect(adjusted).toEqual([]);
	});
});

describe('prepareChatRequest — what is carried as it came', () => {
	it('a temperature only when the caller set one', () => {
		expect(prepareChatRequest({ messages: MESSAGES }).body).not.toHaveProperty('temperature');
		expect(prepareChatRequest({ messages: MESSAGES, temperature: 0.2 }).body.temperature).toBe(0.2);
	});

	it('tools (with strict), tool_choice and response_format', () => {
		const tools = [
			{
				type: 'function',
				function: { name: 'save_item', strict: true, parameters: { type: 'object', properties: {} } }
			}
		];
		const responseFormat = { type: 'json_schema', json_schema: { name: 'x', strict: true, schema: {} } };
		const { body, adjusted } = prepareChatRequest({
			messages: MESSAGES,
			tools,
			tool_choice: 'auto',
			response_format: responseFormat
		});
		expect(body.tools).toEqual(tools);
		expect(body.tool_choice).toBe('auto');
		expect(body.response_format).toEqual(responseFormat);
		expect(adjusted).toEqual([]);
	});

	it('the model it names; the default model only when it names none', () => {
		expect(prepareChatRequest({ model: 'a/b', messages: MESSAGES }, 'c/d').body.model).toBe('a/b');
		expect(prepareChatRequest({ messages: MESSAGES }, 'c/d').body.model).toBe('c/d');
	});

	it('the input is never changed', () => {
		const input = { messages: MESSAGES, seed: 1, max_tokens: 99_999, stream: true };
		const copy = structuredClone(input);
		prepareChatRequest(input);
		expect(input).toEqual(copy);
	});
});

describe('prepareChatRequest — streams', () => {
	it('a stream asks for its usage chunk (the credits Ever Platform debited)', () => {
		const { body, stream } = prepareChatRequest({ messages: MESSAGES, stream: true });
		expect(stream).toBe(true);
		expect(body.stream_options).toEqual({ include_usage: true });
		expect(
			prepareChatRequest({ messages: MESSAGES, stream: true, stream_options: { include_usage: false } }).body
				.stream_options
		).toEqual({ include_usage: true });
	});

	it('a caller that wants a whole answer is still sent as a stream (Ever Platform gives it the full budget)', () => {
		const { body, stream } = prepareChatRequest({ messages: MESSAGES, stream: false });
		expect(stream).toBe(false);
		expect(body.stream).toBe(true);
		expect(body.stream_options).toEqual({ include_usage: true });
		expect(prepareChatRequest({ messages: MESSAGES }).body).toMatchObject({
			stream: true,
			stream_options: { include_usage: true }
		});
	});
});

describe('prepareChatRequest — what cannot be served as asked', () => {
	/** A schema nested `levels` deep (objects), as Ever Platform counts it. */
	const nested = (levels: number): Record<string, unknown> => {
		let schema: Record<string, unknown> = { type: 'string' };
		for (let i = 1; i < levels; i += 1) schema = { type: 'object', properties: { x: schema } };
		return schema;
	};
	const tool = (parameters: unknown) => ({ type: 'function', function: { name: 'save_item', parameters } });

	it('a tool whose parameters are within bounds is served', () => {
		const { body, unservable } = prepareChatRequest({ messages: MESSAGES, tools: [tool(nested(16))] });
		expect(unservable).toBeNull();
		expect(body.tools).toHaveLength(1);
	});

	it(`a tool's parameters over ${EVER_AI_MAX_SCHEMA_DEPTH} deep or ${EVER_AI_MAX_SCHEMA_BYTES} bytes: not sent, nothing dropped`, () => {
		// `nested(n)` nests objects n deep, plus one level for each `properties` map.
		const deep = prepareChatRequest({ messages: MESSAGES, tools: [tool(nested(EVER_AI_MAX_SCHEMA_DEPTH))] });
		expect(deep.unservable).toBe('tool_parameters_too_large');
		expect(deep.body.tools).toHaveLength(1);

		const large = prepareChatRequest({
			messages: MESSAGES,
			tools: [tool({ type: 'object', description: 'x'.repeat(EVER_AI_MAX_SCHEMA_BYTES) })]
		});
		expect(large.unservable).toBe('tool_parameters_too_large');
	});

	it('an answer schema over the bounds: not sent', () => {
		const { unservable } = prepareChatRequest({
			messages: MESSAGES,
			response_format: {
				type: 'json_schema',
				json_schema: {
					name: 'x',
					schema: { type: 'object', description: 'é'.repeat(EVER_AI_MAX_SCHEMA_BYTES / 2 + 1) }
				}
			}
		});
		expect(unservable).toBe('answer_schema_too_large');
	});
});
