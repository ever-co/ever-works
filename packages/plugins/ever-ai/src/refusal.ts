import { EVER_AI_FREE_DAILY_LIMIT_CODE, type EverAiUnavailableReason } from '@ever-works/contracts';

/**
 * What an answer of Ever Platform that is not a success means for Ever AI.
 *
 * - `remember: true`: Ever AI is not available for now (`402`, `403`, `404`,
 *   `credits_exhausted`, a server error, no answer): the host stops offering
 *   it for a while and the settings say why. Today's free credits spent
 *   (`402 free_credits_daily_limit`) holds until they come back (`until`), so
 *   nothing retries before then.
 * - `remember: false`: only this request could not be served there (`400`,
 *   among them `unsupported_by_model`, `401`, `413`, `429`, ...): it goes to
 *   the installation's own keys, and the next one tries Ever AI again.
 *
 * Either way the request is answered by the installation's own keys: Ever AI
 * never blocks the software.
 */
export interface Refusal {
	readonly reason: EverAiUnavailableReason;
	readonly remember: boolean;
	/** The status Ever Platform answered with; absent when it did not answer. */
	readonly status?: number;
	/** The refusal's code (`credits_exhausted`, `integration_disabled`, ...), when it named one. */
	readonly code?: string;
	/** When Ever Platform may answer again (epoch ms), when the refusal says so. */
	readonly until?: number;
}

/** The longest a refusal may say Ever AI is unavailable for: a day and a bit. */
const MAX_UNTIL_MS = 26 * 60 * 60_000;

/** The next midnight UTC after `now`: when a UTC day's free credits come back. */
export function nextUtcMidnight(now: number): number {
	const date = new Date(now);
	return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
}

/**
 * When the refusal says Ever Platform may answer again: `resets_at` (or
 * `reset_at`, `resetsAt`) of the error or of the body, an ISO 8601 time or
 * epoch seconds, kept only when it is ahead of `now` and within a day.
 */
export function refusalResetAt(bodyText: string, now: number): number | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(bodyText);
	} catch {
		return undefined;
	}
	if (typeof parsed !== 'object' || parsed === null) return undefined;
	const record = parsed as Record<string, unknown>;
	const nested =
		typeof record.error === 'object' && record.error !== null ? (record.error as Record<string, unknown>) : {};
	for (const key of ['resets_at', 'reset_at', 'resetsAt']) {
		const value = nested[key] ?? record[key];
		const at =
			typeof value === 'string' && value.length <= 40
				? Date.parse(value)
				: typeof value === 'number' && Number.isFinite(value)
					? value * 1000
					: Number.NaN;
		if (Number.isFinite(at) && at > now && at <= now + MAX_UNTIL_MS) return at;
	}
	return undefined;
}

/** The codes of a refusal by the consent gate (problem+json, `403`). */
const CONSENT_CODES: ReadonlySet<string> = new Set([
	'integration_disabled',
	'integration_revoked',
	'denied_by_policy',
	'integration_not_available'
]);

/**
 * The refusal's code: `error.code` of an OpenAI-shaped body, or `code` of a
 * problem+json body. Never more than a short identifier is kept.
 */
export function refusalCode(bodyText: string): string | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(bodyText);
	} catch {
		return undefined;
	}
	if (typeof parsed !== 'object' || parsed === null) return undefined;
	const record = parsed as Record<string, unknown>;
	const nested =
		typeof record.error === 'object' && record.error !== null ? (record.error as Record<string, unknown>) : null;
	const code = nested?.code ?? record.code;
	return typeof code === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(code) ? code : undefined;
}

/** Classifies an answer whose status is not 2xx. */
export function classifyRefusal(status: number, bodyText: string, now: number = Date.now()): Refusal {
	const code = refusalCode(bodyText);
	const withCode = <T extends object>(refusal: T): T & { code?: string } =>
		code === undefined ? refusal : { ...refusal, code };

	if (code === 'ever_ai_switched_off') {
		// The host's own answer while its switch is off: nothing to remember, the switch says it.
		return withCode({ reason: 'switched_off' as const, remember: false, status });
	}
	// The code is the one Ever Platform names; a `402` whose code speaks of a daily bound reads the same.
	if (code === EVER_AI_FREE_DAILY_LIMIT_CODE || (status === 402 && code !== undefined && /daily/i.test(code))) {
		// Today's free credits are spent: nothing is tried again before they come back.
		const until = refusalResetAt(bodyText, now) ?? nextUtcMidnight(now);
		return withCode({ reason: 'free_daily_limit' as const, remember: true, status, until });
	}
	if (status === 402 || code === 'credits_exhausted') {
		return withCode({ reason: 'credits_exhausted' as const, remember: true, status });
	}
	if (status === 403) {
		if (code === 'installation_not_connected' || code === 'instance_pending_approval') {
			return withCode({ reason: 'not_connected' as const, remember: true, status });
		}
		if (code !== undefined && CONSENT_CODES.has(code)) {
			return withCode({ reason: 'not_consented' as const, remember: true, status });
		}
		return withCode({ reason: 'refused' as const, remember: true, status });
	}
	if (status === 404) {
		return withCode({ reason: 'not_offered' as const, remember: true, status });
	}
	if (status === 400 && code === 'unsupported_by_model') {
		// The model refused what this call asked of the answer's shape (a JSON format, a forced
		// tool call, stop sequences, a strict tool) before answering. Nothing was debited and no
		// cool-down started: this request goes to the own keys, the next one tries Ever AI again.
		return withCode({ reason: 'refused' as const, remember: false, status });
	}
	if (status >= 500) {
		return withCode({ reason: 'unreachable' as const, remember: true, status });
	}
	// 400, 401, 408, 409, 413, 422, 429, ...: this request only.
	return withCode({ reason: 'refused' as const, remember: false, status });
}

/** Ever Platform did not answer (a network failure, a timeout before any status). */
export function unreachable(): Refusal {
	return { reason: 'unreachable', remember: true };
}
