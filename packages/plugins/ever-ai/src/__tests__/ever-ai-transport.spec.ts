import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEverAiFetch, EVER_AI_BASE_URL, EverAiCall } from '../ever-ai-transport';
import { chunk, completion, eventStream, fakeService, refusal, streamed, USAGE } from './fake-service';

/**
 * The transport an OpenAI-compatible client is given: it carries chat
 * completions to the host's Ever AI service and nowhere else, and turns every
 * refusal into one answer no client retries, noting why on the call.
 */
const URL_ = `${EVER_AI_BASE_URL}/chat/completions`;
const REQUEST = { model: 'openai/gpt-6-luna', messages: [{ role: 'user', content: 'hi' }] };

function post(body: unknown, init: RequestInit = {}): [string, RequestInit] {
	return [
		URL_,
		{ method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' }, ...init }
	];
}

function guardNetwork() {
	const network = vi.fn(async () => new Response('the network must not be used', { status: 599 }));
	vi.stubGlobal('fetch', network);
	return network;
}

describe('createEverAiFetch', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('sends the prepared body through the host and answers as it came', async () => {
		const network = guardNetwork();
		const service = fakeService(() => completion('Hello'));
		const call = new EverAiCall();
		const fetch = createEverAiFetch({ service, call });

		const response = await fetch(...post({ ...REQUEST, seed: 7, max_tokens: 50_000 }));
		expect(response.status).toBe(200);
		expect(
			((await response.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]?.message
				.content
		).toBe('Hello');
		expect(service.requests).toHaveLength(1);
		expect(service.requests[0]?.body).not.toHaveProperty('seed');
		expect(service.requests[0]?.body.max_tokens).toBe(4096);
		expect(call.usage).toEqual({ promptTokens: 12, completionTokens: 3, totalTokens: 15, credits: USAGE.credits });
		expect(call.refusal).toBeNull();
		expect(network).not.toHaveBeenCalled();
	});

	it('a stream comes through byte for byte, and its usage chunk is noted', async () => {
		const service = fakeService(() => streamed(['Hel', 'lo']));
		const call = new EverAiCall();
		const response = await createEverAiFetch({ service, call })(...post({ ...REQUEST, stream: true }));
		expect(response.headers.get('content-type')).toContain('text/event-stream');
		const text = await response.text();
		expect(text).toContain('"Hel"');
		expect(text).toContain('data: [DONE]');
		expect(service.requests[0]).toMatchObject({ stream: true, body: { stream_options: { include_usage: true } } });
		expect(call.usage).toMatchObject({ credits: USAGE.credits });
	});

	it('fills in the default model when the request names none', async () => {
		const service = fakeService();
		await createEverAiFetch({ service, model: 'a/b', call: new EverAiCall() })(
			...post({ messages: REQUEST.messages })
		);
		expect(service.requests[0]?.body.model).toBe('a/b');
	});

	it.each([
		[402, 'credits_exhausted', 'credits_exhausted', true],
		[403, 'integration_disabled', 'not_consented', true],
		[404, 'module_disabled', 'not_offered', true],
		[503, 'overloaded', 'busy', true],
		[429, 'cooling_down', 'cooling_down', true],
		[502, 'model_upstream', 'unreachable', true],
		[400, 'unsupported_parameter', 'refused', false]
	] as const)(
		'%i %s: one answer no client retries (404), and why on the call',
		async (status, code, reason, remember) => {
			const service = fakeService(() => refusal(status, code));
			const call = new EverAiCall();
			const response = await createEverAiFetch({ service, call })(...post(REQUEST));

			expect(response.status).toBe(404);
			expect(await response.json()).toMatchObject({ error: { code: 'ever_ai_unavailable' } });
			expect(call.refusal).toMatchObject({ reason, remember });
			// The host stops offering Ever AI for a while only when it is not available for now.
			expect(service.refusals).toEqual(remember ? [reason] : []);
		}
	);

	it('a 502 that says what it debited (error.credits): failed, never the own keys as well', async () => {
		const service = fakeService(() => refusal(502, 'model_upstream', 7));
		const call = new EverAiCall();
		const response = await createEverAiFetch({ service, call })(...post(REQUEST));
		expect(response.status).toBe(404);
		expect(await response.json()).toMatchObject({ error: { code: 'ever_ai_failed' } });
		expect(call.refusal).toBeNull();
		expect(call.failed).toEqual({ code: 'model_upstream', credits: 7 });
		// Nothing remembered: the next request tries Ever AI again.
		expect(service.refusals).toEqual([]);
		expect(service.missed).toEqual([{ reason: 'refused', code: 'model_upstream', ownKeys: false, credits: 7 }]);
	});

	it('every refusal is told to the host as a request the own keys answer', async () => {
		const service = fakeService(() => refusal(504, 'model_timeout'));
		await createEverAiFetch({ service, call: new EverAiCall() })(...post(REQUEST));
		expect(service.missed).toEqual([{ reason: 'refused', code: 'model_timeout', ownKeys: true }]);
	});

	it("a stream's error chunk is noted as failed (the caller has part of the answer already)", async () => {
		const service = fakeService(() =>
			eventStream([
				chunk({ role: 'assistant', content: 'Direc' }),
				{ error: { message: 'x', type: 'api_error', code: 'model_upstream', credits: 3 } }
			])
		);
		const call = new EverAiCall();
		const response = await createEverAiFetch({ service, call })(...post({ ...REQUEST, stream: true }));
		expect(await response.text()).toContain('model_upstream');
		expect(call.failed).toEqual({ code: 'model_upstream', credits: 3 });
		expect(service.missed).toEqual([{ reason: 'refused', code: 'model_upstream', ownKeys: false, credits: 3 }]);
	});

	it('a 429 is remembered until its Retry-After: nothing is sent during the cool-down', async () => {
		const service = fakeService(() => {
			const answer = refusal(429, 'cooling_down');
			answer.headers.set('retry-after', '90');
			return answer;
		});
		const call = new EverAiCall();
		const before = Date.now();
		await createEverAiFetch({ service, call })(...post(REQUEST));
		expect(service.refusals).toEqual(['cooling_down']);
		const until = service.untils[0] ?? 0;
		expect(until).toBeGreaterThanOrEqual(before + 90_000);
		expect(until).toBeLessThanOrEqual(Date.now() + 90_000);
	});

	it('a request Ever Platform would refuse as asked is not sent: this request only goes to the own keys', async () => {
		const service = fakeService();
		const call = new EverAiCall();
		const parameters = { type: 'object', description: 'x'.repeat(70_000) };
		const response = await createEverAiFetch({ service, call })(
			...post({ ...REQUEST, tools: [{ type: 'function', function: { name: 'big', parameters } }] })
		);
		expect(response.status).toBe(404);
		expect(call.refusal).toMatchObject({ reason: 'refused', remember: false, code: 'tool_parameters_too_large' });
		expect(service.requests).toEqual([]);
		expect(service.refusals).toEqual([]);
	});

	it('a model refusal of a constrained call (400 unsupported_by_model): this request only', async () => {
		const service = fakeService(() => refusal(400, 'unsupported_by_model'));
		const call = new EverAiCall();
		await createEverAiFetch({ service, call })(
			...post({ ...REQUEST, response_format: { type: 'json_object' }, tool_choice: 'required' })
		);
		expect(call.refusal).toMatchObject({ reason: 'refused', remember: false, code: 'unsupported_by_model' });
		expect(service.refusals).toEqual([]);
	});

	it('a daily allowance of free credits used up (402 free_credits_daily_limit): not tried again before it starts again', async () => {
		const resetsAt = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
		const service = fakeService(
			() =>
				new Response(
					JSON.stringify({
						error: {
							message: "this organization's daily allowance of free credits is used up for today",
							type: 'insufficient_quota',
							code: 'free_credits_daily_limit',
							scope: 'organization',
							resets_at: resetsAt,
							billing_url: 'https://app.ever.co/billing'
						}
					}),
					{ status: 402, headers: { 'content-type': 'application/json' } }
				)
		);
		const call = new EverAiCall();
		const response = await createEverAiFetch({ service, call })(...post(REQUEST));
		expect(response.status).toBe(404);
		expect(call.refusal).toMatchObject({ reason: 'free_daily_limit', remember: true, until: Date.parse(resetsAt) });
		expect(service.refusals).toEqual(['free_daily_limit']);
		expect(service.untils).toEqual([Date.parse(resetsAt)]);
		expect(service.details).toEqual([{ freeLimitScope: 'organization' }]);
	});

	it("a structured answer's refusal (message.refusal) comes through as it came", async () => {
		const service = fakeService(
			() =>
				new Response(
					JSON.stringify({
						id: 'chatcmpl-1',
						object: 'chat.completion',
						created: 1,
						model: 'openai/gpt-6-luna',
						choices: [
							{
								index: 0,
								message: { role: 'assistant', content: null, refusal: 'I cannot help with that.' },
								finish_reason: 'stop'
							}
						]
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				)
		);
		const response = await createEverAiFetch({ service, call: new EverAiCall() })(...post(REQUEST));
		const body = (await response.json()) as { choices: Array<{ message: { refusal?: string } }> };
		expect(body.choices[0]?.message.refusal).toBe('I cannot help with that.');
	});

	it('the host not reaching Ever Platform: unreachable', async () => {
		const service = fakeService(() => {
			throw new Error('Ever Platform could not be reached');
		});
		const call = new EverAiCall();
		const response = await createEverAiFetch({ service, call })(...post(REQUEST));
		expect(response.status).toBe(404);
		expect(call.refusal).toEqual({ reason: 'unreachable', remember: true });
		expect(service.refusals).toEqual(['unreachable']);
	});

	it('an aborted request stays an abort, and is not a refusal', async () => {
		const service = fakeService();
		const call = new EverAiCall();
		const controller = new AbortController();
		controller.abort();
		await expect(
			createEverAiFetch({ service, call })(...post(REQUEST, { signal: controller.signal }))
		).rejects.toMatchObject({ name: 'AbortError' });
		expect(service.requests).toEqual([]);
		expect(call.refusal).toBeNull();
	});

	it('no host service (no connection in this process): not connected, nothing sent', async () => {
		const network = guardNetwork();
		const call = new EverAiCall();
		const response = await createEverAiFetch({ service: undefined, call })(...post(REQUEST));
		expect(response.status).toBe(404);
		expect(call.refusal).toEqual({ reason: 'not_connected', remember: false });
		expect(network).not.toHaveBeenCalled();
	});

	it('only its own origin, and only chat completions', async () => {
		const network = guardNetwork();
		const service = fakeService();
		const fetch = createEverAiFetch({ service, call: new EverAiCall() });

		await expect(
			fetch('https://api.openai.com/v1/chat/completions', { method: 'POST', body: '{}' })
		).rejects.toThrow(TypeError);
		expect((await fetch(`${EVER_AI_BASE_URL}/models`)).status).toBe(404);
		expect((await fetch(`${EVER_AI_BASE_URL}/embeddings`, { method: 'POST', body: '{}' })).status).toBe(404);
		expect(service.requests).toEqual([]);
		expect(network).not.toHaveBeenCalled();
	});

	it('a body that is not a JSON object is refused before anything is sent', async () => {
		const service = fakeService();
		const response = await createEverAiFetch({ service, call: new EverAiCall() })(URL_, {
			method: 'POST',
			body: '[1,2]'
		});
		expect(response.status).toBe(400);
		expect(service.requests).toEqual([]);
	});
});

describe('createEverAiFetch: a whole answer is asked as a stream and rebuilt', () => {
	interface Whole {
		readonly object: string;
		readonly choices: Array<{
			readonly message: {
				readonly content: string | null;
				readonly refusal: string | null;
				readonly tool_calls?: Array<{
					id?: string;
					type: string;
					function: { name: string; arguments: string };
				}>;
			};
			readonly finish_reason: string;
		}>;
		readonly usage?: Record<string, unknown>;
	}

	it('the text, the finish reason and the usage, from a stream with keep-alives', async () => {
		const service = fakeService(() => streamed(['Direc', 'tories']));
		const call = new EverAiCall();
		const response = await createEverAiFetch({ service, call })(...post(REQUEST));

		expect(service.requests[0]).toMatchObject({
			stream: true,
			body: { stream: true, stream_options: { include_usage: true } }
		});
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe('application/json');
		const whole = (await response.json()) as Whole;
		expect(whole.object).toBe('chat.completion');
		expect(whole.choices).toHaveLength(1);
		expect(whole.choices[0]).toMatchObject({
			message: { content: 'Directories', refusal: null },
			finish_reason: 'stop'
		});
		expect(whole.usage).toEqual(USAGE);
		expect(call.usage).toEqual({ promptTokens: 12, completionTokens: 3, totalTokens: 15, credits: USAGE.credits });
		expect(call.refusal).toBeNull();
	});

	it('tool calls come whole, their arguments joined; the text is null', async () => {
		const service = fakeService(() =>
			eventStream([
				chunk({ role: 'assistant', content: '' }),
				chunk({
					tool_calls: [
						{ index: 0, id: 'call_1', type: 'function', function: { name: 'save_item', arguments: '{"na' } }
					]
				}),
				chunk({ tool_calls: [{ index: 0, function: { arguments: 'me":"A"}' } }] }),
				chunk({}, 'tool_calls'),
				'[DONE]'
			])
		);
		const response = await createEverAiFetch({ service, call: new EverAiCall() })(...post(REQUEST));
		const whole = (await response.json()) as Whole;
		expect(whole.choices[0]?.finish_reason).toBe('tool_calls');
		expect(whole.choices[0]?.message.content).toBeNull();
		expect(whole.choices[0]?.message.tool_calls).toEqual([
			{ id: 'call_1', type: 'function', function: { name: 'save_item', arguments: '{"name":"A"}' } }
		]);
	});

	it("the model's refusal is kept as its refusal", async () => {
		const service = fakeService(() =>
			eventStream([chunk({ refusal: 'I cannot ' }), chunk({ refusal: 'help with that.' }, 'stop'), '[DONE]'])
		);
		const response = await createEverAiFetch({ service, call: new EverAiCall() })(...post(REQUEST));
		const whole = (await response.json()) as Whole;
		expect(whole.choices[0]?.message).toMatchObject({ content: '', refusal: 'I cannot help with that.' });
	});

	it('an error in the stream reads as the answer Ever Platform gives without one (504 model_timeout)', async () => {
		const service = fakeService(() =>
			eventStream([
				chunk({ role: 'assistant', content: '' }),
				{
					error: {
						message: 'the model did not answer in time; nothing was debited',
						type: 'api_error',
						code: 'model_timeout'
					}
				}
			])
		);
		const call = new EverAiCall();
		const response = await createEverAiFetch({ service, call })(...post(REQUEST));
		expect(response.status).toBe(404);
		expect(call.refusal).toEqual({ reason: 'refused', remember: false, status: 504, code: 'model_timeout' });
		expect(service.requests).toHaveLength(1);
	});

	it('a stream that ends before its finish reason is not an answer, and is not sent to the own keys (Ever Platform debits it)', async () => {
		const service = fakeService(() => eventStream([chunk({ role: 'assistant', content: 'Direc' })]));
		const call = new EverAiCall();
		const response = await createEverAiFetch({ service, call })(...post(REQUEST));
		expect(response.status).toBe(404);
		expect(await response.json()).toMatchObject({ error: { code: 'ever_ai_failed' } });
		expect(call.refusal).toBeNull();
		expect(call.failed).toEqual({ code: 'answer_incomplete' });
		expect(service.missed).toEqual([{ reason: 'refused', code: 'answer_incomplete', ownKeys: false }]);
	});

	it('an error in the stream with credits debited: failed, never the own keys as well', async () => {
		const service = fakeService(() =>
			eventStream([
				chunk({ role: 'assistant', content: 'Direc' }),
				{ error: { message: 'x', type: 'api_error', code: 'model_timeout', credits: 4 } }
			])
		);
		const call = new EverAiCall();
		const response = await createEverAiFetch({ service, call })(...post(REQUEST));
		expect(response.status).toBe(404);
		expect(call.refusal).toBeNull();
		expect(call.failed).toEqual({ code: 'model_timeout', credits: 4 });
		expect(service.missed).toEqual([{ reason: 'refused', code: 'model_timeout', ownKeys: false, credits: 4 }]);
	});

	it('a server that answers whole anyway is answered as it came', async () => {
		const service = fakeService(() => completion('Hello'));
		const call = new EverAiCall();
		const response = await createEverAiFetch({ service, call })(...post(REQUEST));
		const whole = (await response.json()) as Whole;
		expect(whole.choices[0]?.message.content).toBe('Hello');
		expect(call.usage).toMatchObject({ credits: USAGE.credits });
	});

	it('the caller aborting while the answer is read is an abort, not a refusal', async () => {
		const controller = new AbortController();
		const service = fakeService(
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(stream) {
							stream.enqueue(
								new TextEncoder().encode(`data: ${JSON.stringify(chunk({ content: 'Hel' }))}\n\n`)
							);
							setTimeout(() => controller.abort(), 5);
						}
					}),
					{ status: 200, headers: { 'content-type': 'text/event-stream' } }
				)
		);
		const call = new EverAiCall();
		await expect(
			createEverAiFetch({ service, call })(...post(REQUEST, { signal: controller.signal }))
		).rejects.toMatchObject({ name: 'AbortError' });
		expect(call.refusal).toBeNull();
	});
});
