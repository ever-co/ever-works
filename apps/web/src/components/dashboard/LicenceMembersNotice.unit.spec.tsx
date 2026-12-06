import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EverLicenceSummaryView } from '@ever-works/contracts';
import messages from '../../../messages/en.json';

const nav = vi.hoisted(() => ({ pathname: '/settings' }));

vi.mock('@/i18n/navigation', () => ({
    usePathname: () => nav.pathname,
    Link: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
        <a href={href} {...rest}>
            {children}
        </a>
    ),
}));

import { LicenceMembersNotice, isAdminArea } from './LicenceMembersNotice';
import { licenceNoticeStorageKey } from '@/lib/ever-platform/licence-suggestions';

/**
 * The members notice of a self-hosted installation: what it says, who sees it,
 * where, and when a dismissed one comes back. It is a suggestion: it has no
 * state in which anything is held back, so there is nothing of that to test.
 */
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-05T10:00:00.000Z');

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
        links: {
            connect: '/settings/ever-platform',
            addMembers: 'https://app.ever.co/o/acme/billing',
            pricing: 'https://ever.works/pricing',
        },
    });

function renderNotice(value: EverLicenceSummaryView | null, userId = 'u1') {
    const errors: unknown[] = [];
    const utils = render(
        <NextIntlClientProvider
            locale="en"
            messages={messages}
            timeZone="UTC"
            onError={(e) => errors.push(e)}
        >
            <LicenceMembersNotice summary={value} userId={userId} />
        </NextIntlClientProvider>,
    );
    return { ...utils, errors };
}

const shown = () => screen.findByTestId('licence-members-notice');
const hidden = async () => {
    // Let the effect that reads localStorage run, then look.
    await waitFor(() => undefined);
    expect(screen.queryByTestId('licence-members-notice')).toBeNull();
};

