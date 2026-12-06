/**
 * What Ever Platform's hosted chat completions accept, and how a request an
 * OpenAI-compatible client built is brought within it BEFORE it is sent.
 *
 * The body is built from an allow-list ({@link EVER_AI_REQUEST_FIELDS}): the
 * model, the messages, the tools and the tool choice, the answer's format, its
 * limits (temperature, `max_tokens`, `stop`) and `stream`. That is what the
 * consent on Ever Platform covers; nothing else a client set (`user`,
 * `metadata`, `store`, `prompt_cache_key`, `safety_identifier`, a field not
 * known yet, ...) leaves the installation.
 *
 * Ever Platform refuses (`400 unsupported_parameter` / `unsupported_value`) a
 * field that would change the answer and that it cannot honour, and refuses a
 * request over a bound. Ever AI must never be the reason a request fails, so
 * nothing it would refuse is sent: such a field is left out, a bound is
 * clamped, an image part is replaced by a short text note. The caller learns
 * what was changed (`adjusted`), never the content.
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

/**
 * The only fields sent to Ever Platform (with `stream_options.include_usage`,
 * always set): what the consent covers. Every other field is left out.
 */
export const EVER_AI_REQUEST_FIELDS = [
	'model',
	'messages',
	'temperature',
	'max_tokens',
	'response_format',
	'tool_choice',
	'tools',
	'stop',
	'stream'
] as const;

const SENT: ReadonlySet<string> = new Set(EVER_AI_REQUEST_FIELDS);

/**
 * Whether a field left out asks nothing at this value, so leaving it out
 * changes nothing (one answer, no nucleus sampling, parallel tool calls
 * allowed, text only, the default verbosity or tier, an absent value). Any
 * other field left out is named in `adjusted`.
 */
function asksNothing(field: string, value: unknown): boolean {
	if (value === null || value === undefined) return true;
	switch (field) {
		case 'n':
		case 'top_p':
			return value === 1;
		case 'parallel_tool_calls':
			return value === true;
		case 'modalities':
			return Array.isArray(value) && value.length === 1 && value[0] === 'text';
		case 'verbosity':
			return value === 'medium';
		case 'service_tier':
			return value === 'auto' || value === 'default';
		case 'stream_options':
		case 'max_completion_tokens':
			// Read below: the usage is always asked for, and the bound becomes `max_tokens`.
			return true;
		default:
			return false;
	}
}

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
	const body: Record<string, unknown> = {};
	const adjusted: string[] = [];
	for (const [field, value] of Object.entries(input)) {
		if (SENT.has(field)) {
			// A field sent as `null` is an absent field (as Ever Platform reads it).
			if (value !== null && value !== undefined) body[field] = value;
		} else if (!asksNothing(field, value)) {
			adjusted.push(field);
		}
	}

	// One bound for the answer's length: `max_tokens`, at most the cap.
	const completionTokens = input.max_completion_tokens ?? undefined;
	const maxTokens = input.max_tokens ?? undefined;
	const asked = clampTokens(completionTokens) ?? clampTokens(maxTokens);
	delete body.max_tokens;
	if (asked !== undefined) body.max_tokens = asked;
	if (completionTokens !== undefined || (maxTokens !== undefined && maxTokens !== asked)) adjusted.push('max_tokens');

	if ('stop' in body) {
		const stop = stopWithinBounds(body.stop);
		if (stop === undefined) {
			delete body.stop;
			adjusted.push('stop');
		} else if (JSON.stringify(stop) !== JSON.stringify(body.stop)) {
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
	body.stream = true;
	body.stream_options = { include_usage: true };

	return { body, stream, adjusted, unservable: unservableOf(body) };
}
