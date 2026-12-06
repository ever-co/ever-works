'use client';

import { AuthUser } from '@/lib/auth';
import React, { Suspense, useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { ChevronRight } from 'lucide-react';
import { useTranslations } from 'next-intl';
import DashboardToasts from './toasts';
import { DashboardSidebar } from '@/components/dashboard/DashboardSidebar';
import { DashboardHeader } from '@/components/dashboard/DashboardHeader';
import { Footer } from '@/components/footer';
import { HelpDrawer, type HelpDrawerTab } from '@/components/dashboard/HelpDrawer';
import { HelpCenterProvider } from '@/components/help/HelpCenterProvider';
import { captureHelpEvent, helpRouteGroup, type HelpOpenSource } from '@/lib/help/help-telemetry';
import { CommandPalette } from '@/components/command-palette/CommandPalette';
import { AppLauncherProvider } from '@/components/app-launcher/AppLauncherProvider';
import { AppLauncherRail } from '@/components/app-launcher/AppLauncherRail';
import { useShowsAppLauncherRail } from '@/components/app-launcher/SidebarAppLauncher';
import {
    CommandPaletteProvider,
    useCommandPalette,
} from '@/components/command-palette/CommandPaletteProvider';
import { WhatsNewPanel } from '@/components/whats-new/WhatsNewPanel';
import { ChatProvider } from '@/components/ai/ChatProvider';
import {
    ChatPanel,
    ChatPanelDockButton,
    ChatPanelEdgeControls,
    EVER_SI_OPEN_BUTTON_ID,
    EVER_SI_PANEL_ID,
    focusElementSoon,
} from '@/components/ai/ChatPanel';
import {
    adoptableChatPanelWidth,
    ChatPanelProvider,
    CHAT_PANEL_MIN_WIDTH,
    chatPanelOpenByDefault,
    chatPanelWidthForKey,
    clampChatPanelWidth,
    maxChatPanelWidth,
    readSavedChatPanelWidth,
    resetChatPanelWidth,
    useChatPanelWidth,
    type ChatPanelOpenOptions,
} from '@/lib/hooks/use-chat-panel';
import { useKeyboardShortcuts } from '@/lib/hooks/use-keyboard-shortcuts';
import { ConnectGithubModal } from '@/components/auth/connect-github-modal';
import { BackgroundActivityProvider } from '@/lib/hooks/use-background-activity';
import { EverWorksOnboardingWizard } from '@/components/onboarding/EverWorksOnboardingWizard';
import { PostHogIdentify } from '@/components/posthog/PostHogIdentify';
import { computeStepList } from '@/components/onboarding/useOnboardingFlow';
import { dismissOnboarding } from '@/app/actions/onboarding/state';
import { ONBOARDING_DEFAULT_STATE } from '@ever-works/contracts/api';
import type { OnboardingCatalogResponse, OnboardingStateResponse } from '@ever-works/contracts/api';
import type { UserPlugin } from '@/lib/api/plugins';
import type { OAuthConnectionInfo } from '@/lib/api/plugins-capabilities/oauth';
import type { GitProviderConnectionInfo } from '@/lib/api/plugins-capabilities/git-providers';
import type { PluginDeviceAuthStatus } from '@/lib/api/plugins-capabilities/device-auth';
import type { ApiVersion } from '@/lib/api/version';
import { DemoErrorToaster } from '@/components/demo/DemoErrorToaster';
import { DemoSignUpUrlContext } from '@/lib/demo/demo-sign-up-url';
import { ChatRetentionContext, type ChatRetention } from '@/lib/ai/chat-disclosure';
import { DemoStrip, type DemoStripProps } from '@/components/demo/DemoStrip';
import { SaveAccountStrip } from '@/components/anonymous/SaveAccountStrip';
import { AnonymousAccountContext } from '@/lib/anonymous/anonymous-account-context';
import type { SaveAccountStripProps } from '@/lib/anonymous/types';
import { JobRuntimeDegradedBanner } from '@/components/dashboard/JobRuntimeDegradedBanner';
import { LicenceMembersNotice } from '@/components/dashboard/LicenceMembersNotice';
import { connectSuggestionOf } from '@/lib/ever-platform/licence-suggestions';
import type { EverLicenceSummaryView } from '@ever-works/contracts';
import { ScrollTopOnNavigate } from '@/components/dashboard/ScrollTopOnNavigate';
import { FleetHubFlagProvider } from '@/components/fleet/FleetHubFlagProvider';

interface DashboardLayoutClientProps {
    user: AuthUser;
    children: React.ReactNode;
    /**
     * The person's remembered choice for Ever SI (`chat-panel-open` cookie):
     * open, closed, or `null` when they have not opened or closed it yet — then
     * the panel starts docked open in a window wide enough for it
     * (`chatPanelOpenByDefault`), and nothing is stored until they choose.
     */
    initialChatOpen?: boolean | null;
    initialSidebarCollapsed?: boolean;
    hasGithubConnected?: boolean;
    onboardingTotalWorks: number;
    onboardingPlugins: UserPlugin[];
    initialOnboardingConnections: Record<
        string,
        OAuthConnectionInfo | GitProviderConnectionInfo | null
    >;
    initialOnboardingDeviceAuthStatuses: Record<string, PluginDeviceAuthStatus | null>;
    initialOnboardingState: OnboardingStateResponse;
    initialOnboardingCatalog: OnboardingCatalogResponse;
    /** Build/release identity of the API, fetched once in the server layout. */
    apiVersion?: ApiVersion | null;
    /** health `job_runtime.configured` — false = agent runs cannot execute
     *  on this install (loud-degradation banner); null = unknown. */
    jobRuntimeConfigured?: boolean | null;
    /** Platform demo mode: the demo strip's props for a demo account; null = no strip. */
    demoStrip?: DemoStripProps | null;
    /**
     * EW-617: the temporary-account strip's props for an anonymous account that can still be
     * saved; null = no strip (registered, demo). Also the anonymous-account context's value.
     */
    saveAccountStrip?: SaveAccountStripProps | null;
    /**
     * The licence and the members of a self-hosted installation, read for its
     * owners and administrators only; null = nothing to suggest (a regular
     * member, an installation operated by Ever, or the summary was not read).
     */
    licenceSummary?: EverLicenceSummaryView | null;
    /** What's new (AW-14) — unread product changelog entries; null = unknown (no badge). */
    changelogUnreadCount?: number | null;
    /**
     * APW-11 — whether this installation (and this person) has the App Launcher
     * at all. Computed once in the server layout by
     * `lib/feature-flags/app-launcher.ts`, which is fail-closed: an unreachable
     * or slow `/api/config` means `false`.
     *
     * Passed down so the header, the palette entry and the settings tab read ONE
     * answer rather than each fetching it. The surfaces that render the panel
     * arrive with APW-11 T14–T17; until then this prop is the wiring, not a
     * feature.
     */
    appLauncherEnabled?: boolean;
    /**
     * Fleet hub (FL-01) — `FLEET_ENABLED` and `FLEET_HUB_ENABLED`, read once in
     * the server layout. Drives the sidebar's Fleet entry, the runner pill's
     * Manage link and the palette's hub screens; false = today's shell.
     */
    fleetHubEnabled?: boolean;
    /** Logs on computers (FL-08): `FLEET_MACHINE_FACTS_ENABLED` with the hub — "Logs on <computer>" in the palette. */
    fleetMachineFactsEnabled?: boolean;
    /** Virtual computers (FL-16): `FLEET_VIRTUAL_ENABLED` with the hub — "New virtual computer" in the palette. */
    fleetVirtualEnabled?: boolean;
    /** Cloud computers (FL-17): `FLEET_CLOUD_ENABLED` with the hub — "New cloud computer" in the palette. */
    fleetCloudEnabled?: boolean;
    /** Usage & cost (FL-20): `FLEET_USAGE_SCAN_ENABLED` with the hub — "Fleet usage" in the palette. */
    fleetUsageEnabled?: boolean;
    /** Actions runners (FL-18): `FLEET_ACTIONS_RUNNERS_ENABLED` with the hub — "Install Actions runners on <computer>" in the palette. */
    fleetActionsRunnersEnabled?: boolean;
}

/**
 * Dashboard-wide keyboard shortcuts. Rendered inside the command-palette
 * provider so `Ctrl/Cmd+K` and `/` can open the palette; `C` and `?` keep
 * their behaviour.
 */
function DashboardKeyboardShortcuts({ onOpenHelp }: { onOpenHelp: () => void }) {
    const palette = useCommandPalette();
    useKeyboardShortcuts({ onOpenHelp, onOpenPalette: palette?.openPalette });
    return null;
}

// Security: include the Secure flag when the page is served over HTTPS so these
// UI-state cookies are never transmitted in plaintext on an HTTPS deployment.
// Evaluated lazily at call-time (client-side only) so SSR is unaffected.
function getCookieOpts(): string {
    const secure =
        typeof window !== 'undefined' && window.location.protocol === 'https:' ? '; Secure' : '';
    return `path=/; max-age=${60 * 60 * 24 * 365}; SameSite=Lax${secure}`;
}

export function DashboardLayoutClient({
    user,
    children,
    initialChatOpen = null,
    initialSidebarCollapsed = false,
    hasGithubConnected = false,
    onboardingTotalWorks,
    onboardingPlugins,
    initialOnboardingConnections,
    initialOnboardingDeviceAuthStatuses,
    initialOnboardingState,
    initialOnboardingCatalog,
    apiVersion,
    jobRuntimeConfigured = null,
    demoStrip = null,
    saveAccountStrip = null,
    licenceSummary = null,
    changelogUnreadCount = null,
    appLauncherEnabled = false,
    fleetHubEnabled = false,
    fleetMachineFactsEnabled = false,
    fleetVirtualEnabled = false,
    fleetCloudEnabled = false,
    fleetUsageEnabled = false,
    fleetActionsRunnersEnabled = false,
}: DashboardLayoutClientProps) {
    const tChat = useTranslations('dashboard.aiChat');
    // Platform demo mode: the sign-up host the chat panel's demo error messages name.
    const demoSignUpUrl = demoStrip?.signUpUrl ?? null;
    // Ever SI's disclosure line (A7): a temporary account or a demo workspace
    // loses its conversations with it.
    const chatRetention: ChatRetention =
        demoStrip !== null || saveAccountStrip !== null ? 'temporary' : 'kept';
    const [sidebarOpen, setSidebarOpen] = useState(true);
    const [helpOpen, setHelpOpen] = useState(false);
    // Tab the Help drawer opens on when a palette command asks for one.
    const [helpTab, setHelpTab] = useState<HelpDrawerTab | undefined>(undefined);
    // Help centre (AW-25): the manual article a help link asked for, if any.
    const [helpTarget, setHelpTarget] = useState<string | null>(null);
    // What's new (AW-14): the panel's open state mirrors `helpOpen`; the count
    // is seeded once from the server layout and then only updated from the
    // panel's own responses — no polling (spec FR-31).
    const [whatsNewOpen, setWhatsNewOpen] = useState(false);
    const [whatsNewUnread, setWhatsNewUnread] = useState<number | null>(changelogUnreadCount);
    const [onboardingOpenManually, setOnboardingOpenManually] = useState(false);
    // Server and first client render agree on "open" when there is no choice
    // yet; the effect below then closes it in a window too narrow for it.
    const [chatOpen, setChatOpenRaw] = useState(initialChatOpen ?? true);
    const [sidebarCollapsed, setSidebarCollapsedRaw] = useState(initialSidebarCollapsed);
    // Ever SI's full page: the panel widened over the page, same conversation.
    const [isChatExpanded, setIsChatExpanded] = useState(false);
    // Owns the resizable width and its localStorage round-trip (EW-817).
    const [chatWidth, setChatWidth] = useChatPanelWidth(isChatExpanded);
    const chatRef = useRef<HTMLDivElement | null>(null);
    // The window's width once known (null while server-rendering), so the
    // docked width is never more than 640 px or half the window.
    const [viewportWidth, setViewportWidth] = useState<number | null>(null);
    // Shared Ever shell, A3: the App Launcher as a rail left of the sidebar,
    // when the person picked it and the viewport is desktop-wide.
    const showsAppLauncherRail = useShowsAppLauncherRail(appLauncherEnabled);
    // The palette's "Open App Launcher" opens the drawer first when the mark is in it.
    const revealSidebar = useCallback(() => setSidebarOpen(true), []);

    // Server-authoritative onboarding state; mutated optimistically by the
    // wizard's own server-action calls and by close/dismiss handlers below.
    const [onboardingState, setOnboardingState] = useState(initialOnboardingState);

    const [isMobile, setIsMobile] = useState<boolean>(false);

    // The v2 wizard derives its own step list from the user's choices —
    // config sub-steps are skipped when the user picks an Ever Works default
    // for that bucket. Re-derive the same way here so the header "x of N"
    // badge matches the actual flow length (7 with all defaults, up to 10
    // with all BYOK + 'k8s' deploy). Hardcoding `9` drifted the badge any
    // time the user picked Ever Works for at least one bucket. Greptile P2
    // from PR #705.
    const onboardingStepList = useMemo(
        () => computeStepList(onboardingState.state ?? ONBOARDING_DEFAULT_STATE),
        [onboardingState.state],
    );
    const onboardingTotalSteps = onboardingStepList.length;
    const onboardingCurrentStep = Math.min(
        (onboardingState.state?.lastStep ?? 0) + 1,
        onboardingTotalSteps,
    );

    const isOnboardingDismissed = Boolean(onboardingState.dismissedAt);
    const isOnboardingCompleted = Boolean(onboardingState.completedAt);
    const shouldAutoOpenOnboarding =
        onboardingTotalWorks === 0 && !isOnboardingDismissed && !isOnboardingCompleted;
    const isOnboardingOpen = onboardingOpenManually || shouldAutoOpenOnboarding;
    // Track header-badge dismissal separately from wizard dismissal — both share
    // `dismissedAt` on the server, but dismissing the badge X must not require
    // marking onboarding as completed, and dismissing the wizard must leave the
    // badge visible. v1 kept the same split as `headerDismissed` in localStorage;
    // keep the client-only convention to avoid an API/DB migration.
    const headerDismissedKey = `ever-works-onboarding-header-dismissed:${user.id}`;
    const [headerDismissed, setHeaderDismissed] = useState(false);
    // Gate the badge on hydration so users who previously dismissed don't see
    // a one-frame flash of the badge before the useEffect reads localStorage.
    // Trade-off: all users see ~one frame without the badge instead — that's a
    // strictly better failure mode for an informational element.
    const [headerHydrated, setHeaderHydrated] = useState(false);
    useEffect(() => {
        try {
            if (typeof window !== 'undefined') {
                setHeaderDismissed(window.localStorage.getItem(headerDismissedKey) === '1');
            }
        } catch {
            // localStorage unavailable (private mode, quota) — leave default.
        }
        setHeaderHydrated(true);
    }, [headerDismissedKey]);
    const showOnboardingBadge =
        headerHydrated &&
        onboardingTotalWorks === 0 &&
        isOnboardingDismissed &&
        !isOnboardingCompleted &&
        !headerDismissed;

    /**
     * Opens or closes Ever SI. Either way it leaves the full page: the panel
     * docks beside the page, or collapses to the robot button. A person's own
     * action is remembered for the next visit; a page that only makes room for
     * itself passes `{ remember: false }` (see `ChatPanelControls`).
     */
    const setChatOpen = useCallback(
        (value: boolean, options?: ChatPanelOpenOptions) => {
            setChatOpenRaw(value);
            setIsChatExpanded(false);
            if (options?.remember !== false) {
                document.cookie = `chat-panel-open=${value ? '1' : '0'}; ${getCookieOpts()}`;
            }
            if (value) {
                // Through the hook's reader, which falls back to the default on
                // a value `parseInt` would turn into NaN (a raw read once
                // committed `width: NaNpx` and `aria-valuenow="NaN"`), clamped
                // to this window.
                setChatWidth(adoptableChatPanelWidth(readSavedChatPanelWidth()));
            }
        },
        [setChatWidth],
    );

    // No remembered choice (a first visit, or a browser that never chose):
    // Ever SI starts docked open only in a window wide enough for the sidebar,
    // the panel at its default width and the page (owner, 2026-11-28). Opening
    // by default is not a choice, so nothing is stored here.
    useEffect(() => {
        if (initialChatOpen !== null) return;
        // eslint-disable-next-line react-hooks/set-state-in-effect -- one-shot: the window's width is only knowable after mount.
        setChatOpenRaw(chatPanelOpenByDefault(null, window.innerWidth));
    }, [initialChatOpen]);

    // The chat width's own read-back-and-persist pair lives in
    // `useChatPanelWidth` (EW-817). Only the viewport probe is left here.
    useEffect(() => {
        const measure = () => {
            setIsMobile(window.innerWidth < 768);
            setViewportWidth(window.innerWidth);
        };
        measure();
        window.addEventListener('resize', measure);
        return () => window.removeEventListener('resize', measure);
    }, []);

    // The docked width as drawn: the remembered one, within this window's bounds.
    const dockedChatWidth =
        viewportWidth === null ? chatWidth : clampChatPanelWidth(chatWidth, viewportWidth);

    // The "persisted width must not exceed half the viewport" guard that used
    // to live here now runs inside `useChatPanelWidth`, as
    // `adoptableChatPanelWidth`. It had `[]` deps, so it closed over the first
    // render's width — always the default — and fired only below 760px; the
    // width it was written to clamp was never the width it compared.

    const handleSidebarCollapsedChange = useCallback((value: boolean) => {
        setSidebarCollapsedRaw(value);
        document.cookie = `sidebar-collapsed=${value ? '1' : '0'}; ${getCookieOpts()}`;
    }, []);

    const openHelp = useCallback(() => {
        setHelpTab(undefined);
        setHelpTarget(null);
        setHelpOpen(true);
    }, []);
    const openHelpAt = useCallback((tab?: HelpDrawerTab) => {
        setHelpTab(tab);
        setHelpTarget(null);
        setHelpOpen(true);
    }, []);
    // Every way into Help reports where it came from (AW-25 telemetry); the
    // drawer behaviour behind each entry point is unchanged.
    const reportHelpOpened = useCallback((source: HelpOpenSource) => {
        captureHelpEvent({
            name: 'help_opened',
            properties: {
                source,
                route_group: helpRouteGroup(
                    typeof window === 'undefined' ? null : window.location.pathname,
                ),
            },
        });
    }, []);
    const openHelpFromShortcut = useCallback(() => {
        reportHelpOpened('shortcut');
        openHelp();
    }, [openHelp, reportHelpOpened]);
    const openHelpFromHeader = useCallback(() => {
        reportHelpOpened('header');
        openHelp();
    }, [openHelp, reportHelpOpened]);
    const openHelpFromSidebar = useCallback(() => {
        reportHelpOpened('sidebar');
        openHelp();
    }, [openHelp, reportHelpOpened]);
    const openHelpTabFromSidebar = useCallback(
        (tab: HelpDrawerTab) => {
            reportHelpOpened('sidebar');
            openHelpAt(tab);
        },
        [openHelpAt, reportHelpOpened],
    );
    const openHelpFromPalette = useCallback(
        (tab?: HelpDrawerTab) => {
            reportHelpOpened('palette');
            openHelpAt(tab);
        },
        [openHelpAt, reportHelpOpened],
    );
    // A help link: open the drawer on its Manual tab at one article, in place.
    const openHelpArticle = useCallback(
        (target: string) => {
            reportHelpOpened('deep_link');
            setHelpTab(undefined);
            setHelpTarget(target);
            setHelpOpen(true);
        },
        [reportHelpOpened],
    );
    const closeHelp = useCallback(() => setHelpOpen(false), []);
    const openWhatsNew = useCallback(() => setWhatsNewOpen(true), []);
    const closeWhatsNew = useCallback(() => setWhatsNewOpen(false), []);
    const toggleChat = useCallback(() => setChatOpen(!chatOpen), [chatOpen, setChatOpen]);
    // The panel's own close controls (header ✕, edge "<"): back to the robot
    // button on the sidebar's edge, and the keyboard focus goes there with it.
    const collapseChat = useCallback(() => {
        setChatOpen(false);
        focusElementSoon(EVER_SI_OPEN_BUTTON_ID);
    }, [setChatOpen]);
    // The robot button on the sidebar's edge (lg and up): docks the panel open.
    const openChatFromEdge = useCallback(() => setChatOpen(true), [setChatOpen]);
    // The palette hands its setter to commands as `(open) => void`; only the
    // flag goes through, so a person's choice from the palette is remembered.
    const setChatOpenFromPalette = useCallback(
        (value: boolean) => setChatOpen(value),
        [setChatOpen],
    );
    const openOnboarding = useCallback(() => setOnboardingOpenManually(true), []);
    const closeOnboarding = useCallback(() => {
        setOnboardingOpenManually(false);
        // Optimistically flip dismissedAt so the badge appears and we don't
        // auto-reopen on the next mount. The server action persists.
        setOnboardingState((prev) => ({
            ...prev,
            dismissedAt: prev.dismissedAt ?? new Date().toISOString(),
        }));
        void dismissOnboarding();
    }, []);
    const dismissOnboardingBadge = useCallback(() => {
        setHeaderDismissed(true);
        try {
            if (typeof window !== 'undefined') {
                window.localStorage.setItem(headerDismissedKey, '1');
            }
        } catch {
            // localStorage unavailable; state update alone hides the badge for
            // this session, which is still better than the prior no-op.
        }
        setOnboardingState((prev) => ({
            ...prev,
            dismissedAt: prev.dismissedAt ?? new Date().toISOString(),
        }));
        void dismissOnboarding();
    }, [headerDismissedKey]);

    // Leaving the full page for the docked panel: the width was never changed
    // by widening (the full page takes the free space, not a width), so the
    // remembered one is simply drawn again. Used when the person interacts with
    // the sidebar, and by the full page's dock button.
    const ensureResizableMode = useCallback(() => {
        setIsChatExpanded(false);
    }, []);

    const dockChat = useCallback(() => {
        setIsChatExpanded(false);
        focusElementSoon(EVER_SI_PANEL_ID);
    }, []);

    // On to Ever SI's full page: the panel takes the room the page had.
    const handleExpand = useCallback(() => {
        setChatOpenRaw(true);
        setIsChatExpanded(true);
    }, []);

    const startDrag = useCallback(
        (e: React.PointerEvent<Element>) => {
            e.preventDefault();
            (e.target as Element).setPointerCapture?.(e.pointerId);
            // The panel's free edge is on its right, or on its left in a
            // right-to-left layout, where the drag runs the other way.
            const rtl = getComputedStyle(e.currentTarget as Element).direction === 'rtl';

            const handlePointerMove = (ev: PointerEvent) => {
                if (!chatRef.current) return;
                const rect = chatRef.current.getBoundingClientRect();
                const pointerWidth = Math.max(
                    0,
                    rtl ? rect.right - ev.clientX : ev.clientX - rect.left,
                );
                setChatWidth(clampChatPanelWidth(pointerWidth, window.innerWidth));
                setIsChatExpanded(false);
            };

            const handlePointerUp = () => {
                window.removeEventListener('pointermove', handlePointerMove);
                window.removeEventListener('pointerup', handlePointerUp);
            };

            window.addEventListener('pointermove', handlePointerMove);
            window.addEventListener('pointerup', handlePointerUp);
        },
        [setChatWidth],
    );

    // Double-click on the handle puts the width back to the default (FR-17).
    const resetChatWidth = useCallback(() => {
        setChatWidth(resetChatPanelWidth(window.innerWidth));
        setIsChatExpanded(false);
    }, [setChatWidth]);

    // With the handle focused: ←/→ resize by 16 px (64 with Shift), Home
    // resets (spec §6.12).
    const handleResizeKey = useCallback(
        (e: React.KeyboardEvent<HTMLDivElement>) => {
            const direction = getComputedStyle(e.currentTarget).direction === 'rtl' ? -1 : 1;
            const next = chatPanelWidthForKey(e.key, dockedChatWidth, window.innerWidth, {
                shiftKey: e.shiftKey,
                direction,
            });
            if (next === null) return;
            e.preventDefault();
            setChatWidth(next);
            setIsChatExpanded(false);
        },
        [dockedChatWidth, setChatWidth],
    );

    return (
        <BackgroundActivityProvider>
            <ChatProvider>
                <FleetHubFlagProvider
                    enabled={fleetHubEnabled}
                    machineFacts={fleetMachineFactsEnabled}
                    virtual={fleetVirtualEnabled}
                    cloud={fleetCloudEnabled}
                    usage={fleetUsageEnabled}
                    runners={fleetActionsRunnersEnabled}
                >
                    <CommandPaletteProvider>
                        {/*
                      APW-11 T14/T15 — one App Launcher per dashboard shell. The
                      provider is what lets the palette's `openAppLauncher` command
                      and the header's control act on the SAME element: the button
                      registers the element's `show()` here, the palette reads it
                      from `PaletteCommandContext`. It costs nothing when the
                      launcher is switched off — the button renders nothing and the
                      opener stays undefined, so the command is unavailable.
                    */}
                        <AppLauncherProvider revealSidebar={revealSidebar}>
                            <DashboardKeyboardShortcuts onOpenHelp={openHelpFromShortcut} />
                            <PostHogIdentify
                                userId={user.id}
                                email={user.email}
                                name={user.username}
                            />
                            <EverWorksOnboardingWizard
                                open={isOnboardingOpen}
                                initialState={onboardingState}
                                catalog={initialOnboardingCatalog}
                                plugins={onboardingPlugins}
                                initialConnections={initialOnboardingConnections}
                                initialDeviceAuthStatuses={initialOnboardingDeviceAuthStatuses}
                                connectSuggestion={connectSuggestionOf(licenceSummary, user.id)}
                                onClose={closeOnboarding}
                            />

                            <Suspense fallback={null}>
                                <DashboardToasts />
                            </Suspense>
                            <ConnectGithubModal
                                userId={user.id}
                                hasGithubConnected={hasGithubConnected}
                            />

                            <div className="flex h-screen bg-surface dark:bg-surface-dark overflow-hidden">
                                {/* Mobile overlay */}
                                {sidebarOpen && (
                                    <div
                                        className="fixed inset-0 bg-black/50 z-40 lg:hidden"
                                        onClick={() => setSidebarOpen(false)}
                                    />
                                )}

                                {showsAppLauncherRail && <AppLauncherRail />}

                                {/* Navigation sidebar */}
                                <DashboardSidebar
                                    user={user}
                                    isOpen={sidebarOpen}
                                    onToggle={() => setSidebarOpen(!sidebarOpen)}
                                    isCollapsed={sidebarCollapsed}
                                    onCollapsedChange={handleSidebarCollapsedChange}
                                    onOpenHelp={openHelpFromSidebar}
                                    onOpenHelpTab={openHelpTabFromSidebar}
                                    chatOpen={chatOpen}
                                    onOpenChat={toggleChat}
                                    onOpenChatFromEdge={openChatFromEdge}
                                    onInteraction={ensureResizableMode}
                                    temporaryAccount={saveAccountStrip !== null}
                                    appLauncherEnabled={appLauncherEnabled}
                                />

                                {/* Ever SI — docked between the sidebar and the page, or
                                    widened to its full page, on tablet and desktop;
                                    a full-screen overlay on phones. */}
                                {!isMobile ? (
                                    <div
                                        ref={chatRef}
                                        className={
                                            isChatExpanded
                                                ? 'relative h-full min-w-0'
                                                : // Before the window is measured, with no
                                                  // remembered choice, the breakpoint draws the
                                                  // default (open from 1280 px, `xl`), so the
                                                  // server's HTML never shows a docked panel in a
                                                  // window too narrow for it.
                                                  initialChatOpen === null && viewportWidth === null
                                                  ? 'relative h-full shrink-0 hidden xl:block'
                                                  : 'relative h-full shrink-0'
                                        }
                                        data-testid="chat-panel-frame"
                                        data-chat-mode={
                                            isChatExpanded
                                                ? 'expanded'
                                                : chatOpen
                                                  ? 'docked'
                                                  : 'collapsed'
                                        }
                                        style={
                                            isChatExpanded
                                                ? { flex: '1 1 0%' }
                                                : {
                                                      width: chatOpen ? dockedChatWidth : 0,
                                                      transition: 'width 200ms ease',
                                                  }
                                        }
                                    >
                                        <ChatRetentionContext value={chatRetention}>
                                            <DemoSignUpUrlContext value={demoSignUpUrl}>
                                                <ChatPanel
                                                    open={chatOpen}
                                                    onClose={collapseChat}
                                                    style={{ width: '100%' }}
                                                />
                                            </DemoSignUpUrlContext>
                                        </ChatRetentionContext>
                                        {/* The panel's edge: collapse, grip, full page;
                                            on the full page, the way back beside the page. */}
                                        {chatOpen && !isChatExpanded && (
                                            <ChatPanelEdgeControls
                                                width={dockedChatWidth}
                                                minWidth={CHAT_PANEL_MIN_WIDTH}
                                                maxWidth={maxChatPanelWidth(
                                                    viewportWidth ?? dockedChatWidth * 2,
                                                )}
                                                onCollapse={collapseChat}
                                                onExpand={handleExpand}
                                                onResizeStart={startDrag}
                                                onResizeKey={handleResizeKey}
                                                onResetWidth={resetChatWidth}
                                            />
                                        )}
                                        {chatOpen && isChatExpanded && (
                                            <ChatPanelDockButton onDock={dockChat} />
                                        )}
                                    </div>
                                ) : (
                                    chatOpen && (
                                        <div className="fixed inset-0 z-50 flex">
                                            <div
                                                className="absolute inset-0 bg-black/40"
                                                onClick={() => setChatOpen(false)}
                                            />
                                            <div className="relative w-full h-full bg-transparent">
                                                <div className="h-full bg-white dark:bg-surface-dark shadow-lg">
                                                    <div className="flex items-center justify-between px-4 py-2 border-b border-border">
                                                        <div className="text-sm font-medium">
                                                            {tChat('panelTitle')}
                                                        </div>
                                                        <div className="flex items-center gap-2">
                                                            <button
                                                                aria-label={tChat('closeChat')}
                                                                onClick={() => setChatOpen(false)}
                                                                className="w-8 h-8 flex items-center justify-center rounded-md hover:bg-surface-secondary"
                                                            >
                                                                <ChevronRight className="w-4 h-4 rotate-180" />
                                                            </button>
                                                        </div>
                                                    </div>
                                                    <div className="h-[calc(100%-48px)]">
                                                        <ChatRetentionContext value={chatRetention}>
                                                            <DemoSignUpUrlContext
                                                                value={demoSignUpUrl}
                                                            >
                                                                <ChatPanel
                                                                    open={chatOpen}
                                                                    onClose={toggleChat}
                                                                    style={{
                                                                        width: '100%',
                                                                        height: '100%',
                                                                    }}
                                                                />
                                                            </DemoSignUpUrlContext>
                                                        </ChatRetentionContext>
                                                    </div>
                                                </div>
                                            </div>
                                        </div>
                                    )
                                )}

                                {/* Main content — uses @container so children respond to available space, not viewport */}
                                {/* On Ever SI's full page the page steps aside (kept
                                    mounted, so it is as it was when the panel docks). */}
                                <div
                                    className={
                                        isChatExpanded
                                            ? 'hidden'
                                            : 'flex-1 flex flex-col overflow-hidden @container/main'
                                    }
                                    aria-hidden={isChatExpanded || undefined}
                                >
                                    {demoStrip && (
                                        <>
                                            <DemoErrorToaster signUpUrl={demoStrip.signUpUrl} />
                                            <DemoStrip {...demoStrip} />
                                        </>
                                    )}
                                    {saveAccountStrip && <SaveAccountStrip {...saveAccountStrip} />}
                                    <DashboardHeader
                                        user={user}
                                        onMenuClick={() => setSidebarOpen(!sidebarOpen)}
                                        isSidebarOpen={sidebarOpen}
                                        onHelpClick={openHelpFromHeader}
                                        appLauncherEnabled={appLauncherEnabled}
                                        onboardingBadge={
                                            showOnboardingBadge
                                                ? {
                                                      currentStep: onboardingCurrentStep,
                                                      totalSteps: onboardingTotalSteps,
                                                      onOpen: openOnboarding,
                                                      onDismiss: dismissOnboardingBadge,
                                                  }
                                                : undefined
                                        }
                                        whatsNew={{
                                            unreadCount: whatsNewUnread,
                                            onOpen: openWhatsNew,
                                            isOpen: whatsNewOpen,
                                        }}
                                    />

                                    <main
                                        className="relative flex-1 flex flex-col overflow-y-auto bg-white dark:bg-surface-dark min-h-0"
                                        id="main-content"
                                    >
                                        {/* Help links (AW-25) anywhere in the page open the
                                Help drawer in place through the same state as `?`. */}
                                        <HelpCenterProvider onOpenTarget={openHelpArticle}>
                                            <JobRuntimeDegradedBanner
                                                configured={jobRuntimeConfigured}
                                            />
                                            <LicenceMembersNotice
                                                summary={licenceSummary}
                                                userId={user.id}
                                            />
                                            <div className="flex-1 mx-auto w-full px-4 @sm/main:px-6 @3xl/main:px-8 py-6 @3xl/main:py-8 max-w-full @5xl/main:max-w-7xl">
                                                <ChatPanelProvider
                                                    open={chatOpen}
                                                    setOpen={setChatOpen}
                                                >
                                                    <AnonymousAccountContext
                                                        value={saveAccountStrip}
                                                    >
                                                        {children}
                                                    </AnonymousAccountContext>
                                                </ChatPanelProvider>
                                            </div>
                                        </HelpCenterProvider>

                                        <Footer apiVersion={apiVersion} />

                                        {/* Must stay the last child of <main>: its layout
                                effect has to run after the App Router's own
                                per-segment scroll handler in the same commit. */}
                                        <ScrollTopOnNavigate />
                                    </main>
                                </div>
                            </div>

                            <HelpDrawer
                                open={helpOpen}
                                onClose={closeHelp}
                                initialTab={helpTab}
                                initialTarget={helpTarget}
                                onboarding={{
                                    currentStep: onboardingCurrentStep,
                                    totalSteps: onboardingTotalSteps,
                                    onOpen: openOnboarding,
                                }}
                            />
                            <WhatsNewPanel
                                open={whatsNewOpen}
                                onClose={closeWhatsNew}
                                unreadCount={whatsNewUnread}
                                onUnreadCountChange={setWhatsNewUnread}
                            />

                            <CommandPalette
                                userId={user.id}
                                onOpenHelp={openHelpFromPalette}
                                sidebarCollapsed={sidebarCollapsed}
                                onSidebarCollapsedChange={handleSidebarCollapsedChange}
                                chatOpen={chatOpen}
                                onChatOpenChange={setChatOpenFromPalette}
                                temporaryAccount={saveAccountStrip !== null}
                            />
                        </AppLauncherProvider>
                    </CommandPaletteProvider>
                </FleetHubFlagProvider>
            </ChatProvider>
        </BackgroundActivityProvider>
    );
}
