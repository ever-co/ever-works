import {
	EVER_AI_FREE_DAILY_LIMIT_CODE,
	EVER_AI_FREE_LIMIT_SCOPES,
	type EverAiFreeLimitScope,
	type EverAiUnavailableReason
} from '@ever-works/contracts';
import type { EverAiRefusalDetail } from '@ever-works/plugin';

/**
 * What an answer of Ever Platform that is not a success means for Ever AI.
 *
 * - `remember: true`: Ever AI is not available for now (`402`, `403`, `404`,
 *   `429`, `503`, `credits_exhausted`, a server error, no answer): the host
 *   stops offering it for a while and the settings say why. A daily allowance
 *   of free credits used up (`402 free_credits_daily_limit`) holds until the
 *   allowances start again (`until`), and a `429` or `503` until its
 *   `Retry-After` (at most 5 minutes, 1 minute without one), so nothing is
 *   sent before then.
 * - `remember: false`: only this request could not be served there (`400`,
 *   among them `unsupported_by_model`, `401`, `413`, `504 model_timeout`,
 *   ...): it goes to the installation's own keys, and the next one tries Ever
 *   AI again.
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
	/** What the refusal said beyond its reason (whose free allowance, no reset). */
	readonly detail?: EverAiRefusalDetail;
}

/** The longest a refusal may say Ever AI is unavailable for: a day and a bit. */
const MAX_UNTIL_MS = 26 * 60 * 60_000;

/** The longest a `Retry-After` of a `429` or `503` is honoured for. */
export const MAX_RETRY_AFTER_MS = 5 * 60_000;
/** How long a `429` or `503` without a usable `Retry-After` holds. */
export const DEFAULT_RETRY_AFTER_MS = 60_000;

/**
 * When a `Retry-After` header (delay in seconds, or an HTTP date) says Ever
 * Platform may answer again: at least a second ahead of `now`, at most
 * {@link MAX_RETRY_AFTER_MS}; `undefined` when there is none or it cannot be read.
 */
export function retryAfterAt(header: string | null | undefined, now: number): number | undefined {
	const value = header?.trim();
	if (!value) return undefined;
	const at = /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);
	if (!Number.isFinite(at)) return undefined;
	return Math.min(Math.max(at, now + 1000), now + MAX_RETRY_AFTER_MS);
}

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
	const fields = bodyFields(bodyText);
	if (!fields) return undefined;
	for (const key of RESET_KEYS) {
		const value = fields.error[key] ?? fields.body[key];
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

const RESET_KEYS = ['resets_at', 'reset_at', 'resetsAt'] as const;

/** Whether the refusal names a reset at all, readable or not. */
function namesReset(bodyText: string): boolean {
	const fields = bodyFields(bodyText);
	return fields !== undefined && RESET_KEYS.some((key) => (fields.error[key] ?? fields.body[key]) != null);
}

/** Whose daily allowance of free credits the refusal names (`error.scope`), when it is one Ever AI knows. */
export function refusalScope(bodyText: string): EverAiFreeLimitScope | undefined {
	const fields = bodyFields(bodyText);
	const scope = fields?.error.scope ?? fields?.body.scope;
	return (EVER_AI_FREE_LIMIT_SCOPES as readonly unknown[]).includes(scope)
		? (scope as EverAiFreeLimitScope)
		: undefined;
}

/** The error object of an OpenAI-shaped body (empty when there is none) and the body itself. */
function bodyFields(
	bodyText: string
): { readonly error: Record<string, unknown>; readonly body: Record<string, unknown> } | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(bodyText);
	} catch {
		return undefined;
	}
	if (typeof parsed !== 'object' || parsed === null) return undefined;
	const body = parsed as Record<string, unknown>;
	const error = typeof body.error === 'object' && body.error !== null ? (body.error as Record<string, unknown>) : {};
	return { error, body };
}

/**
 * The codes of a refusal by the consent gate (problem+json, `403`) that ask an
 * owner or admin of the paying organization: not enabled, revoked, or denied by
 * the installation's own policy.
 */
const CONSENT_CODES: ReadonlySet<string> = new Set(['integration_disabled', 'integration_revoked', 'denied_by_policy']);

/** The consent gate's code for an integration Ever Platform does not offer yet (its live switch is off). */
const NOT_OFFERED_YET = 'integration_not_available';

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

/** The host's own answer while it holds `unreachable` (a `503` that is not Ever Platform's). */
const HOST_UNREACHABLE = 'ever_ai_unreachable';
/** The host's own answer once Ever Platform refused the credential twice: the host holds it already. */
const HOST_CREDENTIAL_REFUSED = 'ever_ai_credential_refused';
/** The host's own answer while the paying organization has no link here: read from the states, not remembered. */
const HOST_NO_PAYER_LINK = 'ever_ai_no_payer_link';

/**
 * Classifies an answer whose status is not 2xx. `retryAfter` is its
 * `Retry-After` header, read on a `429` and a `503`.
 */
