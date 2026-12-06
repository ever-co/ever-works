import { describe, expect, it } from 'vitest';
import {
	EVER_LICENCE_INCLUDED_MEMBERS,
	EVER_LICENCE_NOTICE_SNOOZE_DAYS,
	everLicenceCoveredMembers,
	everLicenceNoticeDismissalOf,
	everLicenceNoticeOf,
	everLicenceStateOf,
	everPlatformBillingUrl,
	isEverLicenceNoticeDismissed,
	parseEverLicenceNoticeDismissal,
	type EverLicenceNotice,
	type EverLicenceState
} from '../licence.js';

const DAY_MS = 24 * 60 * 60 * 1000;

function summary(state: EverLicenceState, used: number, covered: number | null) {
	return { state, members: { used, covered } };
}

/** Where an installation stands: the five states of the licence summary. */
describe('everLicenceStateOf', () => {
	const base = { cloud: false, connected: true, hasLicence: true, used: 10, covered: 25 };

	it('an installation operated by Ever is `cloud`, whatever else is true', () => {
		expect(everLicenceStateOf({ ...base, cloud: true, used: 900 })).toBe('cloud');
		expect(everLicenceStateOf({ ...base, cloud: true, connected: false, hasLicence: false })).toBe('cloud');
	});

	it('not connected comes before everything a document could say', () => {
		expect(everLicenceStateOf({ ...base, connected: false })).toBe('not_connected');
	});

	it('connected with no licence is `no_licence`, however many members there are', () => {
		expect(everLicenceStateOf({ ...base, hasLicence: false, used: 3 })).toBe('no_licence');
		expect(everLicenceStateOf({ ...base, hasLicence: false, used: 300 })).toBe('no_licence');
	});

	it('a licence is `over` only above the number it covers', () => {
		expect(everLicenceStateOf({ ...base, used: 25, covered: 25 })).toBe('covered');
		expect(everLicenceStateOf({ ...base, used: 26, covered: 25 })).toBe('over');
	});

	it('a licence whose number is unknown is never `over`', () => {
		expect(everLicenceStateOf({ ...base, used: 5000, covered: null })).toBe('covered');
	});
});

