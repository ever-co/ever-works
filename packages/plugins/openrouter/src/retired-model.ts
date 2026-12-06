import type { PluginSettings } from '@ever-works/plugin';

/**
 * Retired-model safety net: the pieces that decide whether a failed OpenRouter
 * call may be retried once on this plugin's code default.
 *
 * A deployment can pin a model id in a Secret (`PLUGIN_OPENROUTER_*_MODEL`) or
 * in saved plugin settings, and nothing tells it when the vendor shuts that
 * model down (openai/gpt-5-nano, gpt-5-mini and gpt-5 stop on 2026-12-11).
 * Without this, every AI call of that deployment fails from that day until a
 * person edits the setting.
 */

/** A settings tier this plugin has a code default for. */
export type ModelTier = 'default' | 'simple' | 'medium' | 'complex';

/** The settings field that configures each tier. */
export const TIER_SETTING_FIELDS: Readonly<Record<ModelTier, string>> = {
	default: 'defaultModel',
	simple: 'simpleModel',
	medium: 'mediumModel',
	complex: 'complexModel'
};

/** The setting that turns the safety net off (`false`); anything else leaves it on. */
export const RETIRED_MODEL_FALLBACK_SETTING = 'retiredModelFallback';

/**
 * How OpenRouter says a model id is gone, as the OpenAI SDK reports it
 * (`<status> <error.message>`, the body being `{ error: { code, message } }`,
 * https://openrouter.ai/docs/api-reference/errors):
 *
 * - `400 <id> is not a valid model ID`: the id is no longer in the catalogue
 *   (probed in apps/web/e2e/flow-plugin-ai-models-catalogue.spec.ts).
 * - `404 No endpoints found for <id>.`: still listed, but no provider serves
 *   it any more (how OpenRouter reports a withdrawn model; see
 *   packages/agent/src/demo/demo-ai-policy.ts).
 * - a "model ... does not exist / not found / deprecated / retired" text on a
 *   400, 404 or 410, for a provider error OpenRouter passes through.
 *
 * Other 404s are NOT a retired model and must not switch models: "No
 * endpoints found matching your data policy" (account privacy settings), "No
 * endpoints found that support tool use" / "... image input" (a capability
 * the request needs), "No allowed providers are available for the selected
 * model" (provider restrictions). The patterns below leave all of them out.
 */
const RETIRED_MODEL_MESSAGES: readonly RegExp[] = [
	/\bis not a valid model id\b/i,
	/\bno endpoints found for\b/i,
	/\bmodel\b[^\n]*?\b(?:does not exist|not found|no longer (?:available|supported)|(?:has been|was|is) (?:deprecated|retired|removed))\b/i
];

/**
 * The statuses a retired model is reported with. Auth (401), credits (402),
 * moderation and guardrails (403), timeouts (408), rate limits (429) and
 * upstream failures (5xx) never qualify, whatever their message says.
 */
const RETIRED_MODEL_STATUSES: ReadonlySet<number> = new Set([400, 404, 410]);

/** How deep to follow `cause` (a wrapper around the SDK error). */
const MAX_CAUSE_DEPTH = 4;

function statusOf(error: Error): number | undefined {
	const e = error as Error & { status?: unknown; response?: { status?: unknown }; code?: unknown };
	for (const raw of [e.status, e.response?.status, e.code]) {
		if (typeof raw === 'number' && Number.isInteger(raw)) return raw;
		if (typeof raw === 'string' && /^\d{3}$/.test(raw)) return Number(raw);
	}
	// The OpenAI SDK starts its message with the status: "404 No endpoints found for …".
	const lead = /^(\d{3})\s/.exec(error.message);
	return lead ? Number(lead[1]) : undefined;
}

function messagesOf(error: Error): string[] {
	const body = (error as Error & { error?: { message?: unknown } }).error;
	const out = [error.message];
	if (body && typeof body.message === 'string') out.push(body.message);
	return out;
}

/**
 * True when `error` (or an error it wraps as `cause`) is OpenRouter saying the
 * requested model does not exist or is no longer served.
 */
export function isRetiredModelError(error: unknown): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth++) {
		const status = statusOf(current);
		if (
			status !== undefined &&
			RETIRED_MODEL_STATUSES.has(status) &&
			messagesOf(current).some((text) => RETIRED_MODEL_MESSAGES.some((re) => re.test(text)))
		) {
			return true;
		}
		current = (current as Error & { cause?: unknown }).cause;
	}
	return false;
}

function isTier(value: unknown): value is ModelTier {
	return typeof value === 'string' && Object.prototype.hasOwnProperty.call(TIER_SETTING_FIELDS, value);
}

/**
 * The tier whose configured model is `model`, or `undefined` when no tier
 * setting names it (the caller asked for that model by name, so it is not
 * swapped for another one).
 *
 * When several tiers name the same model, the call's own complexity wins
 * (`hint`, when the caller passed one), then `defaultModel` (what a call
 * without a complexity runs on), then simple, medium, complex.
 */
export function configuredTierOf(
	model: string,
	settings: PluginSettings | undefined,
	hint?: unknown
): ModelTier | undefined {
	const s = settings ?? {};
	const names = (tier: ModelTier) => s[TIER_SETTING_FIELDS[tier]] === model;
	if (isTier(hint) && names(hint)) return hint;
	return (['default', 'simple', 'medium', 'complex'] as const).find(names);
}

/** OpenRouter's free variants: falling back from one would start charging for the call. */
export function isFreeModelId(model: string): boolean {
	return model.length > ':free'.length && model.endsWith(':free');
}

/** False only when the settings turn the safety net off. */
export function isRetiredModelFallbackEnabled(settings: PluginSettings | undefined): boolean {
	return settings?.[RETIRED_MODEL_FALLBACK_SETTING] !== false;
}
