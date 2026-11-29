import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { AppLauncherItem, AppLauncherListResponse } from '@ever-works/contracts';

/**
 * Shared Ever shell, A3 — the left rail: one icon per app, in the panel's
 * order (Pinned, Ever apps, Your apps, as arranged in Manage apps), the current
 * app marked and not a link, a "Soon" app shown and inert, the others opening
 * in the same tab with no referrer. The launcher's own control sits at its foot.
 *
 * One Ever shell (2026-11-28): the rail's top item is the turning Ever mark,
 * standing for Ever Platform (whose own tile is then not repeated); tiles are
 * drawn as Ever Teams draws them; the "+" ends the rail after a separator.
 */

const captureMock = vi.hoisted(() => vi.fn());
const fetchMock = vi.hoisted(() => vi.fn());

vi.mock('next-intl', () => ({
    useTranslations: (namespace: string) => (key: string, values?: Record<string, unknown>) =>
        values && 'app' in values
            ? `${namespace}.${key}:${String(values.app)}`
            : `${namespace}.${key}`,
}));

vi.mock('next/navigation', () => ({ usePathname: () => '/org/acme/dashboard' }));

vi.mock('@/lib/app-launcher/app-launcher-telemetry', () => ({
    captureAppLauncherEvent: captureMock,
}));

// The control at the foot of the rail has its own spec.
vi.mock('./AppLauncherButton', () => ({
    AppLauncherButton: ({ variant }: { variant?: string }) => (
        <div data-testid="app-launcher-control" data-variant={variant} />
    ),
}));

import { AppLauncherRail } from './AppLauncherRail';
import { resetAppLauncherCache } from '@/lib/app-launcher/app-launcher-cache';

function item(partial: Partial<AppLauncherItem> & { key: string; name: string }): AppLauncherItem {
    return {
        kind: 'platform',
        section: 'platforms',
        url: `https://${partial.key.replace(/[^a-z]/g, '')}.example.com`,
        host: 'example.com',
        status: 'available',
        visible: true,
        pinned: false,
        pinOrder: null,
        order: 0,
        manageState: 'listed',
        ...partial,
    };
}

const LIST: AppLauncherListResponse = {
    items: [
        item({
            key: 'work:cal',
            name: 'Cal',
            kind: 'work',
            section: 'pinned',
            pinned: true,
            pinOrder: 0,
        }),
        item({ key: 'platform:app-ever-co', name: 'Ever Platform' }),
        item({ key: 'platform:ever-works', name: 'Ever Works', current: true }),
        item({ key: 'platform:ever-teams', name: 'Ever Teams', status: 'beta' }),
        item({ key: 'platform:ever-demand', name: 'Ever Demand', status: 'soon' }),
        item({ key: 'platform:hidden', name: 'Hidden', visible: false }),
        item({ key: 'work:docs', name: 'Docs', kind: 'work', section: 'works' }),
    ],
    meta: {
        environment: 'production',
        catalogVersion: '0.2.0',
        catalogAvailable: true,
        scopeKey: 'org:acme',
        worksTotal: 2,
        total: 7,
        truncated: false,
        pinLimit: 6,
        appWorksAvailable: true,
    },
};