describe('LicenceMembersNotice', () => {
    beforeEach(() => {
        window.localStorage.clear();
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(NOW);
        nav.pathname = '/settings';
    });
    afterEach(() => {
        cleanup();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('over the licence: the count, what the licence covers and what a member costs', async () => {
        const { errors } = renderNotice(over(27, 25));
        const notice = await shown();
        expect(notice).toHaveTextContent(
            'You have 27 members. Your licence covers 25. Add 2 members: $5 per member per month.',
        );
        expect(notice).toHaveAttribute('role', 'status');
        expect(notice).toHaveAttribute('data-kind', 'over_licence');
        expect(screen.getByTestId('licence-members-notice-action')).toHaveTextContent(
            'Add members',
        );
        expect(errors).toEqual([]);
    });

    it('one member over: singular', async () => {
        renderNotice(over(26, 25));
        expect(await shown()).toHaveTextContent('Add 1 member: $5 per member per month.');
    });

    it('no licence above 25 members, connected or not: free under AGPL, and what a licence covers', async () => {
        const { errors, unmount } = renderNotice(summary());
        expect(await shown()).toHaveTextContent(
            'You have 31 members. Free under AGPL. Running it for your business? A licence covers 25 members, and $5 per additional member per month.',
        );
        expect(screen.getByTestId('licence-members-notice-action')).toHaveTextContent(
            'See licences',
        );
        expect(errors).toEqual([]);
        unmount();

        renderNotice(summary({ connected: true, state: 'no_licence', connectAction: 'none' }));
        expect(await shown()).toHaveAttribute('data-kind', 'no_licence');
    });

    it('at or under the number: no notice', async () => {
        renderNotice(summary({ members: { used: 25, covered: null } }));
        await hidden();
        cleanup();
        renderNotice({ ...over(25, 25), state: 'covered' });
        await hidden();
    });

    it('a licence whose number is unknown never says "over"', async () => {
        renderNotice({
            ...over(4000, 25),
            members: { used: 4000, covered: null },
            state: 'covered',
        });
        await hidden();
    });

    it('nobody without a summary sees it: a regular member, Ever cloud', async () => {
        renderNotice(null);
        await hidden();
    });

    it('only in the pages where the installation is managed', async () => {
        expect(isAdminArea('/settings')).toBe(true);
        expect(isAdminArea('/settings/ever-platform')).toBe(true);
        expect(isAdminArea('/admin/tenants')).toBe(true);
        expect(isAdminArea('/teams')).toBe(true);
        expect(isAdminArea('/')).toBe(false);
        expect(isAdminArea('/works/acme')).toBe(false);
        expect(isAdminArea('/settingsx')).toBe(false);

        nav.pathname = '/works/acme';
        renderNotice(over(27, 25));
        await hidden();
    });

    it('its action is a button that opens where members are added, in a new tab', async () => {
        const open = vi.spyOn(window, 'open').mockImplementation(() => null);
        renderNotice(over(27, 25));
        await shown();

        const action = screen.getByRole('button', { name: /^Add members/ });
        expect(action).toBe(screen.getByTestId('licence-members-notice-action'));
        // Said to a screen reader, not shown: the icon carries it for the eye.
        expect(action).toHaveAccessibleName(/^Add members ?\(opens in a new tab\)$/);
        // Nothing is opened until the button is pressed.
        expect(open).not.toHaveBeenCalled();

        fireEvent.click(action);
        expect(open).toHaveBeenCalledTimes(1);
        expect(open).toHaveBeenCalledWith(
            'https://app.ever.co/o/acme/billing',
            '_blank',
            'noopener,noreferrer',
        );
    });

    it('with no licence its action opens the list of licences', async () => {
        const open = vi.spyOn(window, 'open').mockImplementation(() => null);
        renderNotice(summary());
        await shown();

        fireEvent.click(screen.getByRole('button', { name: /^See licences/ }));
        expect(open).toHaveBeenCalledTimes(1);
        expect(open).toHaveBeenCalledWith(
            'https://ever.works/pricing',
            '_blank',
            'noopener,noreferrer',
        );
    });

    it('renders no link to an Ever host: no href, and no attribute with the address', async () => {
        for (const value of [over(27, 25), summary()]) {
            const { container } = renderNotice(value);
            await shown();
            expect(container.querySelectorAll('[href], [src], [action]')).toHaveLength(0);
            const attributes = Array.from(container.querySelectorAll('*')).flatMap((el) =>
                Array.from(el.attributes).map((attribute) => attribute.value),
            );
            expect(attributes.filter((text) => /ever\.(co|works)/.test(text))).toEqual([]);
            cleanup();
        }
    });

    it('pressing the action only opens the page: the notice stays and nothing is stored', async () => {
        vi.spyOn(window, 'open').mockImplementation(() => null);
        renderNotice(over(27, 25));
        await shown();

        fireEvent.click(screen.getByTestId('licence-members-notice-action'));
        expect(screen.getByTestId('licence-members-notice')).toBeInTheDocument();
        expect(window.localStorage.getItem(licenceNoticeStorageKey('u1'))).toBeNull();
        // Dismiss is still one press away, and as easy as before.
        fireEvent.click(screen.getByTestId('licence-members-notice-dismiss'));
        expect(screen.queryByTestId('licence-members-notice')).toBeNull();
    });

    it('without an address a browser may open, the action is a link to the Licence section', async () => {
        const open = vi.spyOn(window, 'open').mockImplementation(() => null);
        const { container } = renderNotice({
            ...over(27, 25),
            links: {
                connect: '/settings/ever-platform',
                addMembers: 'javascript:alert(1)',
                pricing: 'https://ever.works/pricing',
            },
        });
        await shown();

        const action = screen.getByRole('link', { name: 'Add members' });
        expect(action).toBe(screen.getByTestId('licence-members-notice-action'));
        const hrefs = Array.from(container.querySelectorAll('[href]')).map((el) =>
            el.getAttribute('href'),
        );
        expect(hrefs).toEqual(['/settings/ever-platform#licence']);
        // A link of this installation: no button, so nothing to open a tab with.
        expect(screen.queryByRole('button', { name: /Add members/ })).toBeNull();
        expect(open).not.toHaveBeenCalled();
    });

    it('dismiss hides it, for that person, across mounts', async () => {
        const { unmount } = renderNotice(over(27, 25));
        await shown();
        fireEvent.click(screen.getByTestId('licence-members-notice-dismiss'));
        expect(screen.queryByTestId('licence-members-notice')).toBeNull();
        expect(window.localStorage.getItem(licenceNoticeStorageKey('u1'))).toContain('"gap":2');
        unmount();

        renderNotice(over(27, 25));
        await hidden();
        cleanup();

        // Another person on the same browser has dismissed nothing.
        renderNotice(over(27, 25), 'u2');
        await shown();
    });

    it('a dismissed notice returns no sooner than 30 days later, and only when the gap has grown', async () => {
        renderNotice(over(27, 25));
        await shown();
        fireEvent.click(screen.getByTestId('licence-members-notice-dismiss'));
        cleanup();

        // 29 days on, far more members: still hidden.
        vi.setSystemTime(NOW + 29 * DAY);
        renderNotice(over(60, 25));
        await hidden();
        cleanup();

        // 31 days on, the same gap: still hidden.
        vi.setSystemTime(NOW + 31 * DAY);
        renderNotice(over(27, 25));
        await hidden();
        cleanup();

        // 31 days on, a larger gap: back.
        renderNotice(over(28, 25));
        expect(await shown()).toHaveTextContent('Add 3 members');
    });
});
