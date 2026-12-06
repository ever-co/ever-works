import type { EverAiFreeLimitScope, EverAiUnavailableReason } from '@ever-works/contracts';

/**
 * EVER AI — the host service the Ever AI provider plugin reaches Ever
 * Platform's hosted chat completions through (`PluginContext.services.everAi`).
 *
 * The host holds the installation's Ever Connect credential and never hands
 * it to a plugin: {@link EverAiServiceRef.send} adds it to the one request it
 * makes, `POST <Ever Platform API>/v1/ai/chat/completions`. The host gives
 * this service to the Ever AI plugin only (no other plugin's context carries
 * it), and only in the process that holds the connection (the API).
 *
 * Absent when the process has no connection to Ever Platform: the plugin
 * then reports itself unavailable and the AI facade uses another provider.
 */
export interface EverAiServiceRef {
	/**
	 * Whether Ever AI can be used now, and why not. Cheap: read from memory
	 * (the switch, the connection, and the last refusal Ever Platform gave).
	 */
	status(): Promise<EverAiStatus>;
	/**
	 * Send one chat completion request body (JSON, already checked by the
	 * plugin) to Ever Platform and answer with its response as it came: an
	 * error status is an answer too. Rejects only when Ever Platform could not
	 * be reached (or `signal` aborted).
	 */
	send(request: EverAiSendRequest): Promise<Response>;
	/**
	 * Ever Platform refused (or could not be reached): stop offering Ever AI
	 * for a while, so the next calls go to the installation's own keys without
	 * a round trip, and the settings say why. `until` (epoch ms) is when Ever
	 * Platform said it may answer again (the reset of today's free credits);
	 * without it the host picks how long. `detail` is what the refusal said
	 * beyond its reason.
	 */
	refused(reason: EverAiUnavailableReason, until?: number, detail?: EverAiRefusalDetail): void;
	/**
	 * Ever AI did not answer one request: kept for Settings (the last time,
	 * why, and whether the installation's own keys were asked instead) and,
	 * when they were not, logged. Never the prompt or the answer.
	 */
	notAnswered(outcome: EverAiNotAnswered): void;
}

/** One request Ever AI did not answer. */
export interface EverAiNotAnswered {
	/** Why. */
	readonly reason: EverAiUnavailableReason;
	/** The code Ever Platform answered with, when it named one. */
	readonly code?: string;
	/**
	 * `true`: the request goes to the installation's own keys. `false`: Ever
	 * Platform had started the call and debits it (`credits`, when it said how
	 * many), so the request fails instead of being paid twice.
	 */
	readonly ownKeys: boolean;
	/** The credits Ever Platform debited for a call it could not finish. */
	readonly credits?: number;
}

/** What a refusal said beyond its reason. */
export interface EverAiRefusalDetail {
	/** With `free_daily_limit`: whose daily allowance of free credits is used up, when it said. */
	readonly freeLimitScope?: EverAiFreeLimitScope;
	/**
	 * With `free_daily_limit`: Ever Platform named no reset, so free credits do
	 * not pay for Ever AI there at all (only bought credits would).
	 */
	readonly noReset?: boolean;
}

export interface EverAiSendRequest {
	/** The request body, JSON. */
	readonly body: string;
	/** Whether the body asks for a stream (`text/event-stream` answer). */
	readonly stream: boolean;
	readonly signal?: AbortSignal;
}

export interface EverAiStatus {
	/** Ever AI can be used now. */
	readonly available: boolean;
	/** Why not, when it cannot. */
	readonly reason?: EverAiUnavailableReason;
}

/** The `code` every {@link EverAiUnavailableError} carries (read across bundles, where `instanceof` fails). */
export const EVER_AI_UNAVAILABLE_CODE = 'ever_ai_unavailable';

/**
 * Ever AI could not serve a request: the AI facade answers it with the
 * installation's own keys (another AI provider) instead. Thrown by the Ever AI
 * plugin; never shown to a person as a failure.
 */
export class EverAiUnavailableError extends Error {
	readonly code = EVER_AI_UNAVAILABLE_CODE;

	constructor(
		readonly reason: EverAiUnavailableReason,
		/** `true` when Ever AI is not available for now, `false` when only this request could not be served there. */
		readonly remembered: boolean,
		message?: string
	) {
		super(message ?? `Ever AI is not available (${reason})`);
		this.name = 'EverAiUnavailableError';
	}
}

/** The `code` of an {@link EverAiFailedError}. */
export const EVER_AI_FAILED_CODE = 'ever_ai_failed';

/**
 * Ever AI started a request and could not finish it, and Ever Platform debits
 * what the call used (`credits`, when it said how many): the request is NOT
 * answered with the installation's own keys (it would be paid twice). The AI
 * facade lets it fail like any provider's error.
 */
export class EverAiFailedError extends Error {
	readonly code = EVER_AI_FAILED_CODE;

	constructor(
		/** Ever Platform's code (`model_timeout`, `model_upstream`, ...), or why the answer is incomplete. */
		readonly failure: string | undefined,
		/** The credits Ever Platform debited, when it said. */
		readonly credits: number | undefined
	) {
		super(
			`Ever AI could not finish this answer${failure ? ` (${failure})` : ''}. ` +
				(credits === undefined
					? 'Ever Platform charges the organization for what the call used'
					: `Ever Platform debited ${credits} credits for what the call used`) +
				", so it is not sent to the installation's own AI keys again. Try it again."
		);
		this.name = 'EverAiFailedError';
	}
}

/**
 * Whether `error` is an {@link EverAiUnavailableError}. By shape, not by
 * class: a plugin bundles its own copy of this package.
 */
export function isEverAiUnavailableError(error: unknown): error is EverAiUnavailableError {
	return (
		typeof error === 'object' &&
		error !== null &&
		(error as { code?: unknown }).code === EVER_AI_UNAVAILABLE_CODE &&
		typeof (error as { reason?: unknown }).reason === 'string'
	);
}
