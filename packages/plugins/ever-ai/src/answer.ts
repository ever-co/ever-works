import { usageOf, type EverAiUsage } from './usage';

/**
 * A whole chat completion rebuilt from the stream Ever Platform sent.
 *
 * Ever AI always asks Ever Platform for a stream, also for a caller that wants
 * a whole answer (`chat`, `askJson`): a whole answer gets a shorter budget
 * there (`EVER_AI_NONSTREAM_TIMEOUT_S`, 85 s), and sends nothing until it is
 * done, so a long answer would time out (`504 model_timeout`) where a stream,
 * kept open by keep-alives, gets the full budget. This module reads that
 * stream to its end and gives back the answer as a whole `chat.completion`:
 * the text, the model's refusal, the tool calls, the finish reason and the
 * usage (with the credits debited).
 *
 * Nothing of the answer is logged; it is kept only to be handed back.
 */

/** The largest answer rebuilt (characters of text, refusal and tool call arguments together). */
export const MAX_ANSWER_CHARS = 8 * 1024 * 1024;
/** The longest line kept while waiting for its end. */
const MAX_LINE_CHARS = 4 * 1024 * 1024;

export type RebuiltAnswer =
	/** The stream ended with a finish reason: `body` is the whole `chat.completion` (JSON). */
	| { readonly kind: 'answer'; readonly body: string; readonly usage: EverAiUsage | null }
	/**
	 * The stream carried an error (`data: {"error": ...}`): what Ever Platform
	 * would have answered without a stream. `status` is the status that code
	 * has there, `body` the error as it came, `credits` what was debited for
	 * a call the model had started on.
	 */
	| { readonly kind: 'failed'; readonly status: number; readonly body: string; readonly credits?: number }
	/** The stream ended (or was cut, or took too long) before a finish reason and without an error. */
	| { readonly kind: 'incomplete'; readonly usage: EverAiUsage | null };

/** The status a whole answer has on Ever Platform for an error code a stream carries. */
export function statusOfStreamError(code: unknown): number {
	switch (code) {
		case 'model_timeout':
			return 504;
		case 'unsupported_by_model':
			return 400;
		case 'model_rate_limited':
		case 'model_unconfigured':
		case 'settlement_failed':
			return 503;
		default:
			return 502;
	}
}

interface ToolCall {
	id?: string;
	type: string;
	name: string;
	arguments: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The credits an error says were debited, when it says so. */
function creditsOf(error: Record<string, unknown>): number | undefined {
	const credits = error.credits;
	return typeof credits === 'number' && Number.isFinite(credits) && credits > 0 ? credits : undefined;
}

class Rebuilder {
	private id = '';
	private created = 0;
	private model = '';
	private content = '';
	private refusal = '';
	private readonly calls = new Map<number, ToolCall>();
	private finish: string | null = null;
	private usage: Record<string, unknown> | null = null;
	private chars = 0;
	failure: { status: number; body: string; credits?: number } | null = null;
	tooLarge = false;

	/** One `data:` payload of the stream. */
	read(data: string): void {
		if (data === '[DONE]' || this.failure) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(data);
		} catch {
			return;
		}
		if (!isRecord(parsed)) return;
		if (isRecord(parsed.error)) {
			const credits = creditsOf(parsed.error);
			this.failure = {
				status: statusOfStreamError(parsed.error.code),
				body: JSON.stringify({ error: parsed.error }),
				...(credits === undefined ? {} : { credits })
			};
			return;
		}
		if (typeof parsed.id === 'string' && !this.id) this.id = parsed.id;
		if (typeof parsed.created === 'number' && !this.created) this.created = parsed.created;
		if (typeof parsed.model === 'string' && parsed.model) this.model = parsed.model;
		if (isRecord(parsed.usage)) this.usage = parsed.usage;
		if (!Array.isArray(parsed.choices)) return;
		for (const choice of parsed.choices) {
			// One answer per request (`n` = 1): the first choice only.
			if (!isRecord(choice) || (typeof choice.index === 'number' && choice.index !== 0)) continue;
			if (typeof choice.finish_reason === 'string') this.finish = choice.finish_reason;
			const delta = isRecord(choice.delta) ? choice.delta : null;
			if (!delta) continue;
			if (typeof delta.content === 'string') this.content += this.counted(delta.content);
			if (typeof delta.refusal === 'string') this.refusal += this.counted(delta.refusal);
			if (Array.isArray(delta.tool_calls)) {
				for (const part of delta.tool_calls) this.toolCall(part);
			}
		}
	}

