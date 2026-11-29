'use client';

import { useTranslations } from 'next-intl';
import {
    Bot,
    Lightbulb,
    ListChecks,
    MoreHorizontal,
    Plus,
    Target,
    type LucideIcon,
} from 'lucide-react';
import { Link } from '@/i18n/navigation';
import { ROUTES } from '@/lib/constants';
import { cn } from '@/lib/utils/cn';
import { Tooltip } from '@/components/ui/tooltip';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

/**
 * What the menu offers first: the `/new` page's leading kinds, none of which a
 * flag can hide (`lib/work-kinds/flag-gated-kinds`). Each opens `/new` with its
 * chip picked; "More…" opens the page itself, with every kind.
 */
export const SIDEBAR_CREATE_KINDS: ReadonlyArray<{
    type: 'mission' | 'idea' | 'agent' | 'task';
    icon: LucideIcon;
}> = [
    { type: 'mission', icon: Target },
    { type: 'idea', icon: Lightbulb },
    { type: 'agent', icon: Bot },
    { type: 'task', icon: ListChecks },
];

/** `/new?type=<kind>`: the unified create page with that kind's chip picked. */
export function sidebarCreateHref(type: string): string {
    return `${ROUTES.DASHBOARD_NEW}?type=${encodeURIComponent(type)}`;
}

/**
 * The round "+" at the head of the sidebar, beside the search field (one Ever
 * shell, 2026-11-28, as on Ever Teams). It replaces the large "+ New" button:
 * the menu lists what can be created, and "More…" leads to the `/new` page
 * "+ New" opened, with every kind.
 */
export function SidebarCreateMenu({
    onInteraction,
    tooltipPosition = 'bottom',
}: {
    onInteraction?: () => void;
    tooltipPosition?: 'bottom' | 'right';
}) {
    const t = useTranslations('dashboard.sidebar');
    const tChips = useTranslations('dashboard.newPage.chips');
    const label = t('create');

    return (
        <div className="shrink-0">
            <DropdownMenu>
                <Tooltip content={label} position={tooltipPosition}>
                    <DropdownMenuTrigger asChild>
                        <button
                            type="button"
                            aria-label={label}
                            data-testid="sidebar-create"
                            className={cn(
                                'inline-flex size-8 shrink-0 items-center justify-center rounded-full cursor-pointer',
                                'border border-border dark:border-border-dark',
                                'bg-white dark:bg-surface-secondary-dark shadow-sm',
                                'text-text-muted dark:text-text-muted-dark',
                                'hover:text-text dark:hover:text-text-dark',
                                'aria-expanded:text-text dark:aria-expanded:text-text-dark',
                                'transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2',
                            )}
                        >
                            <Plus className="h-4 w-4" aria-hidden="true" />
                        </button>
                    </DropdownMenuTrigger>
                </Tooltip>
                <DropdownMenuContent align="start" className="w-56">
                    {SIDEBAR_CREATE_KINDS.map(({ type, icon: Icon }) => (
                        <DropdownMenuItem key={type} asChild className="gap-2 cursor-pointer">
                            <Link
                                href={sidebarCreateHref(type)}
                                onClick={() => onInteraction?.()}
                                data-testid={`sidebar-create-${type}`}
                            >
                                <Icon
                                    className="h-4 w-4 shrink-0"
                                    strokeWidth={1.5}
                                    aria-hidden="true"
                                />
                                {tChips(type)}
                            </Link>
                        </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem asChild className="gap-2 cursor-pointer">
                        <Link
                            href={ROUTES.DASHBOARD_NEW}
                            onClick={() => onInteraction?.()}
                            data-testid="sidebar-create-more"
                        >
                            <MoreHorizontal
                                className="h-4 w-4 shrink-0"
                                strokeWidth={1.5}
                                aria-hidden="true"
                            />
                            {t('createMore')}
                        </Link>
                    </DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
        </div>
    );
}
