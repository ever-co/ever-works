import type { EverAiUnavailableReason } from '@ever-works/contracts';
import type { EverAiRefusalDetail, EverAiSendRequest, EverAiServiceRef, EverAiStatus } from '@ever-works/plugin';

/** One request the fake host received: the parsed body, as Ever Platform would read it. */
export interface SentRequest {
	readonly body: Record<string, unknown>;
	readonly stream: boolean;
}

/**
 * A stand-in for the host's Ever AI service: answers each request with
 * `answer`, and keeps what it was sent and which refusals it was told about.
 * Nothing reaches the network.
 */
export interface FakeService extends EverAiServiceRef {
	readonly requests: SentRequest[];
	readonly refusals: EverAiUnavailableReason[];
	/** The `until` each refusal came with (`undefined` when none), in order. */
	readonly untils: Array<number | undefined>;
	/** The `detail` each refusal came with (`undefined` when none), in order. */
	readonly details: Array<EverAiRefusalDetail | undefined>;
	status(): Promise<EverAiStatus>;
	setStatus(status: EverAiStatus): void;
}

export function fakeService(
	answer: (request: SentRequest) => Response | Promise<Response> = () => completion('Hello')
): FakeService {
	const requests: SentRequest[] = [];
	const refusals: EverAiUnavailableReason[] = [];
	const untils: Array<number | undefined> = [];
	const details: Array<EverAiRefusalDetail | undefined> = [];
	let current: EverAiStatus = { available: true };
	return {
		requests,
		refusals,
		untils,
		details,
		status: async () => current,
		setStatus: (status) => {
			current = status;
		},
		send: async (request: EverAiSendRequest) => {
			const sent: SentRequest = {
				body: JSON.parse(request.body) as Record<string, unknown>,
				stream: request.stream
			};
			requests.push(sent);
			return answer(sent);
		},
		refused: (reason, until, detail) => {
			refusals.push(reason);
			untils.push(until);
			details.push(detail);
		}
	};
}

export interface UsageFixture {
	readonly prompt_tokens: number;
	readonly completion_tokens: number;
	readonly total_tokens: number;
	readonly credits?: number;
}

export const USAGE: UsageFixture = { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, credits: 2 };

/** A whole chat completion answer. */
export function completion(content: string, usage: UsageFixture | null = USAGE): Response {
	return new Response(
		JSON.stringify({
			id: 'chatcmpl-1',
			object: 'chat.completion',
			created: 1_765_000_000,
			model: 'openai/gpt-6-luna',
			choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
			...(usage ? { usage } : {})
		}),
		{ status: 200, headers: { 'content-type': 'application/json' } }
	);
}

/** A streamed chat completion: one chunk per piece of text, then the usage chunk, then `[DONE]`. */
export function streamed(pieces: readonly string[], usage: UsageFixture | null = USAGE): Response {
	const base = {
		id: 'chatcmpl-1',
		object: 'chat.completion.chunk',
		created: 1_765_000_000,
		model: 'openai/gpt-6-luna'
	};
	const events: string[] = pieces.map((content, index) =>
		JSON.stringify({
			...base,
			choices: [
				{
					index: 0,
					delta: index === 0 ? { role: 'assistant', content } : { content },
					finish_reason: index === pieces.length - 1 ? 'stop' : null
				}
			]
		})
	);
	if (usage) events.push(JSON.stringify({ ...base, choices: [], usage }));
	const text = [...events.map((event) => `data: ${event}\n\n`), 'data: [DONE]\n\n'].join('');
	return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** A refusal as Ever Platform answers it. */
export function refusal(status: number, code: string): Response {
	return new Response(
		JSON.stringify({ error: { message: `refused: ${code}`, type: 'invalid_request_error', code } }),
		{
			status,
			headers: { 'content-type': 'application/json' }
		}
	);
}
