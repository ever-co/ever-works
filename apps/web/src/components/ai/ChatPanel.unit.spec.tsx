import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

/**
 * One Ever shell (2026-11-28): Ever SI's controls, as on Ever Teams and Ever
 * Platform — the 28 px robot on the sidebar's edge while it is collapsed; on the
 * docked panel's edge "<" collapse, the grip and ">" full page; on the full
 * page "<" back beside the page. Chevrons turn over in right-to-left layouts,
 * and the keyboard focus follows the panel in and out.
 */

vi.mock('next-intl', () => ({
    useTranslations: () => (key: string) => key,
}));
vi.mock('./conversations/ConversationPanelRouter', () => ({
    ConversationPanelRouter: () => <div data-testid="panel-router" />,
}));

import {
    ChatPanel,
    ChatPanelDockButton,
    ChatPanelEdgeControls,
    ChatPanelExpandButton,
    EVER_SI_PANEL_ID,
} from './ChatPanel';

beforeEach(() => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
        callback(0);
        return 0;
    });
});

afterEach(() => {
    vi.restoreAllMocks();
});

function classesOf(element: Element | null | undefined): string[] {
    return (element?.getAttribute('class') ?? '').split(/\s+/);
}

describe('ChatPanel', () => {
    it('is a named landmark the robot button can hand the focus to', () => {
        render(<ChatPanel open onClose={vi.fn()} />);
        const panel = screen.getByRole('complementary', { name: 'panelTitle' });
        expect(panel).toHaveAttribute('id', EVER_SI_PANEL_ID);
        expect(panel).toHaveAttribute('tabindex', '-1');
        expect(screen.getByTestId('panel-router')).toBeInTheDocument();
    });
});

describe('ChatPanelExpandButton — the robot on the sidebar’s edge', () => {
    it('is a 28 px button named "Open Ever SI", centred on the edge from lg up', () => {
        render(<ChatPanelExpandButton onClick={vi.fn()} />);
        const robot = screen.getByRole('button', { name: 'openPanel' });
        expect(robot).toHaveAttribute('data-testid', 'ever-si-handle');
        expect(robot).toHaveAttribute('aria-expanded', 'false');
        expect(robot).toHaveAttribute('aria-controls', EVER_SI_PANEL_ID);
        expect(classesOf(robot)).toContain('size-7');
        expect(robot.querySelector('svg')).not.toBeNull();
        // Below lg the sidebar is a drawer and keeps the "Ever SI" row instead.
        const box = robot.closest('div');
        expect(classesOf(box)).toEqual(
            expect.arrayContaining(['hidden', 'lg:block', 'top-1/2', '-translate-y-1/2']),
        );
        expect(screen.getByRole('tooltip', { name: 'openPanel' })).toBeInTheDocument();
    });

    it('opens the panel and moves the keyboard focus into it', () => {
        const onClick = vi.fn();
        render(
            <>
                <aside id={EVER_SI_PANEL_ID} tabIndex={-1} />
                <ChatPanelExpandButton onClick={onClick} />
            </>,
        );
        fireEvent.click(screen.getByTestId('ever-si-handle'));
        expect(onClick).toHaveBeenCalledTimes(1);
        expect(document.activeElement).toBe(document.getElementById(EVER_SI_PANEL_ID));
    });
});

describe('ChatPanelEdgeControls — the docked panel’s edge', () => {
    function renderEdge() {
        const handlers = {
            onCollapse: vi.fn(),
            onExpand: vi.fn(),
            onResizeStart: vi.fn(),
            onResizeKey: vi.fn(),
            onResetWidth: vi.fn(),
        };
        render(<ChatPanelEdgeControls width={384} minWidth={320} maxWidth={640} {...handlers} />);
        return handlers;
    }

    it('collapses with "<" and opens the full page with ">", chevrons turned over in RTL', () => {
        const handlers = renderEdge();
        const collapse = screen.getByRole('button', { name: 'collapseChat' });
        const expand = screen.getByRole('button', { name: 'expandChat' });
        for (const button of [collapse, expand]) {
            expect(button).toHaveAttribute('aria-controls', EVER_SI_PANEL_ID);
            expect(classesOf(button.querySelector('svg'))).toContain('rtl:rotate-180');
        }
        // "<" sits above the grip, ">" below it.
        expect(
            collapse.compareDocumentPosition(expand) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();

        fireEvent.click(collapse);
        expect(handlers.onCollapse).toHaveBeenCalledTimes(1);
        fireEvent.click(expand);
        expect(handlers.onExpand).toHaveBeenCalledTimes(1);
    });

    it('is a separator with its width and bounds, and a hint for the keyboard', () => {
        renderEdge();
        const grip = screen.getByRole('separator', { name: 'resizeChat' });
        expect(grip).toHaveAttribute('aria-valuenow', '384');
        expect(grip).toHaveAttribute('aria-valuemin', '320');
        expect(grip).toHaveAttribute('aria-valuemax', '640');
        expect(grip).toHaveAttribute('aria-orientation', 'vertical');
        expect(grip).toHaveAttribute('tabindex', '0');
        expect(grip).toHaveAccessibleDescription('panel.resizeHint');
    });

    it('drags with the main button only, resets on double-click, and passes the keys on', () => {
        const handlers = renderEdge();
        const grip = screen.getByTestId('chat-panel-resize-handle');

        fireEvent.pointerDown(grip, { button: 2 });
        expect(handlers.onResizeStart).not.toHaveBeenCalled();
        fireEvent.pointerDown(grip, { button: 0 });
        expect(handlers.onResizeStart).toHaveBeenCalledTimes(1);

        fireEvent.doubleClick(grip);
        expect(handlers.onResetWidth).toHaveBeenCalledTimes(1);

        fireEvent.keyDown(grip, { key: 'ArrowRight' });
        expect(handlers.onResizeKey).toHaveBeenCalledTimes(1);
    });
});

describe('ChatPanelDockButton — back beside the page', () => {
    it('is "<" named for where it goes, turned over in RTL', () => {
        const onDock = vi.fn();
        render(<ChatPanelDockButton onDock={onDock} />);
        const dock = screen.getByRole('button', { name: 'dockChat' });
        expect(dock).toHaveAttribute('data-testid', 'chat-panel-dock');
        expect(classesOf(dock.querySelector('svg'))).toContain('rtl:rotate-180');
        fireEvent.click(dock);
        expect(onDock).toHaveBeenCalledTimes(1);
    });
});
