import type { EverAiUnavailableReason } from '@ever-works/contracts';

/**
 * What an answer of Ever Platform that is not a success means for Ever AI.
 *
 * - `remember: true`: Ever AI is not available for now (`402`, `403`, `404`,
 *   `credits_exhausted`, a server error, no answer): the host stops offering
 *   it for a while and the settings say why.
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
export function classifyRefusal(status: number, bodyText: string): Refusal {
	const code = refusalCode(bodyText);
	const withCode = <T extends object>(refusal: T): T & { code?: string } =>
		code === undefined ? refusal : { ...refusal, code };

	if (code === 'ever_ai_switched_off') {
		// The host's own answer while its switch is off: nothing to remember, the switch says it.
		return withCode({ reason: 'switched_off' as const, remember: false, status });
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
