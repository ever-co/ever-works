import type { EverAiUnavailableReason } from '@ever-works/contracts';
import type {
	EverAiNotAnswered,
	EverAiRefusalDetail,
	EverAiSendRequest,
	EverAiServiceRef,
	EverAiStatus
} from '@ever-works/plugin';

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
	/** Each request Ever AI did not answer, as it was told, in order. */
	readonly missed: EverAiNotAnswered[];
	status(): Promise<EverAiStatus>;
	setStatus(status: EverAiStatus): void;
}

export function fakeService(
	answer: (request: SentRequest) => Response | Promise<Response> = () => streamed(['Hel', 'lo'])
): FakeService {
	const requests: SentRequest[] = [];
	const refusals: EverAiUnavailableReason[] = [];
	const untils: Array<number | undefined> = [];
	const details: Array<EverAiRefusalDetail | undefined> = [];
	const missed: EverAiNotAnswered[] = [];
	let current: EverAiStatus = { available: true };
	return {
		requests,
		refusals,
		untils,
		details,
		missed,
		notAnswered: (outcome) => {
			missed.push(outcome);
		},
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

/** A whole chat completion answer (a server that answers without a stream). */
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

const CHUNK = {
	id: 'chatcmpl-1',
	object: 'chat.completion.chunk',
	created: 1_765_000_000,
	model: 'openai/gpt-6-luna'
};

/** A chunk of a stream with one choice. */
export function chunk(delta: Record<string, unknown>, finishReason: string | null = null): Record<string, unknown> {
	return { ...CHUNK, choices: [{ index: 0, delta, finish_reason: finishReason }] };
}

/** A server-sent event stream of these events (objects as JSON, strings as they are), after a keep-alive. */
export function eventStream(events: ReadonlyArray<Record<string, unknown> | string>): Response {
	const text = [
		': keep-alive\n\n',
		...events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`)
	].join('');
	return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** A streamed chat completion: one chunk per piece of text, then the usage chunk, then `[DONE]`. */
export function streamed(pieces: readonly string[], usage: UsageFixture | null = USAGE): Response {
	const events: Array<Record<string, unknown> | string> = pieces.map((content, index) =>
		chunk(index === 0 ? { role: 'assistant', content } : { content }, index === pieces.length - 1 ? 'stop' : null)
	);
	if (usage) events.push({ ...CHUNK, choices: [], usage });
	events.push('[DONE]');
	return eventStream(events);
}

/** A refusal as Ever Platform answers it; `credits`: what it debited for a call that had started. */
export function refusal(status: number, code: string, credits?: number): Response {
	return new Response(
		JSON.stringify({
			error: {
				message: `refused: ${code}`,
				type: 'invalid_request_error',
				code,
				...(credits === undefined ? {} : { credits })
			}
		}),
		{
			status,
			headers: { 'content-type': 'application/json' }
		}
	);
}