export function classifyRefusal(
	status: number,
	bodyText: string,
	now: number = Date.now(),
	retryAfter?: string | null
): Refusal {
	const code = refusalCode(bodyText);
	const withCode = <T extends object>(refusal: T): T & { code?: string } =>
		code === undefined ? refusal : { ...refusal, code };

	if (code === 'ever_ai_switched_off') {
		// The host's own answer while its switch is off: nothing to remember, the switch says it.
		return withCode({ reason: 'switched_off' as const, remember: false, status });
	}
	// The code is the one Ever Platform names; a `402` whose code speaks of a daily bound reads the same.
	if (code === EVER_AI_FREE_DAILY_LIMIT_CODE || (status === 402 && code !== undefined && /daily/i.test(code))) {
		// Free credits may not pay for it: a daily allowance is used up. Nothing is tried again before
		// the allowances start again. Without a reset (Ever Platform's own code and no reset field),
		// free credits do not pay there at all: the host keeps that for a while, as for credits spent.
		const scope = refusalScope(bodyText);
		const named = refusalResetAt(bodyText, now);
		const noReset = named === undefined && code === EVER_AI_FREE_DAILY_LIMIT_CODE && !namesReset(bodyText);
		const detail: EverAiRefusalDetail = {
			...(scope === undefined ? {} : { freeLimitScope: scope }),
			...(noReset ? { noReset: true } : {})
		};
		if (noReset) return withCode({ reason: 'free_daily_limit' as const, remember: true, status, detail });
		const until = named ?? nextUtcMidnight(now);
		return withCode({ reason: 'free_daily_limit' as const, remember: true, status, until, detail });
	}
	if (status === 402 || code === 'credits_exhausted') {
		return withCode({ reason: 'credits_exhausted' as const, remember: true, status });
	}
	if (status === 403) {
		if (code === HOST_NO_PAYER_LINK) {
			return withCode({ reason: 'no_payer_link' as const, remember: false, status });
		}
		if (code === 'installation_not_connected' || code === 'instance_pending_approval') {
			return withCode({ reason: 'not_connected' as const, remember: true, status });
		}
		if (code === NOT_OFFERED_YET) {
			// No one can enable it there yet: not the organization's doing.
			return withCode({ reason: 'not_offered' as const, remember: true, status });
		}
		if (code !== undefined && CONSENT_CODES.has(code)) {
			return withCode({ reason: 'not_consented' as const, remember: true, status });
		}
		return withCode({ reason: 'refused' as const, remember: true, status });
	}
	if (status === 404) {
		return withCode({ reason: 'not_offered' as const, remember: true, status });
	}
	if (code === HOST_CREDENTIAL_REFUSED) {
		// The host refused the credential twice already and holds it: nothing to remember again.
		return withCode({ reason: 'credential_refused' as const, remember: false, status });
	}
	if (status === 400 && code === 'unsupported_by_model') {
		// The model refused what this call asked of the answer's shape (a JSON format, a forced
		// tool call, stop sequences, a strict tool) before answering. Nothing was debited and no
		// cool-down started: this request goes to the own keys, the next one tries Ever AI again.
		return withCode({ reason: 'refused' as const, remember: false, status });
	}
	if (code === 'model_timeout') {
		// A whole answer ran out of the time Ever Platform gives one (debited nothing); Ever Platform
		// itself answers. This request goes to the own keys, the next one tries Ever AI again.
		return withCode({ reason: 'refused' as const, remember: false, status });
	}
	if (status === 429) {
		// Ever Platform asked to wait (the organization's rate, its concurrency, a cool-down after
		// failed calls, or the installation's own rate): nothing is sent before its Retry-After.
		const until = retryAfterAt(retryAfter, now) ?? now + DEFAULT_RETRY_AFTER_MS;
		return withCode({ reason: 'cooling_down' as const, remember: true, status, until });
	}
	if (status === 503 && code !== HOST_UNREACHABLE) {
		// Ever Platform answered, but cannot serve now (overloaded, the model not available, credits
		// that cannot be debited): nothing is sent before its Retry-After.
		const until = retryAfterAt(retryAfter, now) ?? now + DEFAULT_RETRY_AFTER_MS;
		return withCode({ reason: 'busy' as const, remember: true, status, until });
	}
	if (status >= 500) {
		return withCode({ reason: 'unreachable' as const, remember: true, status });
	}
	// 400, 401, 408, 409, 413, 422, ...: this request only.
	return withCode({ reason: 'refused' as const, remember: false, status });
}

/**
 * The credits a refusal says Ever Platform debited (`error.credits`, more than
 * 0): the call had started on the model. Such a request is not sent to the
 * installation's own keys: it would be paid twice.
 */
export function refusalCredits(bodyText: string): number | undefined {
	const credits = bodyFields(bodyText)?.error.credits;
	return typeof credits === 'number' && Number.isFinite(credits) && credits > 0 ? credits : undefined;
}

/** Ever Platform did not answer (a network failure, a timeout before any status). */
export function unreachable(): Refusal {
	return { reason: 'unreachable', remember: true };
}
