import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n/navigation', () => ({
    Link: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
        <a href={href} {...rest}>
            {children}
        </a>
    ),
}));

import { ConnectEverPlatformCard } from './ConnectEverPlatformCard';
import {
    connectCardStorageKey,
    type ConnectSuggestion,
} from '@/lib/ever-platform/licence-suggestions';

/**
 * The setup wizard's one optional card on a self-hosted installation. Pinned:
 * nothing is asked for (no licence key, no field at all), the two buttons
 * weigh the same, and "Not now" goes on at once and is remembered.
 */
const SUGGESTION: ConnectSuggestion = {
    userId: 'u1',
    href: '/settings/ever-platform',
    needsOperator: false,
};

const card = () => screen.findByTestId('connect-ever-platform-card');
const noCard = async () => {
    await waitFor(() => undefined);
    expect(screen.queryByTestId('connect-ever-platform-card')).toBeNull();
};

describe('ConnectEverPlatformCard', () => {
    beforeEach(() => window.localStorage.clear());
    afterEach(cleanup);

    it('says what connecting gives, and that it is optional', async () => {
        render(<ConnectEverPlatformCard suggestion={SUGGESTION} onNotNow={vi.fn()} />);
        const element = await card();
        expect(element).toHaveTextContent('Connect to Ever Platform (optional)');
        for (const benefit of [
            'other organizations',
            'public profile and handle',
            'free credits',
            'Ever ID sign-in',
            'licences and members in one place',
        ]) {
            expect(element).toHaveTextContent(benefit);
        }
        expect(element).toHaveTextContent('works in full without it');
    });

    it('two buttons of the same weight: Connect and Not now', async () => {
        render(<ConnectEverPlatformCard suggestion={SUGGESTION} onNotNow={vi.fn()} />);
        await card();
        const connect = screen.getByRole('link', { name: 'Connect' });
        const notNow = screen.getByRole('button', { name: 'Not now' });
        // Same variant, same size: neither is the primary action.
        expect(connect.className).toBe(notNow.className);
        // Connect stays inside the installation, in a new tab so the setup stays open.
        expect(connect).toHaveAttribute('href', '/settings/ever-platform');
        expect(connect).toHaveAttribute('target', '_blank');
    });

    it('asks for nothing: no licence key, no field of any kind', async () => {
        const { container } = render(
            <ConnectEverPlatformCard suggestion={SUGGESTION} onNotNow={vi.fn()} />,
        );
        await card();
        expect(container.querySelectorAll('input, textarea, select, form')).toHaveLength(0);
        expect(container.textContent).not.toMatch(/licence key|license key/i);
    });

    it('"Not now" continues at once and the card is not shown to that person again', async () => {
        const onNotNow = vi.fn();
        const { unmount } = render(
            <ConnectEverPlatformCard suggestion={SUGGESTION} onNotNow={onNotNow} />,
        );
        await card();
        fireEvent.click(screen.getByTestId('connect-ever-platform-not-now'));
        expect(onNotNow).toHaveBeenCalledTimes(1);
        expect(screen.queryByTestId('connect-ever-platform-card')).toBeNull();
        expect(window.localStorage.getItem(connectCardStorageKey('u1'))).toBe('1');
        unmount();

        render(<ConnectEverPlatformCard suggestion={SUGGESTION} onNotNow={onNotNow} />);
        await noCard();
        cleanup();

        // Another person on the same browser has answered nothing.
        render(
            <ConnectEverPlatformCard
                suggestion={{ ...SUGGESTION, userId: 'u2' }}
                onNotNow={onNotNow}
            />,
        );
        await card();
    });

    it('no suggestion (a regular member, Ever cloud, already connected): no card', async () => {
        render(<ConnectEverPlatformCard suggestion={null} onNotNow={vi.fn()} />);
        await noCard();
    });

    it('where connecting is switched off, says whose step that is', async () => {
        render(
            <ConnectEverPlatformCard
                suggestion={{ ...SUGGESTION, needsOperator: true }}
                onNotNow={vi.fn()}
            />,
        );
        await card();
        expect(screen.getByTestId('connect-ever-platform-operator')).toHaveTextContent(
            "Connecting is switched on by this installation's operator.",
        );
    });

    it('renders no link to an Ever host', async () => {
        const { container } = render(
            <ConnectEverPlatformCard suggestion={SUGGESTION} onNotNow={vi.fn()} />,
        );
        await card();
        const hrefs = Array.from(container.querySelectorAll('[href]')).map((el) =>
            el.getAttribute('href'),
        );
        expect(hrefs).toEqual(['/settings/ever-platform']);
    });
});
