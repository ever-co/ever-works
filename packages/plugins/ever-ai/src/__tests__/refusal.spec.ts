import { describe, expect, it } from 'vitest';
import { classifyRefusal, refusalCode, unreachable } from '../refusal';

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
		[403, openAi('installation_not_connected'), 'not_connected', true],
		[403, problem('instance_pending_approval'), 'not_connected', true],
		[403, openAi('something_else'), 'refused', true],
		[403, 'not json', 'refused', true],
		[404, problem('module_disabled'), 'not_offered', true],
		[500, '', 'unreachable', true],
		[502, openAi('upstream_error'), 'unreachable', true],
		[503, '', 'unreachable', true]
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
		[422, ''],
		[429, openAi('rate_limited')]
	] as const)('%i %s: this request only, never remembered', (status, body) => {
		expect(classifyRefusal(status, body)).toMatchObject({ reason: 'refused', remember: false, status });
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
