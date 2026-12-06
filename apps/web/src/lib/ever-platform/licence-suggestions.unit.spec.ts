import { beforeEach, describe, expect, it } from 'vitest';
import type { EverLicenceSummaryView } from '@ever-works/contracts';
import {
    connectCardStorageKey,
    connectSuggestionOf,
    connectionSectionHref,
    dismissedLicenceNotice,
    licenceNoticeStorageKey,
    licenceSectionHref,
    readStored,
    visibleLicenceNotice,
    writeStored,
} from './licence-suggestions';

/**
 * What the browser keeps for the suggestions of a self-hosted installation,
 * and when a dismissed members notice comes back: no sooner than 30 days
 * later, and only when the gap has grown.
 */
const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date('2026-12-05T10:00:00.000Z');
const later = (days: number) => new Date(T0.getTime() + days * DAY);

function summary(overrides: Partial<EverLicenceSummaryView> = {}): EverLicenceSummaryView {
    return {
        selfHosted: true,
        connected: false,
        licence: null,
        members: { used: 31, covered: null },
        state: 'not_connected',
        connectAction: 'connect',
        links: {
            connect: '/settings/ever-platform',
            addMembers: 'https://app.ever.co',
            pricing: 'https://ever.works/pricing',
        },
        ...overrides,
    };
}

const over = (used: number, covered: number) =>
    summary({
        connected: true,
        licence: { ids: ['EVER-WORKS-SB-1A2B3C4D'], planCode: 'business', tier: 'paid' },
        members: { used, covered },
        state: 'over',
        connectAction: 'none',
    });

describe('visibleLicenceNotice', () => {
    it('no summary (a regular member, Ever cloud): nothing', () => {
        expect(visibleLicenceNotice(null, null, T0)).toBeNull();
        expect(visibleLicenceNotice(undefined, null, T0)).toBeNull();
    });

    it('at or under the number: nothing', () => {
        expect(
            visibleLicenceNotice(summary({ members: { used: 25, covered: null } }), null),
        ).toBeNull();
        expect(
            visibleLicenceNotice(summary({ members: { used: 3, covered: null } }), null),
        ).toBeNull();
        const covered = { ...over(25, 25), state: 'covered' as const };
        expect(visibleLicenceNotice(covered, null)).toBeNull();
    });

    it('over a licence, never dismissed: the notice with its numbers', () => {
        expect(visibleLicenceNotice(over(27, 25), null, T0)).toEqual({
            kind: 'over_licence',
            used: 27,
            covered: 25,
            gap: 2,
            pricePerMemberUsd: 5,
        });
    });

    it('no licence above 25, never dismissed: the notice with its numbers', () => {
        expect(visibleLicenceNotice(summary(), null, T0)).toEqual({
            kind: 'no_licence',
            used: 31,
            included: 25,
            gap: 6,
            pricePerMemberUsd: 5,
        });
    });

    it('dismissed: hidden for 30 days, whatever the gap does', () => {
        const stored = dismissedLicenceNotice(visibleLicenceNotice(over(27, 25), null, T0)!, T0);
        expect(visibleLicenceNotice(over(27, 25), stored, later(1))).toBeNull();
        expect(visibleLicenceNotice(over(90, 25), stored, later(29))).toBeNull();
    });

    it('after 30 days it returns only when the gap has grown', () => {
        const stored = dismissedLicenceNotice(visibleLicenceNotice(over(27, 25), null, T0)!, T0);
        // Same gap, and a smaller one: still hidden, a year on.
        expect(visibleLicenceNotice(over(27, 25), stored, later(31))).toBeNull();
        expect(visibleLicenceNotice(over(26, 25), stored, later(365))).toBeNull();
        // A larger gap: back.
        expect(visibleLicenceNotice(over(28, 25), stored, later(31))).toMatchObject({ gap: 3 });
    });

    it('a dismissal of the other notice, or text that is not one, hides nothing', () => {
        const stored = dismissedLicenceNotice(visibleLicenceNotice(summary(), null, T0)!, T0);
        expect(visibleLicenceNotice(over(27, 25), stored, later(1))).not.toBeNull();
        expect(visibleLicenceNotice(over(27, 25), 'not json', later(1))).not.toBeNull();
        expect(
            visibleLicenceNotice(over(27, 25), '{"kind":"over_licence"}', later(1)),
        ).not.toBeNull();
    });
});

describe('storage', () => {
    beforeEach(() => window.localStorage.clear());

    it('keys are per person', () => {
        expect(licenceNoticeStorageKey('u1')).not.toBe(licenceNoticeStorageKey('u2'));
        expect(connectCardStorageKey('u1')).not.toBe(connectCardStorageKey('u2'));
        expect(licenceNoticeStorageKey('u1')).not.toBe(connectCardStorageKey('u1'));
    });

    it('reads back what was written, and null when there is nothing', () => {
        expect(readStored('k')).toBeNull();
        writeStored('k', 'v');
        expect(readStored('k')).toBe('v');
    });
});

describe('connectSuggestionOf', () => {
    it('a platform administrator who can connect: the card', () => {
        expect(connectSuggestionOf(summary(), 'u1')).toEqual({
            userId: 'u1',
            href: '/settings/ever-platform',
            needsOperator: false,
        });
    });

    it('the module is not loaded: the card, saying the operator switches it on', () => {
        expect(
            connectSuggestionOf(summary({ connectAction: 'enable_module' }), 'u1'),
        ).toMatchObject({
            needsOperator: true,
        });
    });

    it('nobody else gets a card', () => {
        expect(connectSuggestionOf(null, 'u1')).toBeNull();
        expect(connectSuggestionOf(summary(), null)).toBeNull();
        expect(connectSuggestionOf(summary({ connectAction: 'ask_admin' }), 'u1')).toBeNull();
        expect(connectSuggestionOf(over(27, 25), 'u1')).toBeNull();
    });
});

describe('where a suggestion leads', () => {
    it('always a path inside this installation', () => {
        expect(licenceSectionHref(summary())).toBe('/settings/ever-platform#licence');
        expect(connectionSectionHref(summary())).toBe('/settings/ever-platform#connection');
        expect(licenceSectionHref(null)).toBe('/settings/ever-platform#licence');
    });

    it.each(['https://app.ever.co', '//app.ever.co', '/\\app.ever.co', 'javascript:alert(1)', ''])(
        'an address that is not an in-app path (%j) is never used',
        (connect) => {
            const tampered = summary({
                links: {
                    connect,
                    addMembers: 'https://app.ever.co',
                    pricing: 'https://ever.works/pricing',
                },
            });
            expect(licenceSectionHref(tampered)).toBe('/settings/ever-platform#licence');
            expect(connectSuggestionOf(tampered, 'u1')?.href).toBe('/settings/ever-platform');
        },
    );
});
