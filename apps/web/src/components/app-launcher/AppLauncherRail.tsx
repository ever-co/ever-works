'use client';

import { Fragment } from 'react';
import { useTranslations } from 'next-intl';
import { Plus } from 'lucide-react';
import type { AppLauncherItem } from '@ever-works/contracts';
import { captureAppLauncherEvent } from '@/lib/app-launcher/app-launcher-telemetry';
import { addAppUrlFrom, EVER_PLATFORM_CATALOG_ID } from '@/lib/app-launcher/ever-app-lines';
import { useAppLauncherList } from '@/lib/app-launcher/use-app-launcher-list';
import { useWorkspaceScope } from '@/lib/hooks/use-workspace-scope';
import { serializeWorkspaceScope } from '@/lib/workspace-scope';
import { cn } from '@/lib/utils/cn';
import { Tooltip } from '@/components/ui/tooltip';
import { AppLauncherButton } from './AppLauncherButton';
import { EverMark } from './EverMark';

/**
 * The App Launcher as a **left rail** (shared Ever shell, A3): a 3rem column
 * left of the sidebar, desktop only, one 32 px icon per app with a tooltip.
 *
 * Its top item is the **Ever mark** (owner, 2026-11-28): the turning Ever star
 * with the sidebar mark's magenta-to-cyan gradient, which the sidebar then does
 * not draw — one Ever figure, not two. It stands for Ever Platform: a same-tab
 * link to it when the list has its address, so Ever Platform's own tile is not
 * repeated below; without an address it is only the mark.
 *
 * The tiles are drawn as Ever Teams draws them: the app's icon at 32 px with
 * rounded corners and only a hairline ring — no white plate, no thick border.
 * The current app carries a 4 × 20 px primary bar on its left edge and is not
 * a link; every other app opens in the same tab (owner, 2026-11-26), as a plain
 * link, so Ctrl/Cmd/middle-click still opens a new one; an app that is announced
 * but has no address yet ("Soon") is shown, dimmed, and opens nothing. After a
 * thin separator, the rail ends with a "+" that leads to Ever Platform's page
 * for adding your own apps (S7), when there is one.
 *
 * It shows the same list as the panel, in the same order — Pinned, Ever apps,
 * Your apps, each as the person arranged it in Manage apps (Show / Pin /
 * order) — because it reads the same registry through the same cache. The
 * launcher's own control sits at the foot of the rail, so the full panel (with
 * Manage apps) and the command palette's "Open App Launcher" keep working in
 * this position too.
 *
 * Mounted by the dashboard shell only when the person picked the rail AND the
 * viewport is desktop-wide: on phones the rail falls back to the sidebar mark.
 */

const SECTIONS = ['pinned', 'platforms', 'works'] as const;

const LOCAL_HTTP_HOSTNAMES = ['localhost', '127.0.0.1'];

/**
 * The panel's address rule (FR-32, `packages/app-launcher/src/safe-url.ts`),
 * restated here so the rail does not pull the Lit element into the first chunk:
 * `https` only, no credentials; plain `http` to localhost in development only.
 */
export function safeRailUrl(value: unknown): string | null {
    if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) return null;
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return null;
    }
    if (url.username !== '' || url.password !== '') return null;
    if (url.protocol === 'https:') return value;
    if (url.protocol !== 'http:' || process.env.NODE_ENV !== 'development') return null;
    return LOCAL_HTTP_HOSTNAMES.includes(url.hostname) ? value : null;
}

function initialsOf(name: string): string {
    return name
        .split(/\s+/)
        .filter((part) => part.length > 0)
        .slice(0, 2)
        .map((part) => part.charAt(0).toUpperCase())
        .join('');
}

/** `platform:cal-diy` → `cal-diy`; anything else has no catalog entry. */
function catalogIdFromKey(key: string): string | undefined {
    return key.startsWith('platform:') ? key.slice('platform:'.length) : undefined;
}

/** Ever Platform's key in the list: the rail's Ever mark stands for it. */
export const EVER_PLATFORM_ITEM_KEY = `platform:${EVER_PLATFORM_CATALOG_ID}`;

/**
 * An app's tile, as Ever Teams draws it (`app-glyph.tsx`): 32 px, rounded at
 * 28 %, and only a hairline ring so a dark icon keeps its outline on a dark
 * rail — no white plate, no padding, no outlined box around each icon.
 */
export const RAIL_GLYPH_CLASS =
    'size-8 shrink-0 select-none rounded-[28%] ring-1 ring-text/10 dark:ring-white/20';

/** The neutral plate of a tile without an icon (initials) and of the "+". */
const RAIL_PLATE_CLASS =
    'inline-flex items-center justify-center bg-text/[0.07] text-xs font-medium text-text-muted dark:bg-white/10 dark:text-text-muted-dark';

