'use client';

import { useTranslations } from 'next-intl';
import { AuthUser } from '@/lib/auth';
import { cn } from '@/lib/utils/cn';
import { ThemeToggle } from '@/components/theme-toggle';
import { NotificationDropdown } from './NotificationDropdown';
import { WhatsNewButton } from './WhatsNewButton';
import { WorkSwitcher } from './WorkSwitcher';
import { CommandPaletteTrigger } from '@/components/command-palette/CommandPaletteTrigger';
import { AppLauncherButton } from '@/components/app-launcher/AppLauncherButton';
import { useShowsHeaderAppLauncher } from '@/components/app-launcher/SidebarAppLauncher';
import { Tooltip } from '@/components/ui/tooltip';
import { Menu, HelpCircle, Sparkles, X } from 'lucide-react';

interface DashboardHeaderOnboardingBadge {
    currentStep: number;
    totalSteps: number;
    onOpen: () => void;
    onDismiss: () => void;
}

/** What's new (AW-14) — the product changelog control. Omit to render no control. */
interface DashboardHeaderWhatsNew {
    /** Unread entries; `null` when unknown (no badge). */
    unreadCount: number | null;
    onOpen: () => void;
    /** Whether the panel is open, for `aria-expanded`. */
    isOpen?: boolean;
}

interface DashboardHeaderProps {
    user: AuthUser;
    onMenuClick: () => void;
    isSidebarOpen?: boolean;
    onHelpClick?: () => void;
    onboardingBadge?: DashboardHeaderOnboardingBadge;
    whatsNew?: DashboardHeaderWhatsNew;
    /**
     * APW-11 — whether the App Launcher exists for this installation and this
     * person, resolved ONCE in the dashboard layout
     * (`app/[locale]/(dashboard)/layout.tsx` → `lib/feature-flags/app-launcher.ts`)
     * and defaulted to `false` here so a caller that has not resolved it never
     * renders a launcher by accident.
     *
     * The header is where the launcher's trigger mounts (APW-11 T14); until that
     * lands this prop carries the resolved answer so no surface has to ask the
     * config endpoint again — and so a stale answer cannot differ from the one
     * the API's own guard uses.
     */
    appLauncherEnabled?: boolean;
}