	private counted(text: string): string {
		this.chars += text.length;
		if (this.chars > MAX_ANSWER_CHARS) this.tooLarge = true;
		return text;
	}

	private toolCall(part: unknown): void {
		if (!isRecord(part)) return;
		const index = typeof part.index === 'number' ? part.index : this.calls.size;
		const call = this.calls.get(index) ?? { type: 'function', name: '', arguments: '' };
		if (typeof part.id === 'string' && part.id) call.id = part.id;
		if (typeof part.type === 'string' && part.type) call.type = part.type;
		if (isRecord(part.function)) {
			// A name comes once; arguments may come in pieces.
			if (typeof part.function.name === 'string' && part.function.name) call.name = part.function.name;
			if (typeof part.function.arguments === 'string') call.arguments += this.counted(part.function.arguments);
		}
		this.calls.set(index, call);
	}

	reportedUsage(): EverAiUsage | null {
		return this.usage ? usageOf(this.usage) : null;
	}

	/** The whole answer, when the stream said how it finished. */
	answer(): string | null {
		if (this.finish === null) return null;
		const toolCalls = [...this.calls.entries()]
			.sort(([a], [b]) => a - b)
			.map(([, call]) => ({
				...(call.id === undefined ? {} : { id: call.id }),
				type: call.type,
				function: { name: call.name, arguments: call.arguments }
			}));
		const message: Record<string, unknown> = {
			role: 'assistant',
			content: this.content === '' && toolCalls.length > 0 ? null : this.content,
			refusal: this.refusal === '' ? null : this.refusal
		};
		if (toolCalls.length > 0) message.tool_calls = toolCalls;
		return JSON.stringify({
			id: this.id || `chatcmpl-${Date.now()}`,
			object: 'chat.completion',
			created: this.created || Math.floor(Date.now() / 1000),
			model: this.model,
			choices: [{ index: 0, message, logprobs: null, finish_reason: this.finish }],
			...(this.usage ? { usage: this.usage } : {})
		});
	}
}

export interface RebuildOptions {
	/** The caller's signal: when it aborts, reading stops and the abort is thrown. */
	readonly signal?: AbortSignal;
	/** How long the whole stream may take, in ms; past it the answer is `incomplete`. */
	readonly deadlineMs: number;
}

/**
 * Reads a server-sent event stream of `chat.completion.chunk` events to its
 * end and rebuilds the whole answer. Rejects only when `signal` aborts.
 */
export async function rebuildAnswer(body: ReadableStream<Uint8Array>, options: RebuildOptions): Promise<RebuiltAnswer> {
	const rebuilder = new Rebuilder();
	const decoder = new TextDecoder();
	const reader = body.getReader();
	let pending = '';
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		void reader.cancel().catch(() => undefined);
	}, options.deadlineMs);
	(timer as { unref?: () => void }).unref?.();
	const onAbort = () => void reader.cancel().catch(() => undefined);
	options.signal?.addEventListener('abort', onAbort, { once: true });

	const readLine = (line: string) => {
		const trimmed = line.trim();
		if (trimmed.startsWith('data:')) rebuilder.read(trimmed.slice('data:'.length).trim());
	};
	const readText = (text: string) => {
		pending += text;
		let newline = pending.indexOf('\n');
		while (newline >= 0) {
			readLine(pending.slice(0, newline));
			pending = pending.slice(newline + 1);
			newline = pending.indexOf('\n');
		}
		if (pending.length > MAX_LINE_CHARS) pending = '';
	};

	let cut = false;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			readText(decoder.decode(value, { stream: true }));
			if (rebuilder.failure || rebuilder.tooLarge) {
				void reader.cancel().catch(() => undefined);
				break;
			}
		}
		if (!rebuilder.failure && !rebuilder.tooLarge) {
			readText(decoder.decode());
			if (pending) readLine(pending);
		}
	} catch {
		cut = true;
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener('abort', onAbort);
	}

	if (options.signal?.aborted) {
		const error = new Error('The operation was aborted.');
		error.name = 'AbortError';
		throw error;
	}
	const failure = rebuilder.failure;
	if (failure) return { kind: 'failed', ...failure };
	const usage = rebuilder.reportedUsage();
	const answer = cut || timedOut || rebuilder.tooLarge ? null : rebuilder.answer();
	return answer === null ? { kind: 'incomplete', usage } : { kind: 'answer', body: answer, usage };
}