beforeEach(() => {
    resetAppLauncherCache();
    captureMock.mockReset();
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => LIST });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/org/acme/dashboard');
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('AppLauncherRail', () => {
    it('reads the list once and draws every visible app in the panel order', async () => {
        render(<AppLauncherRail />);
        const rail = screen.getByTestId('app-launcher-rail');
        expect(rail).toHaveAttribute('aria-label', 'dashboard.appLauncher.railLabel');

        await waitFor(() => expect(within(rail).getAllByRole('list')).toHaveLength(3));
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const names = within(rail)
            .getAllByRole('listitem')
            .map((row) => row.textContent || row.querySelector('a')?.getAttribute('aria-label'));
        // Five apps: Ever Platform is the mark at the top, not a sixth tile, and
        // the "+" sits after the lists.
        expect(names).toHaveLength(5);
        expect(names).not.toContain('Ever Platform');
        expect(screen.queryByText('Hidden')).toBeNull();
        // The launcher's own control sits at the foot.
        expect(screen.getByTestId('app-launcher-control')).toHaveAttribute('data-variant', 'rail');
    });

    it('marks the current app, which is not a link', async () => {
        render(<AppLauncherRail />);
        const current = await screen.findByTestId('app-launcher-rail-current');
        expect(current).toHaveAttribute('aria-current', 'page');
        // The 4 × 20 px primary bar on the current app's left edge (A3, as on Ever Teams).
        const bar = within(current).getByTestId('app-launcher-rail-current-bar');
        expect(bar.className.split(/\s+/)).toEqual(
            expect.arrayContaining(['w-1', 'h-5', 'bg-primary']),
        );
        expect(current.closest('a')).toBeNull();
        expect(current).toHaveTextContent('dashboard.appLauncher.railCurrentApp:Ever Works');
        // The scroller spans the 48 px column: shrink-wrapped to the 40 px
        // tiles, its overflow clipping cut the bar (4 px outside the tile) off.
        const scroller = screen.getByTestId('app-launcher-rail-scroller');
        expect(scroller).toContainElement(bar);
        expect(scroller.className.split(/\s+/)).toEqual(
            expect.arrayContaining(['w-full', 'overflow-y-auto']),
        );
    });

    it('shows a Soon app dimmed and inert', async () => {
        render(<AppLauncherRail />);
        await screen.findByTestId('app-launcher-rail-current');
        const inert = screen.getAllByTestId('app-launcher-rail-inert');
        expect(inert).toHaveLength(1);
        expect(inert[0]).toHaveAttribute('aria-disabled', 'true');
        expect(inert[0]).toHaveTextContent('dashboard.appLauncher.railSoonApp:Ever Demand');
        expect(inert[0].closest('a')).toBeNull();
    });

    it('opens the others in the same tab with no referrer, and reports no address', async () => {
        render(<AppLauncherRail />);
        const link = await screen.findByRole('link', { name: 'Ever Teams' });
        // Same tab (owner, 2026-11-26): a plain link, so Ctrl/Cmd/middle-click still opens a new one.
        expect(link).not.toHaveAttribute('target');
        expect(link).not.toHaveAttribute('rel');
        expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
        for (const anchor of screen.getAllByRole('link')) {
            expect(anchor).not.toHaveAttribute('target');
        }

        fireEvent.click(link);
        expect(captureMock).toHaveBeenCalledWith({
            name: 'app_launcher_item_opened',
            properties: {
                item_kind: 'platform',
                catalog_id: 'ever-teams',
                // Slot 0 is the Ever mark; then Cal (pinned), Ever Works, Ever Teams.
                position: 3,
                pinned: false,
            },
        });
        expect(JSON.stringify(captureMock.mock.calls)).not.toContain('example.com');
    });

    it('draws each tile as Ever Teams does: 32 px, rounded, a hairline ring, no white plate', async () => {
        render(<AppLauncherRail />);
        await screen.findByTestId('app-launcher-rail-current');
        const glyphs = screen.getAllByTestId('app-launcher-rail-glyph');
        expect(glyphs.length).toBeGreaterThan(0);
        for (const glyph of glyphs) {
            const classes = glyph.className.split(/\s+/);
            expect(classes).toEqual(
                expect.arrayContaining(['size-8', 'rounded-[28%]', 'ring-1', 'ring-text/10']),
            );
            expect(classes).not.toContain('bg-white');
            expect(classes.some((name) => /^p-\d/.test(name) || /^border(-\d)?$/.test(name))).toBe(
                false,
            );
        }
    });

    it('puts the turning Ever mark on top, as a same-tab link to Ever Platform', async () => {
        render(<AppLauncherRail />);
        const rail = screen.getByTestId('app-launcher-rail');
        const mark = await screen.findByRole('link', { name: 'Ever Platform' });
        expect(mark).toHaveAttribute('data-testid', 'app-launcher-rail-mark');
        expect(mark).toHaveAttribute('href', 'https://platformappeverco.example.com');
        expect(mark).toHaveAttribute('referrerpolicy', 'no-referrer');
        expect(mark).not.toHaveAttribute('target');
        // The rail's first link, above every list, and not one of the tiles.
        expect(within(rail).getAllByRole('link')[0]).toBe(mark);
        expect(mark.closest('li')).toBeNull();
        for (const list of within(rail).getAllByRole('list')) {
            expect(
                mark.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING,
            ).toBeTruthy();
        }
        // The Ever star under the magenta-to-cyan gradient, turning slowly.
        const svg = within(mark).getByTestId('ever-mark');
        expect(svg.getAttribute('class')).toContain(
            'motion-safe:animate-[spin_9s_linear_infinite]',
        );
        expect(svg.getAttribute('class')).toContain('size-8');
        const stops = Array.from(svg.querySelectorAll('stop')).map((stop) =>
            stop.getAttribute('stop-color'),
        );
        expect(stops).toEqual(['#FF1CF7', '#00F0FF']);

        fireEvent.click(mark);
        expect(captureMock).toHaveBeenCalledWith({
            name: 'app_launcher_item_opened',
            properties: {
                item_kind: 'platform',
                catalog_id: 'app-ever-co',
                position: 0,
                pinned: false,
            },
        });
    });

    it('still draws the mark, decorative, when the list has no Ever Platform address', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({
                ...LIST,
                items: LIST.items.filter((entry) => entry.key !== 'platform:app-ever-co'),
            }),
        });
        render(<AppLauncherRail />);
        await screen.findByTestId('app-launcher-rail-current');
        const mark = screen.getByTestId('app-launcher-rail-mark');
        expect(mark.tagName).toBe('SPAN');
        expect(mark).toHaveAttribute('aria-hidden', 'true');
        expect(within(mark).getByTestId('ever-mark')).toBeInTheDocument();
        expect(screen.queryByRole('link', { name: 'Ever Platform' })).toBeNull();
    });

    it('ends the rail with "+" after a separator, a same-tab link to Ever Platform’s Apps page (S7)', async () => {
        render(<AppLauncherRail />);
        const add = await screen.findByTestId('app-launcher-rail-add');
        expect(add).toHaveAttribute('href', 'https://platformappeverco.example.com/apps?add=app');
        expect(add).toHaveAttribute('aria-label', 'dashboard.appLauncher.addAppLabel');
        expect(add).not.toHaveAttribute('target');
        // After every list (Your apps included), in a slot of its own.
        expect(add.closest('li')).toBeNull();
        for (const list of screen.getAllByRole('list')) {
            expect(
                add.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_PRECEDING,
            ).toBeTruthy();
        }
        // The thin separator right above it.
        const separator = add.closest('div')?.querySelector('span[aria-hidden="true"]');
        expect(separator?.className).toContain('h-px');
    });

    it('keeps the "+" when the person hid every Ever app', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({
                ...LIST,
                items: LIST.items.map((entry) =>
                    entry.kind === 'platform' ? { ...entry, visible: false } : entry,
                ),
            }),
        });
        render(<AppLauncherRail />);
        const add = await screen.findByTestId('app-launcher-rail-add');
        expect(add).toHaveAttribute('href', 'https://platformappeverco.example.com/apps?add=app');
        expect(screen.queryByTestId('app-launcher-rail-current')).toBeNull();
    });

    it('reports a middle click like a click, and nothing for a right click', async () => {
        render(<AppLauncherRail />);
        const link = await screen.findByRole('link', { name: 'Ever Platform' });
        fireEvent(link, new MouseEvent('auxclick', { bubbles: true, button: 1 }));
        expect(captureMock).toHaveBeenCalledTimes(1);
        expect(captureMock.mock.calls[0][0]).toMatchObject({
            name: 'app_launcher_item_opened',
            properties: { catalog_id: 'app-ever-co' },
        });
        fireEvent(link, new MouseEvent('auxclick', { bubbles: true, button: 2 }));
        expect(captureMock).toHaveBeenCalledTimes(1);
    });

    it('draws no "+" when the list has no Ever Platform address', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({
                ...LIST,
                items: LIST.items.filter((entry) => entry.key !== 'platform:app-ever-co'),
            }),
        });
        render(<AppLauncherRail />);
        await screen.findByTestId('app-launcher-rail-current');
        expect(screen.queryByTestId('app-launcher-rail-add')).toBeNull();
    });

    it('never links an address the panel would refuse', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({
                ...LIST,
                items: [item({ key: 'platform:bad', name: 'Bad', url: 'javascript:alert(1)' })],
            }),
        });
        render(<AppLauncherRail />);
        const inert = await screen.findByTestId('app-launcher-rail-inert');
        expect(inert.closest('a')).toBeNull();
        expect(screen.queryByRole('link')).toBeNull();
    });
});
