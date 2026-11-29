'use client';

import { useTranslations } from 'next-intl';
import { Search } from 'lucide-react';
import { cn } from '@/lib/utils/cn';
import { useCommandPalette } from './CommandPaletteProvider';
import { useIsMac } from './hooks/use-is-mac';

interface CommandPaletteTriggerProps {
    className?: string;
    /**
     * `sidebar` (default): the search field look-alike at the head of the
     * sidebar — "Search…" with the `Ctrl K` / `⌘K` chip, taking the row's free
     * width (one Ever shell, 2026-11-28, as on Ever Teams). `icon`: a bare
     * search button, for the phone top bar where the sidebar is a drawer.
     */
    variant?: 'sidebar' | 'icon';
    /** The sidebar collapsed to icons: the field shrinks to its search icon. */
    collapsed?: boolean;
}

/**
 * Opens the same palette as `Ctrl/Cmd+K`, so a person who never learns the
 * shortcut is not left without it. Renders nothing outside the dashboard shell.
 */
export function CommandPaletteTrigger({
    className,
    variant = 'sidebar',
    collapsed = false,
}: CommandPaletteTriggerProps) {
    const t = useTranslations('dashboard.commandPalette');
    const palette = useCommandPalette();
    const isMac = useIsMac();

    if (!palette) return null;

    const label = t('trigger');
    const iconOnly = variant === 'icon' || collapsed;

    return (
        <button
            type="button"
            data-testid={
                variant === 'icon' ? 'command-palette-trigger-icon' : 'command-palette-trigger'
            }
            aria-haspopup="dialog"
            aria-expanded={palette.open}
            aria-label={iconOnly ? label : undefined}
            onClick={() => palette.openPalette('trigger')}
            className={cn(
                'inline-flex shrink-0 items-center gap-2 rounded-md text-sm transition-colors cursor-pointer',
                'text-text-muted dark:text-text-muted-dark',
                'hover:text-text dark:hover:text-text-dark',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2',
                variant === 'icon'
                    ? 'h-11 w-11 justify-center hover:bg-surface dark:hover:bg-surface-secondary-dark'
                    : cn(
                          'border border-border dark:border-border-dark',
                          'bg-white dark:bg-surface-secondary-dark shadow-sm',
                          collapsed ? 'h-8 w-8 justify-center' : 'h-8 w-full min-w-0 px-2.5',
                      ),
                className,
            )}
        >
            <Search className="h-4 w-4 shrink-0" aria-hidden="true" />
            {!iconOnly && (
                <>
                    <span className="min-w-0 flex-1 truncate text-left">{label}</span>
                    <kbd
                        aria-hidden="true"
                        className={cn(
                            'rounded px-1.5 py-0.5 font-sans text-[11px] font-medium leading-none',
                            'bg-surface-secondary text-text-muted dark:bg-surface-dark dark:text-text-muted-dark',
                        )}
                    >
                        {isMac ? t('triggerHintMac') : t('triggerHintOther')}
                    </kbd>
                </>
            )}
        </button>
    );
}