function AppIcon({ item }: { item: AppLauncherItem }) {
    if (item.iconDataUri) {
        return (
            // A data: URI drawn on a 32 px tile; next/image adds nothing here.
            // eslint-disable-next-line @next/next/no-img-element
            <img
                src={item.iconDataUri}
                alt=""
                width={32}
                height={32}
                draggable={false}
                data-testid="app-launcher-rail-glyph"
                className={cn(RAIL_GLYPH_CLASS, 'object-cover')}
            />
        );
    }
    return (
        <span
            aria-hidden="true"
            data-testid="app-launcher-rail-glyph"
            className={cn(RAIL_GLYPH_CLASS, RAIL_PLATE_CLASS)}
        >
            {initialsOf(item.name)}
        </span>
    );
}

const SLOT = 'relative flex size-10 items-center justify-center rounded-lg';

/** Hover and keyboard focus of a rail link, as on Ever Teams. */
const RAIL_LINK_CLASS = cn(
    'outline-none transition-colors hover:bg-text/5 focus-visible:ring-[3px] focus-visible:ring-text/25',
    'dark:hover:bg-white/5 dark:focus-visible:ring-white/25',
);

/**
 * The Ever mark at the head of the rail: same gradient and pace as the
 * sidebar's (`EverMark`, 9 s per turn, `motion-safe:` only), on the tiles'
 * 32 px box. A same-tab link to Ever Platform, named by it, when the list has
 * its address; otherwise only the mark, decorative.
 */
function EverMarkTile({ platform }: { platform: AppLauncherItem | undefined }) {
    const url = platform && platform.status !== 'soon' ? safeRailUrl(platform.url) : null;
    const mark = <EverMark className="size-8" />;
    if (!platform || url === null) {
        return (
            <span aria-hidden="true" className={SLOT} data-testid="app-launcher-rail-mark">
                {mark}
            </span>
        );
    }
    const pinned = platform.pinned === true || platform.section === 'pinned';
    const reportOpened = () =>
        captureAppLauncherEvent({
            name: 'app_launcher_item_opened',
            properties: {
                item_kind: 'platform',
                catalog_id: EVER_PLATFORM_CATALOG_ID,
                position: 0,
                pinned,
            },
        });
    return (
        <Tooltip content={platform.name} position="right">
            <a
                href={url}
                referrerPolicy="no-referrer"
                aria-label={platform.name}
                data-testid="app-launcher-rail-mark"
                className={cn(SLOT, RAIL_LINK_CLASS)}
                onClick={reportOpened}
                onAuxClick={(event) => {
                    // A middle click opens it in a new tab without a click event.
                    if (event.button === 1) reportOpened();
                }}
            >
                {mark}
            </a>
        </Tooltip>
    );
}

function RailItem({ item, position }: { item: AppLauncherItem; position: number }) {
    const t = useTranslations('dashboard.appLauncher');
    const pinned = item.pinned === true || item.section === 'pinned';

    if (item.current === true) {
        return (
            <Tooltip content={item.name} position="right">
                <span aria-current="page" className={SLOT} data-testid="app-launcher-rail-current">
                    <span
                        aria-hidden="true"
                        className="absolute -start-1 top-1/2 h-5 w-1 -translate-y-1/2 rounded-e-full bg-primary"
                        data-testid="app-launcher-rail-current-bar"
                    />
                    <AppIcon item={item} />
                    <span className="sr-only">{t('railCurrentApp', { app: item.name })}</span>
                </span>
            </Tooltip>
        );
    }

    const url = item.status === 'soon' ? null : safeRailUrl(item.url);
    if (url === null) {
        const label = item.status === 'soon' ? t('railSoonApp', { app: item.name }) : item.name;
        return (
            <Tooltip content={label} position="right">
                <span
                    aria-disabled="true"
                    className={cn(SLOT, 'cursor-not-allowed opacity-50')}
                    data-testid="app-launcher-rail-inert"
                >
                    <AppIcon item={item} />
                    <span className="sr-only">{label}</span>
                </span>
            </Tooltip>
        );
    }

    const catalogId = item.kind === 'platform' ? catalogIdFromKey(item.key) : undefined;
    const reportOpened = () =>
        captureAppLauncherEvent({
            name: 'app_launcher_item_opened',
            properties: {
                item_kind: item.kind,
                ...(catalogId === undefined ? {} : { catalog_id: catalogId }),
                position,
                pinned,
            },
        });
    return (
        <Tooltip content={item.name} position="right">
            <a
                href={url}
                referrerPolicy="no-referrer"
                aria-label={item.name}
                className={cn(SLOT, RAIL_LINK_CLASS)}
                onClick={reportOpened}
                onAuxClick={(event) => {
                    // A middle click opens it in a new tab without a click event.
                    if (event.button === 1) reportOpened();
                }}
            >
                <AppIcon item={item} />
            </a>
        </Tooltip>
    );
}

