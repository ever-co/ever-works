import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

/**
 * One Ever shell (2026-11-28): the command palette's trigger is a search field
 * look-alike at the head of the sidebar ("Search…" and the Ctrl K / ⌘K chip),
 * an icon when the sidebar is collapsed, and a bare icon in the phone top bar.
 */

const palette = vi.hoisted(() => ({
    value: null as null | { open: boolean; openPalette: ReturnType<typeof vi.fn> },
}));
const isMac = vi.hoisted(() => ({ value: false }));

vi.mock('next-intl', () => ({
    useTranslations: () => (key: string) => key,
}));
vi.mock('./CommandPaletteProvider', () => ({
    useCommandPalette: () => palette.value,
}));
vi.mock('./hooks/use-is-mac', () => ({
    useIsMac: () => isMac.value,
}));

import { CommandPaletteTrigger } from './CommandPaletteTrigger';

beforeEach(() => {
    palette.value = { open: false, openPalette: vi.fn() };
    isMac.value = false;
});

describe('CommandPaletteTrigger', () => {
    it('looks like a search field with the shortcut chip, and opens the palette', () => {
        render(<CommandPaletteTrigger />);
        const field = screen.getByTestId('command-palette-trigger');
        expect(field).toHaveTextContent('trigger');
        expect(field).toHaveTextContent('triggerHintOther');
        // The visible "Search…" names it; no aria-label to drift from it.
        expect(field).not.toHaveAttribute('aria-label');
        expect(field).toHaveAccessibleName(/trigger/);
        expect(field).toHaveAttribute('aria-haspopup', 'dialog');
        expect(field).toHaveAttribute('aria-expanded', 'false');
        expect(field.className).toContain('w-full');

        fireEvent.click(field);
        expect(palette.value?.openPalette).toHaveBeenCalledWith('trigger');
    });

    it('shows ⌘K on a Mac', () => {
        isMac.value = true;
        render(<CommandPaletteTrigger />);
        expect(screen.getByTestId('command-palette-trigger')).toHaveTextContent('triggerHintMac');
    });

    it('shrinks to a named search icon when the sidebar is collapsed', () => {
        render(<CommandPaletteTrigger collapsed />);
        const field = screen.getByTestId('command-palette-trigger');
        expect(field).toHaveAccessibleName('trigger');
        expect(field).not.toHaveTextContent('triggerHint');
        expect(field.querySelector('svg')).not.toBeNull();
    });

    it('is a bare named icon in its top-bar variant', () => {
        render(<CommandPaletteTrigger variant="icon" />);
        const icon = screen.getByTestId('command-palette-trigger-icon');
        expect(icon).toHaveAccessibleName('trigger');
        expect(screen.queryByTestId('command-palette-trigger')).toBeNull();
    });

    it('renders nothing outside the dashboard shell', () => {
        palette.value = null;
        const { container } = render(<CommandPaletteTrigger />);
        expect(container).toBeEmptyDOMElement();
    });
});
