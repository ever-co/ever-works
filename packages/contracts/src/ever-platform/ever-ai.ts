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
 * - `credits_exhausted`: the organization's credits on Ever Platform are spent (`402`);
 * - `free_daily_limit`: the organization spent today's free community credits on
 *   Ever AI (`402 free_credits_daily_limit`): Ever AI is tried again when they
 *   come back (the reset Ever Platform names, else the next midnight UTC), and
 *   buying credits on Ever Platform removes the daily limit;
 * - `refused`: Ever Platform refused the installation otherwise (another `403`);
 * - `unreachable`: Ever Platform did not answer, or answered with a server error.
 */
export const EVER_AI_UNAVAILABLE_REASONS = [
	'switched_off',
	'not_connected',
	'not_offered',
	'not_consented',
	'credits_exhausted',
	'free_daily_limit',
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
		'The organization that connected this installation has not enabled hosted chat completions for it on Ever Platform.',
	credits_exhausted: "The organization's Ever Platform credits are used up for now.",
	free_daily_limit:
		"Today's free Ever AI credits of the organization are used up; they come back at midnight UTC. Buying credits on Ever Platform removes this daily limit.",
	refused: 'Ever Platform refused the request.',
	unreachable: 'Ever Platform could not be reached.'
});

/**
 * The code of Ever Platform's `402` when an organization spent the free
 * community credits it may spend on Ever AI in one UTC day. The body has the
 * shape of `credits_exhausted` plus when the allowance comes back.
 */
export const EVER_AI_FREE_DAILY_LIMIT_CODE = 'free_credits_daily_limit';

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
	 * When Ever AI is tried again (ISO 8601, UTC), when that is known: the
	 * reset of today's free credits (`free_daily_limit`). Absent otherwise.
	 */
	readonly availableAgainAt?: string | null;
}
