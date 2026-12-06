/**
 * Ever AI: chat completions a self-hosted installation connected to Ever
 * Platform sends to Ever Platform (`POST /v1/ai/chat/completions`), which
 * calls the model and debits the credits of the organization that connected
 * the installation. Nothing is paid on the installation: its usage rows say
 * what Ever Platform debited (`usage.credits`, 1 credit = 1 US cent) and no
 * local credit is spent for them.
 *
 * Ever AI never blocks the software: while it is not available (switched off,
 * not connected, not consented on Ever Platform, out of credits, refused or
 * unreachable) the installation uses its own AI keys and says why.
 */

/** The plugin id of the Ever AI provider (`packages/plugins/ever-ai`). */
export const EVER_AI_PLUGIN_ID = 'ever-ai';

/**
 * The Ever Platform consent integration Ever AI needs ("Hosted chat
 * completions"): prompts leave the installation. An owner or admin of the
 * organization that connected the installation enables it for that
 * organization's own tenant link; until Ever Platform reports it enabled
 * there, no prompt is sent.
 */
export const EVER_AI_INTEGRATION_KEY = 'hosted_models';

/** True for usage the Ever AI provider recorded: Ever Platform paid the model and debited its own credits. */
export function isEverAiPluginId(pluginId: unknown): boolean {
	return pluginId === EVER_AI_PLUGIN_ID;
}

/**
 * Why Ever AI is not used right now:
 * - `switched_off`: `EVER_CONNECT_EVER_AI_ENABLED` (or `EVER_CONNECT_ENABLED`) is off on this installation;
 * - `not_connected`: the installation is not connected to Ever Platform;
 * - `not_offered`: Ever Platform does not serve hosted chat completions (`404`);
 * - `not_consented`: the organization that connected the installation has not
 *   enabled "Hosted chat completions" for its link on Ever Platform (`403`);
 * - `no_payer_link`: the organization that connected the installation has no
 *   tenant link here (no Organization of the installation is linked to it), so
 *   there is nothing to enable hosted chat completions on: an Organization must
 *   be linked to it first. Ever AI stays off;
 * - `credits_exhausted`: the organization's credits on Ever Platform are spent (`402`);
 * - `free_daily_limit`: a daily allowance of free community credits on Ever AI
 *   is used up (`402 free_credits_daily_limit`; the organization's, the one
 *   its creator's organizations share, or Ever Platform's): Ever AI is tried
 *   again when the allowances start again (the reset Ever Platform names, else
 *   the next midnight UTC), and buying credits on Ever Platform removes the
 *   daily limit. Without a reset, free credits do not pay for Ever AI there at
 *   all: tried again after a while, like `credits_exhausted`;
 * - `cooling_down`: Ever Platform asked to wait (`429`: too many requests, or
 *   the organization's last calls failed): nothing is sent until its
 *   `Retry-After` (at most 5 minutes, 1 minute without one);
 * - `busy`: Ever Platform answered that it cannot serve now (`503`: overloaded,
 *   the model not available, credits that cannot be debited): nothing is sent
 *   until its `Retry-After` (at most 5 minutes, 1 minute without one);
 * - `credential_refused`: Ever Platform refused the installation's credential
 *   (`401`) again after one new token: held for 10 minutes, so prompts are not
 *   sent twice (plus a token request) on every call;
 * - `refused`: Ever Platform refused the installation otherwise (another `403`);
 * - `unreachable`: Ever Platform did not answer, or answered with a server error.
 */
export const EVER_AI_UNAVAILABLE_REASONS = [
	'switched_off',
	'not_connected',
	'not_offered',
	'not_consented',
	'no_payer_link',
	'credits_exhausted',
	'free_daily_limit',
	'cooling_down',
	'busy',
	'credential_refused',
	'refused',
	'unreachable'
] as const;
export type EverAiUnavailableReason = (typeof EVER_AI_UNAVAILABLE_REASONS)[number];

