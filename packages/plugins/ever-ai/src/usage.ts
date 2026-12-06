/**
 * The usage Ever Platform reports for one answer: the tokens, and the credits
 * it debited the organization (1 credit = 1 US cent). A whole answer carries
 * it in `usage`; a stream in its last chunk, sent because the request set
 * `stream_options.include_usage`.
 */
export interface EverAiUsage {
	readonly promptTokens: number;
	readonly completionTokens: number;
	readonly totalTokens: number;
	/** The credits debited; absent when Ever Platform did not state them. */
	readonly credits?: number;
}

function count(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** The usage of an answer's `usage` object, or `null` when it is not one. */
export function usageOf(value: unknown): EverAiUsage | null {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	const promptTokens = count(record.prompt_tokens);
	const completionTokens = count(record.completion_tokens);
	const totalTokens = count(record.total_tokens) || promptTokens + completionTokens;
	const credits = record.credits;
	return {
		promptTokens,
		completionTokens,
		totalTokens,
		...(typeof credits === 'number' && Number.isFinite(credits) && credits >= 0 ? { credits } : {})
	};
}

/** The usage of a whole answer's body, or `null`. */
export function usageOfAnswer(bodyText: string): EverAiUsage | null {
	try {
		const parsed: unknown = JSON.parse(bodyText);
		return typeof parsed === 'object' && parsed !== null
			? usageOf((parsed as Record<string, unknown>).usage)
			: null;
	} catch {
		return null;
	}
}

/** The longest line kept while waiting for its end (a chunk of an answer can be long). */
const MAX_LINE_CHARS = 4 * 1024 * 1024;

/**
 * Passes a server-sent event stream through unchanged and reports the usage
 * its chunks carry (the last one wins), and the error a chunk carries
 * (`{"error": ...}`: the call failed after it started). Each line is read and
 * let go: nothing of the answer is kept.
 */
export function tapStreamUsage(
	body: ReadableStream<Uint8Array>,
	onUsage: (usage: EverAiUsage) => void,
	onError?: (error: Record<string, unknown>) => void
): ReadableStream<Uint8Array> {
	const decoder = new TextDecoder();
	let pending = '';
	const readLine = (line: string) => {
		const trimmed = line.trim();
		if (!trimmed.startsWith('data:')) return;
		const data = trimmed.slice('data:'.length).trim();
		if (!data.includes('"usage"') && !data.includes('"error"')) return;
		try {
			const parsed: unknown = JSON.parse(data);
			if (typeof parsed !== 'object' || parsed === null) return;
			const record = parsed as Record<string, unknown>;
			const error = record.error;
			if (typeof error === 'object' && error !== null && !Array.isArray(error)) {
				onError?.(error as Record<string, unknown>);
				return;
			}
			const usage = usageOf(record.usage);
			if (usage) onUsage(usage);
		} catch {
			// Not JSON: not a chunk this reads.
		}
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
	return body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				readText(decoder.decode(chunk, { stream: true }));
				controller.enqueue(chunk);
			},
			flush() {
				readText(decoder.decode());
				if (pending) readLine(pending);
				pending = '';
			}
		})
	);
}
