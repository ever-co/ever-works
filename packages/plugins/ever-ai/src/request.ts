/**
 * What Ever Platform's hosted chat completions accept, and how a request an
 * OpenAI-compatible client built is brought within it BEFORE it is sent.
 *
 * Ever Platform refuses (`400 unsupported_parameter` / `unsupported_value`) a
 * field that would change the answer and that it cannot honour, and refuses a
 * request over a bound. Ever AI must never be the reason a request fails, so
 * nothing it would refuse is sent: such a field is dropped, a bound is clamped,
 * an image part is replaced by a short text note. The caller learns what was
 * changed (`adjusted`), never the content.
 *
 * What cannot be brought within bounds without changing the answer (a tool's
 * parameters or an answer schema over Ever Platform's size or depth) is not
 * dropped: the request is marked `unservable`, and the installation's own keys
 * answer it.
 */

/** The most output tokens one request may ask for (Ever Platform's default cap). */
export const EVER_AI_MAX_OUTPUT_TOKENS = 4096;
/** At most this many stop sequences, each 1 to 128 bytes. */
export const EVER_AI_MAX_STOP_SEQUENCES = 4;
export const EVER_AI_MAX_STOP_BYTES = 128;
/**
 * The largest JSON Schema Ever Platform takes: a tool's parameters, or the
 * schema of a `json_schema` answer format, at most this many bytes as JSON and
 * objects and arrays nested at most this deep.
 */
export const EVER_AI_MAX_SCHEMA_BYTES = 65_536;
export const EVER_AI_MAX_SCHEMA_DEPTH = 32;

/** Fields Ever Platform refuses whatever their value: dropped. */
const ALWAYS_DROPPED = [
	'seed',
	'frequency_penalty',
	'presence_penalty',
	'logit_bias',
	'logprobs',
	'top_logprobs',
	'functions',
	'function_call',
	'reasoning_effort',
	'reasoning',
	'prediction',
	'audio',
	'web_search_options'
] as const;

/** What the text of a message part that is not text (an image, audio, a file) becomes. */
export const EVER_AI_OMITTED_PART_TEXT = '[An attachment was left out: Ever AI accepts text only.]';

export interface PreparedRequest {
	/** The request as Ever Platform accepts it. */
	readonly body: Record<string, unknown>;
	/**
	 * Whether the caller asked for a stream. The body always asks Ever Platform
	 * for one (with its usage chunk); for a caller that did not, the transport
	 * rebuilds the whole answer from it (`answer.ts`).
	 */
	readonly stream: boolean;
	/** The fields that were dropped or changed (names only, for a log line). */
	readonly adjusted: readonly string[];
	/**
	 * Why Ever Platform cannot serve this request as it was asked, or `null`.
	 * Nothing is dropped for it (the answer's shape would change): the request
	 * is not sent, and the installation's own keys answer it.
	 */
	readonly unservable: string | null;
}

const encoder = new TextEncoder();

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A message's content as Ever Platform accepts it: a string, or text parts only. */
function textContent(content: unknown): { value: unknown; changed: boolean } {
	if (!Array.isArray(content)) return { value: content, changed: false };
	let changed = false;
	const parts: Record<string, unknown>[] = [];
	for (const part of content) {
		if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') {
			parts.push({ type: 'text', text: part.text });
			continue;
		}
		changed = true;
		// One note per run of left-out parts is enough.
		const last = parts[parts.length - 1];
		if (!last || last.text !== EVER_AI_OMITTED_PART_TEXT) {
			parts.push({ type: 'text', text: EVER_AI_OMITTED_PART_TEXT });
		}
	}
	if (!changed) return { value: content, changed: false };
	// Text parts only: as one string, the form every server reads.
	return { value: parts.map((part) => part.text as string).join('\n'), changed: true };
}

function clampTokens(value: unknown): number | undefined {
	if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
	return Math.max(1, Math.min(Math.floor(value), EVER_AI_MAX_OUTPUT_TOKENS));
}

/** How deep a JSON value nests: 1 for an object or an array of scalars, 0 for a scalar (as Ever Platform counts). */
function depth(value: unknown): number {
	let deepest = 0;
	const pending: Array<[unknown, number]> = [[value, 1]];
	while (pending.length > 0) {
		const [current, level] = pending.pop() as [unknown, number];
		if (Array.isArray(current)) {
			deepest = Math.max(deepest, level);
			for (const inner of current) pending.push([inner, level + 1]);
		} else if (isRecord(current)) {
			deepest = Math.max(deepest, level);
			for (const inner of Object.values(current)) pending.push([inner, level + 1]);
		}
	}
	return deepest;
}