/** S7's "+": the rail's last slot, after a separator, a same-tab link to Ever Platform's Apps page. */
function AddAppItem({ href }: { href: string }) {
    const t = useTranslations('dashboard.appLauncher');
    const label = t('addAppLabel');
    return (
        <Tooltip content={label} position="right">
            <a
                href={href}
                referrerPolicy="no-referrer"
                aria-label={label}
                data-testid="app-launcher-rail-add"
                className={cn(SLOT, RAIL_LINK_CLASS)}
            >
                <span aria-hidden="true" className={cn(RAIL_GLYPH_CLASS, RAIL_PLATE_CLASS)}>
                    <Plus className="size-4" strokeWidth={1.5} />
                </span>
            </a>
        </Tooltip>
    );
}

export function AppLauncherRail() {
    const t = useTranslations('dashboard.appLauncher');
    const scope = useWorkspaceScope();
    const scopeKey = scope === null ? null : serializeWorkspaceScope(scope);
    const { data, loading } = useAppLauncherList(scopeKey);
    // The same address rule as every rail link (FR-32), on top of the derivation's own.
    const addAppUrl = safeRailUrl(addAppUrlFrom(data));

    // The Ever mark at the top stands for Ever Platform, hidden in Manage apps
    // or not: the mark is always drawn, and Ever Platform's tile is not repeated.
    const platform = data?.items.find((item) => item.key === EVER_PLATFORM_ITEM_KEY);
    const groups = SECTIONS.map((section) => ({
        section,
        items: (data?.items ?? []).filter(
            (item) =>
                item.visible !== false &&
                item.section === section &&
                item.key !== EVER_PLATFORM_ITEM_KEY,
        ),
    })).filter(({ items }) => items.length > 0);
    // Positions count the rail's slots across the groups, the way the panel's
    // grid counts its tiles: the Ever mark is slot 0, so the apps start at 1.
    const offsets = groups.map(
        (_, index) =>
            1 + groups.slice(0, index).reduce((sum, group) => sum + group.items.length, 0),
    );

    return (
        <nav
            aria-label={t('railLabel')}
            data-testid="app-launcher-rail"
            className="flex h-full w-12 shrink-0 flex-col items-center border-e border-border bg-white py-3 dark:border-border-dark dark:bg-surface-dark"
        >
            {/* `w-full`: the scroller spans the column. Shrink-wrapped to the
                40 px tiles it would clip the current app's bar, which sits
                4 px outside its tile. */}
            <div
                data-testid="app-launcher-rail-scroller"
                className="flex min-h-0 w-full flex-1 flex-col items-center gap-2 overflow-y-auto"
            >
                <div className="mb-1 flex w-full shrink-0 justify-center">
                    <EverMarkTile platform={platform} />
                </div>
                {data === null && loading
                    ? Array.from({ length: 4 }, (_, index) => (
                          <span
                              key={index}
                              aria-hidden="true"
                              className="m-1 size-8 rounded-[28%] bg-surface-secondary dark:bg-surface-secondary-dark"
                          />
                      ))
                    : groups.map(({ section, items }, groupIndex) => (
                          // The list spans the column, so the current app's bar sits at
                          // the column's edge instead of being clipped by the scroller.
                          <Fragment key={section}>
                              {groupIndex > 0 && (
                                  <span
                                      aria-hidden="true"
                                      className="h-px w-6 shrink-0 bg-border dark:bg-border-dark"
                                  />
                              )}
                              <ul className="flex w-full flex-col items-center gap-1">
                                  {items.map((item, index) => (
                                      <li key={item.key} className="flex w-full justify-center">
                                          <RailItem
                                              item={item}
                                              position={offsets[groupIndex] + index}
                                          />
                                      </li>
                                  ))}
                              </ul>
                          </Fragment>
                      ))}
                {data !== null && addAppUrl !== null && (
                    // A thin separator, then the "+" at the end (as on Ever Teams).
                    <div className="mt-1 flex w-full shrink-0 flex-col items-center gap-2">
                        <span
                            aria-hidden="true"
                            className="h-px w-6 shrink-0 bg-border dark:bg-border-dark"
                        />
                        <AddAppItem href={addAppUrl} />
                    </div>
                )}
            </div>
            <div className="pt-2">
                <AppLauncherButton variant="rail" />
            </div>
        </nav>
    );
}
