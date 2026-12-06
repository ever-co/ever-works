import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEverAiFetch, EVER_AI_BASE_URL, EverAiCall } from '../ever-ai-transport';
import { completion, fakeService, refusal, streamed, USAGE } from './fake-service';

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
		[503, 'unavailable', 'unreachable', true],
		[400, 'unsupported_parameter', 'refused', false],
		[429, 'rate_limited', 'refused', false]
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