describe('everLicenceCoveredMembers', () => {
	it('reads a whole number of zero or more', () => {
		expect(everLicenceCoveredMembers(25)).toBe(25);
		expect(everLicenceCoveredMembers(0)).toBe(0);
	});

	it('-1, a missing value and anything else are unknown', () => {
		for (const value of [-1, -25, undefined, null, '25', 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(everLicenceCoveredMembers(value)).toBeNull();
		}
	});
});

/** The members notice: what is said, and when nothing is. */
describe('everLicenceNoticeOf', () => {
	it('a licence that covers fewer members names the gap and the price', () => {
		expect(everLicenceNoticeOf(summary('over', 27, 25))).toEqual({
			kind: 'over_licence',
			used: 27,
			covered: 25,
			gap: 2,
			pricePerMemberUsd: 5
		});
	});

	it('no licence, connected or not, above the included number', () => {
		const expected: EverLicenceNotice = {
			kind: 'no_licence',
			used: 31,
			included: EVER_LICENCE_INCLUDED_MEMBERS,
			gap: 6,
			pricePerMemberUsd: 5
		};
		expect(everLicenceNoticeOf(summary('not_connected', 31, null))).toEqual(expected);
		expect(everLicenceNoticeOf(summary('no_licence', 31, 25))).toEqual(expected);
	});

	it('at or under the number there is no notice', () => {
		expect(everLicenceNoticeOf(summary('not_connected', 25, null))).toBeNull();
		expect(everLicenceNoticeOf(summary('no_licence', 1, null))).toBeNull();
		expect(everLicenceNoticeOf(summary('covered', 25, 25))).toBeNull();
	});

	it('a licence whose number is unknown never gets a notice', () => {
		expect(everLicenceNoticeOf(summary('covered', 5000, null))).toBeNull();
		// A state that disagrees with its numbers says nothing either.
		expect(everLicenceNoticeOf(summary('over', 5000, null))).toBeNull();
		expect(everLicenceNoticeOf(summary('over', 10, 25))).toBeNull();
	});

	it('an installation operated by Ever never gets a notice', () => {
		expect(everLicenceNoticeOf(summary('cloud', 5000, 25))).toBeNull();
		expect(everLicenceNoticeOf(summary('cloud', 5000, null))).toBeNull();
	});
});

/** A dismissed notice returns no sooner than 30 days later, and only if the gap has grown. */
describe('isEverLicenceNoticeDismissed', () => {
	const dismissedAt = new Date('2026-12-05T10:00:00.000Z');
	const notice = (gap: number): EverLicenceNotice => ({
		kind: 'no_licence',
		used: EVER_LICENCE_INCLUDED_MEMBERS + gap,
		included: EVER_LICENCE_INCLUDED_MEMBERS,
		gap,
		pricePerMemberUsd: 5
	});
	const after = (days: number) => new Date(dismissedAt.getTime() + days * DAY_MS);
	const dismissal = everLicenceNoticeDismissalOf(notice(6), dismissedAt);

	it('keeps what the notice said when it was dismissed', () => {
		expect(dismissal).toEqual({ kind: 'no_licence', gap: 6, at: '2026-12-05T10:00:00.000Z' });
	});

	it('nothing dismissed: the notice shows', () => {
		expect(isEverLicenceNoticeDismissed(notice(6), null, dismissedAt)).toBe(false);
		expect(isEverLicenceNoticeDismissed(notice(6), undefined, dismissedAt)).toBe(false);
	});

	it('stays hidden for 30 days, even when the gap grows', () => {
		expect(isEverLicenceNoticeDismissed(notice(6), dismissal, after(1))).toBe(true);
		expect(isEverLicenceNoticeDismissed(notice(60), dismissal, after(EVER_LICENCE_NOTICE_SNOOZE_DAYS - 1))).toBe(
			true
		);
	});

	it('after 30 days it stays hidden while the gap has not grown', () => {
		expect(isEverLicenceNoticeDismissed(notice(6), dismissal, after(31))).toBe(true);
		expect(isEverLicenceNoticeDismissed(notice(2), dismissal, after(400))).toBe(true);
	});

	it('returns after 30 days once the gap has grown', () => {
		expect(isEverLicenceNoticeDismissed(notice(7), dismissal, after(EVER_LICENCE_NOTICE_SNOOZE_DAYS))).toBe(false);
		expect(isEverLicenceNoticeDismissed(notice(7), dismissal, after(31))).toBe(false);
	});

	it('a dismissal of the other notice hides nothing', () => {
		const over: EverLicenceNotice = { kind: 'over_licence', used: 27, covered: 25, gap: 2, pricePerMemberUsd: 5 };
		expect(isEverLicenceNoticeDismissed(over, dismissal, after(1))).toBe(false);
	});

	it('a dismissal that cannot be read hides nothing', () => {
		expect(isEverLicenceNoticeDismissed(notice(6), { ...dismissal, at: 'yesterday' }, after(1))).toBe(false);
		expect(isEverLicenceNoticeDismissed(notice(6), { ...dismissal, gap: Number.NaN }, after(1))).toBe(false);
	});
});

describe('parseEverLicenceNoticeDismissal', () => {
	it('reads back what was stored', () => {
		const stored = JSON.stringify({ kind: 'over_licence', gap: 2, at: '2026-12-05T10:00:00.000Z' });
		expect(parseEverLicenceNoticeDismissal(stored)).toEqual({
			kind: 'over_licence',
			gap: 2,
			at: '2026-12-05T10:00:00.000Z'
		});
	});

	it('anything else is no dismissal', () => {
		for (const raw of [
			null,
			undefined,
			'',
			'1',
			'null',
			'{',
			JSON.stringify({ kind: 'other', gap: 2, at: '2026-12-05T10:00:00.000Z' }),
			JSON.stringify({ kind: 'no_licence', gap: '2', at: '2026-12-05T10:00:00.000Z' }),
			JSON.stringify({ kind: 'no_licence', gap: 2, at: 'yesterday' })
		]) {
			expect(parseEverLicenceNoticeDismissal(raw)).toBeNull();
		}
	});
});

describe('everPlatformBillingUrl', () => {
	it('the billing page of a known organization', () => {
		expect(everPlatformBillingUrl('acme-labs')).toBe('https://app.ever.co/o/acme-labs/billing');
	});

	it('the home of Ever Platform when the handle is unknown or is not one', () => {
		for (const handle of [null, undefined, '', 'Acme', 'a/b', '../x', 'a?b=c', '-acme', 'acme-', 'a'.repeat(65)]) {
			expect(everPlatformBillingUrl(handle)).toBe('https://app.ever.co');
		}
	});
});