/** What the person is told, per reason, next to "your own AI keys are used instead". */
export const EVER_AI_UNAVAILABLE_MESSAGES: Readonly<Record<EverAiUnavailableReason, string>> = Object.freeze({
	switched_off: 'Ever AI is switched off on this installation.',
	not_connected: 'This installation is not connected to Ever Platform.',
	not_offered: 'Ever Platform does not offer Ever AI right now.',
	not_consented:
		'The organization that connected this installation has not enabled hosted chat completions for it on Ever Platform. An owner or admin of that organization enables them for its link on app.ever.co; that consent covers every AI request this installation sends, whatever the organization or user here that sends it.',
	no_payer_link:
		'No Organization of this installation is linked to the organization that connected it on Ever Platform, so there is no link to enable hosted chat completions on. Link an Organization here to that organization (Settings → Ever Platform → Organization link, with a link code from app.ever.co); then an owner or admin of that organization enables hosted chat completions for the link.',
	credits_exhausted: "The organization's Ever Platform credits are used up for now.",
	free_daily_limit:
		'A daily allowance of free Ever AI credits is used up; it starts again at midnight UTC. Buying credits on Ever Platform removes this daily limit.',
	cooling_down:
		'Ever Platform asked this installation to wait before it sends more AI requests (too many requests, or the last ones failed). Ever AI is tried again in a few minutes.',
	busy: 'Ever Platform is busy and cannot answer AI requests right now. Ever AI is tried again in a few minutes.',
	credential_refused:
		"Ever Platform did not accept this installation's credential, even with a new token. Ever AI is tried again in 10 minutes; if this lasts, reconnect the installation in Settings → Ever Platform.",
	refused: 'Ever Platform refused the request.',
	unreachable: 'Ever Platform could not be reached.'
});

/**
 * The code of Ever Platform's `402` when free community credits may not pay
 * for this request: a daily allowance is used up. The body has the shape of
 * `credits_exhausted` plus `error.scope` (whose allowance), `error.resets_at`
 * (the next 00:00 UTC; absent when free credits do not pay there at all) and
 * `error.billing_url`.
 */
export const EVER_AI_FREE_DAILY_LIMIT_CODE = 'free_credits_daily_limit';

/**
 * Whose daily allowance of free credits a `402 free_credits_daily_limit`
 * names (`error.scope`): the organization's, the one shared by every
 * organization of the person who created it, or Ever Platform's own.
 */
export const EVER_AI_FREE_LIMIT_SCOPES = ['organization', 'person', 'platform'] as const;
export type EverAiFreeLimitScope = (typeof EVER_AI_FREE_LIMIT_SCOPES)[number];

/** What a `402 free_credits_daily_limit` said, as Settings shows it. */
export interface EverAiFreeLimitView {
	/** Whose daily allowance is used up; `null` when the answer did not say. */
	readonly scope: EverAiFreeLimitScope | null;
	/**
	 * When the allowances start again (ISO 8601, UTC); `null` when Ever
	 * Platform named none: free credits do not pay for Ever AI there at all.
	 */
	readonly resetsAt: string | null;
}

/**
 * The monthly credits a self-hosted Ever Works plan on Ever Platform includes
 * for Ever AI (granted the first time the organization uses it each month).
 * Keyed by the plan code of the entitlement document.
 */
export const EVER_AI_PLAN_MONTHLY_CREDITS: Readonly<Record<string, number>> = Object.freeze({
	'selfhosted:works:small_business': 3000,
	'selfhosted:works:enterprise': 25000
});

/** The monthly Ever AI credits of a plan code, or `null` when the plan includes none or is unknown. */
export function everAiMonthlyCreditsOf(planCode: string | null | undefined): number | null {
	if (typeof planCode !== 'string' || planCode === '') return null;
	return Object.prototype.hasOwnProperty.call(EVER_AI_PLAN_MONTHLY_CREDITS, planCode)
		? (EVER_AI_PLAN_MONTHLY_CREDITS[planCode] ?? null)
		: null;
}

/** The last request Ever AI did not answer on this replica, as Settings shows it. */
export interface EverAiNotAnsweredView {
	/** When (ISO 8601, UTC). */
	readonly at: string;
	/** Why. */
	readonly reason: EverAiUnavailableReason;
	/**
	 * `true`: it was sent to the installation's own AI keys instead. `false`:
	 * Ever Platform had started the call and debits it, so it failed rather
	 * than be paid twice.
	 */
	readonly ownKeys: boolean;
	/** With `ownKeys: false`: the credits Ever Platform debited, when it said; else `null`. */
	readonly credits: number | null;
}

/** Ever AI as Settings → Ever Platform shows it (part of the licence summary). */
export interface EverAiSummaryView {
	/** The switch is on and the installation is connected: Ever AI is listed among the AI providers. */
	readonly offered: boolean;
	/** The plan's monthly credits, from the stored entitlement document; `null` when unknown. */
	readonly monthlyCredits: number | null;
	/**
	 * The organization's credit balance on Ever Platform. Always `null` for
	 * now: Ever Platform has no balance read for an installation yet.
	 */
	readonly balance: number | null;
	/** Why Ever AI is not used right now; `null` while it is. */
	readonly unavailableReason: EverAiUnavailableReason | null;
	/**
	 * With `free_daily_limit`: whose allowance is used up and when it starts
	 * again. `null` (or absent) otherwise.
	 */
	readonly freeLimit?: EverAiFreeLimitView | null;
	/**
	 * The last request Ever AI did not answer since the API started (per
	 * replica, in memory); `null` (or absent) when there was none.
	 */
	readonly lastNotAnswered?: EverAiNotAnsweredView | null;
}