function schemaFits(schema: unknown): boolean {
	if (schema === undefined) return true;
	let bytes: number;
	try {
		bytes = encoder.encode(JSON.stringify(schema)).length;
	} catch {
		return false;
	}
	return bytes <= EVER_AI_MAX_SCHEMA_BYTES && depth(schema) <= EVER_AI_MAX_SCHEMA_DEPTH;
}

/** A schema Ever Platform would refuse (`400 invalid_tool` / `invalid_parameter`), by what it belongs to. */
function unservableOf(body: Record<string, unknown>): string | null {
	if (Array.isArray(body.tools)) {
		for (const tool of body.tools) {
			const parameters = isRecord(tool) && isRecord(tool.function) ? tool.function.parameters : undefined;
			if (!schemaFits(parameters)) return 'tool_parameters_too_large';
		}
	}
	const format = body.response_format;
	if (isRecord(format) && format.type === 'json_schema' && isRecord(format.json_schema)) {
		if (!schemaFits(format.json_schema.schema)) return 'answer_schema_too_large';
	}
	return null;
}

function stopWithinBounds(stop: unknown): string | string[] | undefined {
	const fits = (value: unknown): value is string =>
		typeof value === 'string' && value.length > 0 && encoder.encode(value).length <= EVER_AI_MAX_STOP_BYTES;
	if (typeof stop === 'string') return fits(stop) ? stop : undefined;
	if (!Array.isArray(stop)) return undefined;
	const kept = stop.filter(fits).slice(0, EVER_AI_MAX_STOP_SEQUENCES);
	return kept.length > 0 ? kept : undefined;
}

/**
 * Brings a chat completion request body within what Ever Platform accepts.
 * Never throws; the input is not changed.
 */
export function prepareChatRequest(input: Record<string, unknown>, model?: string): PreparedRequest {
	const body: Record<string, unknown> = { ...input };
	const adjusted: string[] = [];
	const drop = (field: string) => {
		if (field in body) {
			delete body[field];
			adjusted.push(field);
		}
	};

	for (const field of ALWAYS_DROPPED) drop(field);

	if ('top_p' in body && body.top_p !== 1) drop('top_p');
	if (body.parallel_tool_calls === false) drop('parallel_tool_calls');
	if ('verbosity' in body && body.verbosity !== 'medium') drop('verbosity');
	if ('modalities' in body) {
		const modalities = body.modalities;
		const textOnly = Array.isArray(modalities) && modalities.length === 1 && modalities[0] === 'text';
		if (!textOnly) drop('modalities');
	}
	if ('service_tier' in body && body.service_tier !== 'auto' && body.service_tier !== 'default') {
		drop('service_tier');
	}
	if ('n' in body && body.n !== 1) {
		body.n = 1;
		adjusted.push('n');
	}

	// One bound for the answer's length: `max_tokens`, at most the cap.
	const hadCompletionTokens = 'max_completion_tokens' in body;
	const hadMaxTokens = 'max_tokens' in body;
	const before = body.max_tokens;
	const asked = clampTokens(body.max_completion_tokens) ?? clampTokens(body.max_tokens);
	delete body.max_completion_tokens;
	delete body.max_tokens;
	if (asked !== undefined) body.max_tokens = asked;
	if (hadCompletionTokens || (hadMaxTokens && before !== asked)) adjusted.push('max_tokens');

	if ('stop' in body) {
		const stop = stopWithinBounds(body.stop);
		if (stop === undefined) drop('stop');
		else if (JSON.stringify(stop) !== JSON.stringify(body.stop)) {
			body.stop = stop;
			adjusted.push('stop');
		}
	}

	if (Array.isArray(body.messages)) {
		let changed = false;
		body.messages = body.messages.map((message: unknown) => {
			if (!isRecord(message)) return message;
			const content = textContent(message.content);
			if (!content.changed) return message;
			changed = true;
			return { ...message, content: content.value };
		});
		if (changed) adjusted.push('messages');
	}

	if (model && typeof body.model !== 'string') body.model = model;

	// Always a stream: a whole answer has a shorter budget on Ever Platform and sends nothing until
	// it is done, where a stream is kept open by keep-alives for the full budget. The usage chunk
	// carries the credits Ever Platform debited.
	const stream = body.stream === true;
	const options = isRecord(body.stream_options) ? body.stream_options : {};
	body.stream = true;
	body.stream_options = { ...options, include_usage: true };

	return { body, stream, adjusted, unservable: unservableOf(body) };
}
