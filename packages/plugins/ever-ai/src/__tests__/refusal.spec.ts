import { describe, expect, it } from 'vitest';
import {
	classifyRefusal,
	DEFAULT_RETRY_AFTER_MS,
	MAX_RETRY_AFTER_MS,
	nextUtcMidnight,
	refusalCode,
	refusalResetAt,
	retryAfterAt,
	unreachable
} from '../refusal';

/**
 * Every answer of Ever Platform that is not a success means Ever AI does not
 * answer: for now (remembered: the next requests go to the installation's own
 * keys at once), or for this request only.
 */
const openAi = (code: string) => JSON.stringify({ error: { message: 'x', type: 'invalid_request_error', code } });
const problem = (code: string) => JSON.stringify({ type: 'about:blank', title: 'x', status: 403, code });

describe('classifyRefusal', () => {
	it.each([
		[402, openAi('credits_exhausted'), 'credits_exhausted', true],
		[402, '', 'credits_exhausted', true],
		[429, openAi('credits_exhausted'), 'credits_exhausted', true],
		[403, problem('integration_disabled'), 'not_consented', true],
		[403, problem('integration_revoked'), 'not_consented', true],
		[403, problem('denied_by_policy'), 'not_consented', true],
		// Not offered there yet (the live switch is off): no one can enable it, not the organization's doing.
		[403, problem('integration_not_available'), 'not_offered', true],
		[403, openAi('installation_not_connected'), 'not_connected', true],
		// The host's own answer: the paying organization has no link here (read from the states).
		[403, openAi('ever_ai_no_payer_link'), 'no_payer_link', false],
		[403, problem('instance_pending_approval'), 'not_connected', true],
		[403, openAi('something_else'), 'refused', true],
		[403, 'not json', 'refused', true],
		[404, problem('module_disabled'), 'not_offered', true],
		[500, '', 'unreachable', true],
		[502, openAi('upstream_error'), 'unreachable', true],
		[503, '', 'busy', true],
		[503, openAi('overloaded'), 'busy', true],
		[503, openAi('ever_ai_unreachable'), 'unreachable', true],
		[429, openAi('cooling_down'), 'cooling_down', true],
		[429, problem('rate_limited'), 'cooling_down', true]
	] as const)('%i %s: %s, remembered', (status, body, reason, remember) => {
		expect(classifyRefusal(status, body)).toMatchObject({ reason, remember, status });
	});

	it.each([
		// The model refused what a constrained call asked of the answer: nothing debited, no cool-down.
		[400, openAi('unsupported_by_model')],
		[400, openAi('unsupported_parameter')],
		[400, openAi('unsupported_value')],
		[400, openAi('provider_refused')],
		[401, openAi('token_invalid')],
		[408, ''],
		[409, ''],
		[413, openAi('request_too_large')],
		[422, '']
	] as const)('%i %s: this request only, never remembered', (status, body) => {
		expect(classifyRefusal(status, body)).toMatchObject({ reason: 'refused', remember: false, status });
	});

	it("the host's own 401 once the credential was refused twice: why, and nothing to remember again (the host holds it)", () => {
		expect(classifyRefusal(401, openAi('ever_ai_credential_refused'))).toMatchObject({
			reason: 'credential_refused',
			remember: false,
			status: 401
		});
	});

	describe('429 and 503 hold until their Retry-After', () => {
		const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);

		it('seconds or an HTTP date, at least a second, at most five minutes', () => {
			expect(retryAfterAt('30', NOW)).toBe(NOW + 30_000);
			expect(retryAfterAt(' 30 ', NOW)).toBe(NOW + 30_000);
			expect(retryAfterAt('0', NOW)).toBe(NOW + 1000);
			expect(retryAfterAt('86400', NOW)).toBe(NOW + MAX_RETRY_AFTER_MS);
			expect(retryAfterAt(new Date(NOW + 120_000).toUTCString(), NOW)).toBe(NOW + 120_000);
			expect(retryAfterAt(new Date(NOW - 120_000).toUTCString(), NOW)).toBe(NOW + 1000);
			expect(retryAfterAt('soon', NOW)).toBeUndefined();
			expect(retryAfterAt('', NOW)).toBeUndefined();
			expect(retryAfterAt(null, NOW)).toBeUndefined();
		});

		it('a 429 (a cool-down, a rate) is remembered until its Retry-After', () => {
			expect(classifyRefusal(429, openAi('cooling_down'), NOW, '45')).toMatchObject({
				reason: 'cooling_down',
				remember: true,
				until: NOW + 45_000,
				code: 'cooling_down'
			});
		});

		it('a 503 Ever Platform answered is busy until its Retry-After', () => {
			expect(classifyRefusal(503, openAi('ledger_unavailable'), NOW, '600')).toMatchObject({
				reason: 'busy',
				remember: true,
				until: NOW + MAX_RETRY_AFTER_MS
			});
		});

		it('without a Retry-After: a minute', () => {
			expect(classifyRefusal(429, openAi('rate_limit_exceeded'), NOW).until).toBe(NOW + DEFAULT_RETRY_AFTER_MS);
			expect(classifyRefusal(503, '', NOW, 'later').until).toBe(NOW + DEFAULT_RETRY_AFTER_MS);
		});
	});

	describe('a daily allowance of free credits used up (402 free_credits_daily_limit)', () => {
		const NOW = Date.UTC(2026, 11, 6, 13, 30);
		const daily = (extra: Record<string, unknown> = {}) =>
			JSON.stringify({
				error: { message: 'x', type: 'insufficient_quota', code: 'free_credits_daily_limit', ...extra }
			});

		it('remembered until the reset Ever Platform names, with whose allowance it was', () => {
			const resetsAt = '2026-12-07T00:00:00Z';
			expect(
				classifyRefusal(
					402,
					daily({ resets_at: resetsAt, scope: 'person', billing_url: 'https://app.ever.co/o/billing' }),
					NOW
				)
			).toEqual({
				reason: 'free_daily_limit',
				remember: true,
				status: 402,
				code: 'free_credits_daily_limit',
				until: Date.parse(resetsAt),
				detail: { freeLimitScope: 'person' }
			});
			for (const scope of ['organization', 'person', 'platform'] as const) {
				expect(classifyRefusal(402, daily({ resets_at: resetsAt, scope }), NOW).detail).toEqual({
					freeLimitScope: scope
				});
			}
			// A scope Ever AI does not know is not passed on.
			expect(classifyRefusal(402, daily({ resets_at: resetsAt, scope: 'galaxy' }), NOW).detail).toEqual({});
		});

		it('a reset it cannot use (past, more than a day ahead, unreadable): the next midnight UTC', () => {
			const midnight = Date.UTC(2026, 11, 7);
			expect(nextUtcMidnight(NOW)).toBe(midnight);
			for (const resets_at of ['2026-12-06T00:00:00Z', '2026-12-09T00:00:00Z', 'soon']) {
				const refusal = classifyRefusal(402, daily({ resets_at }), NOW);
				expect(refusal.until).toBe(midnight);
				expect(refusal.detail?.noReset).toBeUndefined();
			}
		});

		it('no reset at all: free credits do not pay there, so it is held like credits spent (the host decides how long)', () => {
			const refusal = classifyRefusal(402, daily({ scope: 'platform' }), NOW);
			expect(refusal).toEqual({
				reason: 'free_daily_limit',
				remember: true,
				status: 402,
				code: 'free_credits_daily_limit',
				detail: { freeLimitScope: 'platform', noReset: true }
			});
			expect(refusal.until).toBeUndefined();
			expect(classifyRefusal(402, daily({ resets_at: null }), NOW).detail).toEqual({ noReset: true });
		});

		it('the reset may be epoch seconds, on the error or the body', () => {
			const at = NOW + 60 * 60_000;
			expect(refusalResetAt(daily({ resets_at: at / 1000 }), NOW)).toBe(at);
			expect(refusalResetAt(JSON.stringify({ code: 'free_credits_daily_limit', reset_at: at / 1000 }), NOW)).toBe(
				at
			);
			expect(refusalResetAt('not json', NOW)).toBeUndefined();
		});

		it('a 402 whose code speaks of a daily bound reads the same (the next midnight UTC without a reset); any other 402 is credits used up', () => {
			const refusal = classifyRefusal(402, openAi('free_credits_daily_limit_reached'), NOW);
			expect(refusal.reason).toBe('free_daily_limit');
			expect(refusal.until).toBe(Date.UTC(2026, 11, 7));
			expect(classifyRefusal(402, openAi('something_new'), NOW).reason).toBe('credits_exhausted');
		});
	});

	it('504 model_timeout (a whole answer out of its time, nothing debited): this request only; a bare 504 is not answering', () => {
		expect(classifyRefusal(504, openAi('model_timeout'))).toMatchObject({
			reason: 'refused',
			remember: false,
			status: 504,
			code: 'model_timeout'
		});
		expect(classifyRefusal(504, '<html>Gateway Timeout</html>')).toMatchObject({
			reason: 'unreachable',
			remember: true
		});
	});

	it("the host's own answer while its switch is off is not remembered", () => {
		expect(classifyRefusal(403, openAi('ever_ai_switched_off'))).toMatchObject({
			reason: 'switched_off',
			remember: false
		});
	});

	it('keeps the code, never more than a short identifier', () => {
		expect(classifyRefusal(402, openAi('credits_exhausted')).code).toBe('credits_exhausted');
		expect(refusalCode(openAi('a'.repeat(65)))).toBeUndefined();
		expect(refusalCode(openAi('has spaces'))).toBeUndefined();
		expect(refusalCode(JSON.stringify({ code: 42 }))).toBeUndefined();
		expect(refusalCode('[]')).toBeUndefined();
	});

	it('no answer at all: unreachable, remembered', () => {
		expect(unreachable()).toEqual({ reason: 'unreachable', remember: true });
	});
});
