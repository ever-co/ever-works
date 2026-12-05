import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EverLicenceSummaryView } from '@ever-works/contracts';
import messages from '../../../messages/en.json';

const toastSuccess = vi.hoisted(() => vi.fn());

vi.mock('sonner', () => ({ toast: { success: toastSuccess, error: vi.fn() } }));
vi.mock('@/i18n/navigation', () => ({
    Link: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
        <a href={href} {...rest}>
            {children}
        </a>
    ),
}));

import { EverPlatformLicenceCard } from './EverPlatformLicenceCard';

/**
 * Settings → Ever Platform → Licence: what each state of a self-hosted
 * installation shows. The card informs and suggests; it has no field to fill
 * in and no link to an Ever host.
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

describe('EverPlatformLicenceCard', () => {
    afterEach(() => {
        cleanup();
        toastSuccess.mockClear();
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
            // No licence key, no code, nothing to enter.
            expect(container.querySelectorAll('input, textarea, select, form')).toHaveLength(0);
            cleanup();
        }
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
    });

    it('an address that is not https is not shown at all', () => {
        renderCard(
            summary({
                links: {
                    connect: '/settings/ever-platform',
                    addMembers: 'https://app.ever.co',
                    pricing: 'javascript:alert(1)',
                },
            }),
        );
        expect(screen.queryByTestId('ever-platform-licence-pricing')).toBeNull();
    });
});
