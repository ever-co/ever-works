import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EverLicenceSummaryView } from '@ever-works/contracts';
import messages from '../../../messages/en.json';

const toastSuccess = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());

vi.mock('sonner', () => ({ toast: { success: toastSuccess, error: toastError } }));
vi.mock('@/i18n/navigation', () => ({
    Link: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
        <a href={href} {...rest}>
            {children}
        </a>
    ),
}));

import { Button } from '@/components/ui/button';
import { EverPlatformLicenceCard } from './EverPlatformLicenceCard';

/**
 * Settings → Ever Platform → Licence: what each state of a self-hosted
 * installation shows. The card informs and suggests; it has no field to fill
 * in and no link to an Ever host: an address on one is opened from a button.
 */
function summary(overrides: Partial<EverLicenceSummaryView> = {}): EverLicenceSummaryView {
    return {
        selfHosted: true,
        connected: false,
        licence: null,
        members: { used: 7, covered: null },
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

const licensed = (used: number, covered: number | null, state: 'covered' | 'over') =>
    summary({
        connected: true,
        licence: { ids: ['EVER-WORKS-SB-1A2B3C4D'], planCode: 'business', tier: 'paid' },
        members: { used, covered },
        state,
        connectAction: 'none',
        links: {
            connect: '/settings/ever-platform',
            addMembers: 'https://app.ever.co/o/acme/billing',
            pricing: 'https://ever.works/pricing',
        },
    });

function renderCard(value: EverLicenceSummaryView) {
    const errors: unknown[] = [];
    const utils = render(
        <NextIntlClientProvider
            locale="en"
            messages={messages}
            timeZone="UTC"
            onError={(e) => errors.push(e)}
        >
            <EverPlatformLicenceCard summary={value} />
        </NextIntlClientProvider>,
    );
    return { ...utils, errors };
}

const text = (testId: string) => screen.getByTestId(testId).textContent;

/**
 * Whether `element` is drawn as the section's filled button. Read from the
 * button component itself (what it renders for the filled variant at the
 * section's size), so no class name of the design system is pinned here.
 */
function isFilled(element: HTMLElement): boolean {
    const { container, unmount } = render(<Button variant="secondary" size="sm" />);
    const filled = (container.firstElementChild as HTMLElement).className;
    unmount();
    return filled !== '' && element.className === filled;
}

describe('EverPlatformLicenceCard', () => {
    afterEach(() => {
        cleanup();
        toastSuccess.mockClear();
        toastError.mockClear();
        vi.restoreAllMocks();
    });

    it('not connected, a platform administrator: the count, no licence, and Connect to Ever Platform', () => {
        const { errors } = renderCard(summary());
        expect(screen.getByTestId('ever-platform-licence-card')).toHaveAttribute(
            'data-state',
            'not_connected',
        );
        expect(text('ever-platform-licence-connection')).toBe('Not connected');
        expect(text('ever-platform-licence-ids')).toBe('No licence');
        expect(text('ever-platform-licence-members')).toBe('7 members');
        expect(screen.queryByTestId('ever-platform-licence-plan')).toBeNull();
        // Where members are added is for a connected installation with a licence.
        expect(screen.queryByTestId('ever-platform-licence-add-members')).toBeNull();
        expect(text('ever-platform-licence-pricing')).toBe('ever.works/pricing');
        expect(text('ever-platform-licence-hint')).toBe(
            'Running it for your business? A licence covers 25 members, and $5 per additional member per month.',
        );
        const connect = screen.getByRole('link', { name: 'Connect to Ever Platform' });
        expect(connect).toHaveAttribute('href', '/settings/ever-platform#connection');
        expect(errors).toEqual([]);
    });

    it('one member: singular', () => {
        renderCard(summary({ members: { used: 1, covered: null } }));
        expect(text('ever-platform-licence-members')).toBe('1 member');
    });

    it('the module is not loaded: how the operator switches connecting on, and no button', () => {
        renderCard(summary({ connectAction: 'enable_module' }));
        expect(text('ever-platform-licence-enable-module')).toContain('EVER_CONNECT_ENABLED=true');
        expect(screen.queryByRole('link', { name: 'Connect to Ever Platform' })).toBeNull();
    });

    it('an owner or administrator who is not the platform administrator: who connects it', () => {
        renderCard(summary({ connectAction: 'ask_admin' }));
        expect(text('ever-platform-licence-ask-admin')).toContain('platform administrator');
        expect(screen.queryByRole('link', { name: 'Connect to Ever Platform' })).toBeNull();
    });

    it('connected, no licence: says so, and above 25 members the free notice', () => {
        renderCard(
            summary({
                connected: true,
                state: 'no_licence',
                connectAction: 'none',
                members: { used: 31, covered: 25 },
            }),
        );
        expect(text('ever-platform-licence-connection')).toBe('Connected');
        expect(text('ever-platform-licence-ids')).toBe('No licence');
        expect(text('ever-platform-licence-note')).toBe(
            'You have 31 members. Free under AGPL. Running it for your business? A licence covers 25 members, and $5 per additional member per month.',
        );
        expect(screen.queryByTestId('ever-platform-licence-add-members')).toBeNull();
    });

    it('a licence that covers everyone: the certificate, the plan and "N of M members"', () => {
        const { errors } = renderCard(licensed(18, 25, 'covered'));
        expect(text('ever-platform-licence-ids')).toBe('EVER-WORKS-SB-1A2B3C4D');
        expect(text('ever-platform-licence-plan')).toBe('business');
        expect(text('ever-platform-licence-members')).toBe('18 of 25 members');
        expect(text('ever-platform-licence-add-members')).toBe('app.ever.co/o/acme/billing');
        expect(screen.queryByTestId('ever-platform-licence-note')).toBeNull();
        expect(screen.queryByTestId('ever-platform-licence-hint')).toBeNull();
        expect(errors).toEqual([]);
    });

    it('a licence whose number is unknown: "N members", and never "over"', () => {
        renderCard(licensed(4000, null, 'covered'));
        expect(text('ever-platform-licence-members')).toBe('4,000 members');
        expect(screen.queryByTestId('ever-platform-licence-note')).toBeNull();
    });

    it('more members than the licence covers: the sentence of the notice', () => {
        renderCard(licensed(27, 25, 'over'));
        expect(text('ever-platform-licence-members')).toBe('27 of 25 members');
        expect(text('ever-platform-licence-note')).toBe(
            'You have 27 members. Your licence covers 25. Add 2 members: $5 per member per month.',
        );
    });

    it('a subscription has no certificate id: says so, with its plan', () => {
        renderCard({
            ...licensed(3, 25, 'covered'),
            licence: { ids: [], planCode: 'pro', tier: 'paid' },
        });
        expect(text('ever-platform-licence-ids')).toBe('Subscription');
        expect(text('ever-platform-licence-plan')).toBe('pro');
    });

    it('renders no link to an Ever host and no field to fill in', () => {
        // jsdom serves this suite from a non-Ever origin, like a self-hosted install.
        expect(window.location.hostname).not.toMatch(/(^|\.)ever\.works$/);
        for (const value of [summary(), licensed(27, 25, 'over')]) {
            const { container } = renderCard(value);
            const references = Array.from(
                container.querySelectorAll('[href], [src], [action]'),
            ).map((el) => el.getAttribute('href') ?? el.getAttribute('src') ?? '');
            expect(references.filter((ref) => /ever\.(co|works)/.test(ref))).toEqual([]);
            // No attribute at all carries an address on an Ever host with its
            // scheme: the address is text, and what its buttons are called.
            const attributes = Array.from(container.querySelectorAll('*')).flatMap((el) =>
                Array.from(el.attributes).map((attribute) => attribute.value),
            );
            expect(
                attributes.filter((value) => /https?:\/\/\S*ever\.(co|works)/.test(value)),
            ).toEqual([]);
            // No licence key, no code, nothing to enter.
            expect(container.querySelectorAll('input, textarea, select, form')).toHaveLength(0);
            cleanup();
        }
    });

    it('Open is a button that opens the address in a new tab', () => {
        const open = vi.spyOn(window, 'open').mockImplementation(() => null);
        renderCard(licensed(27, 25, 'over'));

        const addMembers = screen.getByRole('button', {
            name: 'Open app.ever.co/o/acme/billing in a new tab',
        });
        expect(addMembers).toBe(screen.getByTestId('ever-platform-licence-add-members-open'));
        expect(addMembers).toHaveTextContent('Open');
        expect(addMembers).not.toHaveAttribute('href');
        // Nothing is opened until the button is pressed.
        expect(open).not.toHaveBeenCalled();

        fireEvent.click(addMembers);
        expect(open).toHaveBeenCalledTimes(1);
        expect(open).toHaveBeenLastCalledWith(
            'https://app.ever.co/o/acme/billing',
            '_blank',
            'noopener,noreferrer',
        );

        fireEvent.click(
            screen.getByRole('button', { name: 'Open ever.works/pricing in a new tab' }),
        );
        expect(open).toHaveBeenCalledTimes(2);
        expect(open).toHaveBeenLastCalledWith(
            'https://ever.works/pricing',
            '_blank',
            'noopener,noreferrer',
        );
    });

    it('at most one filled button: the step the state suggests', () => {
        const addMembersOpen = () => screen.getByTestId('ever-platform-licence-add-members-open');
        const pricingOpen = () => screen.getByTestId('ever-platform-licence-pricing-open');

        // Not connected, and this person can connect: Connect to Ever Platform.
        renderCard(summary());
        expect(isFilled(screen.getByRole('link', { name: 'Connect to Ever Platform' }))).toBe(true);
        expect(isFilled(pricingOpen())).toBe(false);
        cleanup();

        // Not connected, and connecting is someone else's step: none.
        renderCard(summary({ connectAction: 'ask_admin' }));
        expect(isFilled(pricingOpen())).toBe(false);
        cleanup();

        // Connected with no licence: See licences.
        renderCard(summary({ connected: true, state: 'no_licence', connectAction: 'none' }));
        expect(isFilled(pricingOpen())).toBe(true);
        cleanup();

        // More members than the licence covers: Add members.
        renderCard(licensed(27, 25, 'over'));
        expect(isFilled(addMembersOpen())).toBe(true);
        expect(isFilled(pricingOpen())).toBe(false);
        cleanup();

        // A licence that covers everyone: none.
        renderCard(licensed(18, 25, 'covered'));
        expect(isFilled(addMembersOpen())).toBe(false);
        expect(isFilled(pricingOpen())).toBe(false);
    });

    it('Copy stays the smaller of the two: an icon with a name, never filled', () => {
        renderCard(licensed(27, 25, 'over'));
        const copy = screen.getByRole('button', {
            name: 'Copy the address app.ever.co/o/acme/billing',
        });
        expect(copy).toBe(screen.getByTestId('ever-platform-licence-add-members-copy'));
        expect(copy.textContent).toBe('');
        expect(isFilled(copy)).toBe(false);
    });

    it('an address is copied whole, with its scheme', async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
        renderCard(licensed(27, 25, 'over'));

        fireEvent.click(screen.getByTestId('ever-platform-licence-add-members-copy'));
        await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Address copied'));
        expect(writeText).toHaveBeenCalledWith('https://app.ever.co/o/acme/billing');

        fireEvent.click(screen.getByTestId('ever-platform-licence-pricing-copy'));
        await waitFor(() => expect(writeText).toHaveBeenCalledWith('https://ever.works/pricing'));
        expect(toastError).not.toHaveBeenCalled();
    });

    it('where the browser gives the page no clipboard, Copy says to select the address', async () => {
        // A page served over plain http has no `navigator.clipboard` at all.
        Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
        renderCard(licensed(27, 25, 'over'));

        fireEvent.click(screen.getByTestId('ever-platform-licence-add-members-copy'));
        await waitFor(() =>
            expect(toastError).toHaveBeenCalledWith(
                'Could not copy. Select the address to copy it.',
            ),
        );
        expect(toastSuccess).not.toHaveBeenCalled();
        // The address is still there to select, and Open still works.
        expect(text('ever-platform-licence-add-members')).toBe('app.ever.co/o/acme/billing');
        cleanup();
        toastError.mockClear();

        // A clipboard that refuses (no permission) says the same.
        const writeText = vi.fn().mockRejectedValue(new Error('denied'));
        Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
        renderCard(licensed(27, 25, 'over'));
        fireEvent.click(screen.getByTestId('ever-platform-licence-pricing-copy'));
        await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
        expect(toastSuccess).not.toHaveBeenCalled();
    });

    it('an address that is not https is not shown at all: no text, no button, no row', () => {
        const open = vi.spyOn(window, 'open').mockImplementation(() => null);
        renderCard({
            ...licensed(27, 25, 'over'),
            links: {
                connect: '/settings/ever-platform',
                addMembers: 'http://app.ever.co/o/acme/billing',
                pricing: 'javascript:alert(1)',
            },
        });
        for (const row of ['ever-platform-licence-add-members', 'ever-platform-licence-pricing']) {
            expect(screen.queryByTestId(row)).toBeNull();
            expect(screen.queryByTestId(`${row}-open`)).toBeNull();
            expect(screen.queryByTestId(`${row}-copy`)).toBeNull();
        }
        // The rows' labels go with them (the note below still says what to do).
        expect(screen.queryByText('Add members')).toBeNull();
        expect(screen.queryByText('See licences')).toBeNull();
        expect(screen.getByTestId('ever-platform-licence-note')).toBeInTheDocument();
        expect(open).not.toHaveBeenCalled();
    });

    describe('Ever AI', () => {
        const everAi = (
            overrides: Partial<NonNullable<EverLicenceSummaryView['everAi']>> = {},
        ) => ({
            offered: true,
            monthlyCredits: 3000,
            balance: null,
            unavailableReason: null,
            ...overrides,
        });

        it('switched off: no row', () => {
            renderCard(licensed(5, 25, 'covered'));
            expect(screen.queryByTestId('ever-platform-ever-ai')).toBeNull();
            expect(screen.queryByText('Ever AI')).toBeNull();
        });

        it('the credits a month the plan includes, and that it is available', () => {
            const { errors } = renderCard({ ...licensed(5, 25, 'covered'), everAi: everAi() });
            expect(screen.getByText('Ever AI')).toBeInTheDocument();
            expect(text('ever-platform-ever-ai-credits')).toBe(
                '3,000 credits a month with your plan',
            );
            expect(text('ever-platform-ever-ai-status')).toContain('Available.');
            // No balance is known: nothing is made up.
            expect(screen.queryByTestId('ever-platform-ever-ai-balance')).toBeNull();
            expect(errors).toEqual([]);
        });

        it('the last request Ever AI did not answer: sent to the own keys, or failed because it was debited', () => {
            const { errors } = renderCard({
                ...licensed(5, 25, 'covered'),
                everAi: everAi({
                    lastNotAnswered: {
                        at: '2026-12-06T16:42:10.000Z',
                        reason: 'refused',
                        ownKeys: true,
                        credits: null,
                    },
                }),
            });
            const last = screen.getByTestId('ever-platform-ever-ai-last-not-answered');
            expect(last).toHaveAttribute('data-own-keys', 'true');
            expect(last.textContent).toBe(
                'Last request Ever AI did not answer: 2026-12-06 16:42 UTC, sent to your own AI keys instead.',
            );
            expect(errors).toEqual([]);
            cleanup();

            renderCard({
                ...licensed(5, 25, 'covered'),
                everAi: everAi({
                    lastNotAnswered: {
                        at: '2026-12-06T16:42:10.000Z',
                        reason: 'refused',
                        ownKeys: false,
                        credits: 12,
                    },
                }),
            });
            expect(text('ever-platform-ever-ai-last-not-answered')).toContain(
                'Ever Platform debited 12 credits for it, so it was not sent to your own AI keys as well.',
            );
            cleanup();

            renderCard({ ...licensed(5, 25, 'covered'), everAi: everAi() });
            expect(screen.queryByTestId('ever-platform-ever-ai-last-not-answered')).toBeNull();
        });

        it('the balance, when it is known', () => {
            renderCard({ ...licensed(5, 25, 'covered'), everAi: everAi({ balance: 1234 }) });
            expect(text('ever-platform-ever-ai-balance')).toBe('1,234 credits left');
        });

        it('a plan whose credits are not known: says it is included, with no number', () => {
            renderCard({ ...licensed(5, 25, 'covered'), everAi: everAi({ monthlyCredits: null }) });
            expect(text('ever-platform-ever-ai-credits')).toContain('Included with your plan');
        });

        it.each([
            ['organization', "Today's free Ever AI credits of the organization are used up"],
            [
                'person',
                "Today's free Ever AI credits shared by the organizations of the person who created this organization on Ever Platform are used up",
            ],
            ['platform', "Ever Platform's free Ever AI credits for today are used up"],
            [null, "Today's free Ever AI credits of the organization are used up"],
        ] as const)(
            'a daily allowance of free credits used up (%s): whose, when it starts again, and that buying credits removes the limit',
            (scope, whose) => {
                const { errors } = renderCard({
                    ...licensed(5, 25, 'covered'),
                    everAi: everAi({
                        unavailableReason: 'free_daily_limit',
                        freeLimit: { scope, resetsAt: '2026-12-07T00:00:00.000Z' },
                    }),
                });
                const status = screen.getByTestId('ever-platform-ever-ai-status');
                expect(status).toHaveAttribute('data-reason', 'free_daily_limit');
                expect(status.textContent).toContain(whose);
                expect(status.textContent).toContain('they come back at 00:00 UTC');
                expect(status.textContent).toContain(
                    'Buying credits on Ever Platform removes this daily limit.',
                );
                expect(status.textContent).toContain('Your own AI keys are used instead.');
                expect(errors).toEqual([]);
            },
        );

        it('free credits that do not pay for Ever AI at all (no reset): says so, and that buying credits lets it answer', () => {
            const { errors } = renderCard({
                ...licensed(5, 25, 'covered'),
                everAi: everAi({
                    unavailableReason: 'free_daily_limit',
                    freeLimit: { scope: 'platform', resetsAt: null },
                }),
            });
            const status = screen.getByTestId('ever-platform-ever-ai-status');
            expect(status.textContent).toContain(
                'Free credits do not pay for Ever AI on Ever Platform. Buying credits on Ever Platform lets Ever AI answer.',
            );
            expect(status.textContent).not.toContain('come back');
            expect(errors).toEqual([]);
        });

        it.each([
            ['credits_exhausted', 'credits are used up'],
            ['free_daily_limit', 'starts again at midnight UTC'],
            ['not_consented', 'has not enabled hosted chat completions'],
            ['not_connected', 'not connected to Ever Platform'],
            ['not_offered', 'does not offer Ever AI'],
            ['no_payer_link', 'Link an Organization here to that organization'],
            ['cooling_down', 'asked this installation to wait'],
            ['busy', 'is busy and cannot answer'],
            ['credential_refused', "did not accept this installation's credential"],
            ['refused', 'refused the request'],
            ['unreachable', 'could not be reached'],
            ['switched_off', 'switched off'],
        ] as const)('%s: why, and that your own AI keys are used', (reason, why) => {
            const { errors } = renderCard({
                ...licensed(5, 25, 'covered'),
                everAi: everAi({ unavailableReason: reason }),
            });
            const status = screen.getByTestId('ever-platform-ever-ai-status');
            expect(status).toHaveAttribute('data-reason', reason);
            expect(status.textContent).toContain(why);
            expect(status.textContent).toContain('Your own AI keys are used instead.');
            expect(errors).toEqual([]);
        });
    });
});