export function DashboardHeader({
    onMenuClick,
    isSidebarOpen = true,
    onHelpClick,
    appLauncherEnabled = false,
    onboardingBadge,
    whatsNew,
}: DashboardHeaderProps) {
    const t = useTranslations('dashboard.header');
    const tTheme = useTranslations('common.theme');
    const tHelpCenter = useTranslations('dashboard.helpCenter');
    // Shared Ever shell, A3: the top bar carries the launcher only when the
    // person put it there (Settings > App Launcher > position); by default it
    // is the Ever mark at the top of the sidebar.
    const showsAppLauncher = useShowsHeaderAppLauncher(appLauncherEnabled);

    return (
        <header
            className={cn(
                'border-b',
                'bg-white dark:bg-surface-dark',
                'border-border dark:border-border-dark',
            )}
        >
            <div className="px-4 @sm/main:px-6 @3xl/main:px-8">
                <div className="flex items-center justify-between h-16">
                    <div className="flex min-w-0 flex-1 items-center gap-3">
                        {!isSidebarOpen && (
                            <Tooltip content={t('tooltips.openSidebar')} position="bottom">
                                <button
                                    onClick={onMenuClick}
                                    className={cn(
                                        'p-2 rounded-md xl:hidden',
                                        'text-text-secondary dark:text-text-secondary-dark',
                                        'hover:text-text dark:hover:text-text-dark',
                                        'hover:bg-surface dark:hover:bg-surface-secondary-dark',
                                    )}
                                >
                                    <Menu className="w-5 h-5" />
                                </button>
                            </Tooltip>
                        )}

                        <WorkSwitcher />

                        {onboardingBadge && (
                            <div className="flex max-w-[170px] items-center overflow-hidden rounded-full border border-border bg-surface-secondary/70 text-xs text-text-secondary shadow-sm dark:border-border-dark dark:bg-surface-secondary-dark/60 dark:text-text-secondary-dark sm:max-w-none">
                                <button
                                    type="button"
                                    onClick={onboardingBadge.onOpen}
                                    className="inline-flex min-w-0 items-center gap-2 px-3 py-1.5 font-medium transition-colors hover:bg-surface dark:hover:bg-surface-dark"
                                >
                                    <Sparkles className="h-3.5 w-3.5" />
                                    <span className="truncate whitespace-nowrap">
                                        {t('onboarding.badge', {
                                            currentStep: onboardingBadge.currentStep,
                                            totalSteps: onboardingBadge.totalSteps,
                                        })}
                                    </span>
                                </button>
                                <button
                                    type="button"
                                    onClick={onboardingBadge.onDismiss}
                                    className="border-l border-border px-2 py-1.5 text-text-muted transition-colors hover:bg-surface hover:text-text dark:border-border-dark dark:text-text-muted-dark dark:hover:bg-surface-dark dark:hover:text-text-dark"
                                    aria-label={t('onboarding.dismiss')}
                                >
                                    <X className="h-3.5 w-3.5" />
                                </button>
                            </div>
                        )}
                    </div>

                    {/*
                        The search field lives at the head of the sidebar (one
                        Ever shell, 2026-11-28), so the top bar has none. Only
                        while the sidebar is a drawer (narrow screens) or hidden
                        does the bar keep a bare search icon, so the palette is
                        one tap away there too; Ctrl/Cmd+K works everywhere.
                    */}
                    <CommandPaletteTrigger
                        variant="icon"
                        className={cn('mx-1', isSidebarOpen ? 'lg:hidden' : 'xl:hidden')}
                    />

                    <div className="flex shrink-0 items-center gap-4">
                        {whatsNew && (
                            // Before the bell: "about the product" reads left of
                            // "about your workspace".
                            <div className="mt-2">
                                <WhatsNewButton
                                    unreadCount={whatsNew.unreadCount}
                                    onOpen={whatsNew.onOpen}
                                    isOpen={whatsNew.isOpen ?? false}
                                />
                            </div>
                        )}

                        <div className="mt-2">
                            <NotificationDropdown />
                        </div>

                        <Tooltip content={tTheme('toggle')} position="bottom">
                            <div>
                                <ThemeToggle
                                    variant="inline"
                                    className="rounded-md text-text-secondary dark:text-text-secondary-dark hover:text-text dark:hover:text-text-dark hover:bg-surface dark:hover:bg-surface-secondary-dark"
                                />
                            </div>
                        </Tooltip>

                        <Tooltip content={tHelpCenter('openTooltip')} position="bottom">
                            <button
                                onClick={onHelpClick}
                                aria-label={tHelpCenter('openTooltip')}
                                data-testid="header-help-button"
                                className={cn(
                                    'rounded-md cursor-pointer',
                                    'text-text-secondary dark:text-text-secondary-dark',
                                    'hover:text-text dark:hover:text-text-dark',
                                    'hover:bg-surface dark:hover:bg-surface-secondary-dark',
                                )}
                            >
                                <HelpCircle className="w-3.5 h-3.5" />
                            </button>
                        </Tooltip>

                        {/*
                          APW-11 T14 — the App Launcher, AFTER the Help button, and
                          only when the installation resolved the flag AND the
                          person chose the top bar for it (A3). The control
                          mounts the `<ever-app-launcher>` element itself (it is the
                          element's own trigger) and renders a disabled control if
                          the element's chunk cannot load, so the header never breaks
                          and this slot is never empty-but-clickable (ACC-11-01).
                        */}
                        {showsAppLauncher && <AppLauncherButton variant="header" />}
                    </div>
                </div>
            </div>
        </header>
    );
}
