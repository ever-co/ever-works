'use client';

import {
    createContext,
    useContext,
    useEffect,
    useMemo,
    useState,
    type Dispatch,
    type ReactNode,
    type SetStateAction,
} from 'react';

/**
 * Lightweight context exposing the dashboard chat panel's open/close
 * controls so pages can collapse the panel programmatically (e.g.
 * the `/new` page wants the prompt to take the full main column on
 * first land). The provider is mounted by the dashboard layout
 * client; consumers outside the dashboard layout get `null` and can
 * skip the call.
 */
export interface ChatPanelControls {
    open: boolean;
    /**
     * Opens or closes the panel. A person's own action is remembered for the
     * next visit (`remember`, the default); a page that only makes room for
     * itself — `/new` closing the panel on arrival — passes
     * `{ remember: false }`, so it never turns into the person's choice.
     */
    setOpen: (value: boolean, options?: ChatPanelOpenOptions) => void;
}

export interface ChatPanelOpenOptions {
    /** Store the new state as the person's choice (default `true`). */
    remember?: boolean;
}

const ChatPanelContext = createContext<ChatPanelControls | null>(null);

export function ChatPanelProvider({
    open,
    setOpen,
    children,
}: ChatPanelControls & { children: ReactNode }) {
    const value = useMemo(() => ({ open, setOpen }), [open, setOpen]);
    return <ChatPanelContext.Provider value={value}>{children}</ChatPanelContext.Provider>;
}

export function useChatPanel(): ChatPanelControls | null {
    return useContext(ChatPanelContext);
}

/**
 * Whether the docked panel's contents are on screen. On desktop the panel
 * stays mounted while closed or collapsed (so its view stack, drafts and
 * scroll position survive), which means anything inside it that holds a
 * connection open has to ask this instead of relying on unmount. Outside the
 * panel there is no provider and the answer is `true`: a view rendered
 * elsewhere is on screen whenever it is mounted.
 */
const ChatPanelVisibleContext = createContext<boolean>(true);

export function ChatPanelVisibleProvider({
    visible,
    children,
}: {
    visible: boolean;
    children?: ReactNode;
}) {
    return (
        <ChatPanelVisibleContext.Provider value={visible}>
            {children}
        </ChatPanelVisibleContext.Provider>
    );
}

export function useChatPanelVisible(): boolean {
    return useContext(ChatPanelVisibleContext);
}

// ── Resize affordances for the docked panel's drag handle ─────────────────
//
// Pure helpers, so the layout's handle and its spec agree on the numbers. The
// same bounds as Ever Teams' and Ever Platform's Ever SI panel (one Ever shell,
// 2026-11-28): at least 320 px, at most 640 px and never more than half the
// window, 384 px by default, 16 px per arrow key and 64 with Shift.

/** Narrowest the panel may be made. */
export const CHAT_PANEL_MIN_WIDTH = 320;
/** Widest the panel may be made, on a window wide enough for it (see the half-window cap). */
export const CHAT_PANEL_MAX_WIDTH = 640;
/** The width a double-click or `Home` restores (FR-17): the default width. */
export const CHAT_PANEL_RESET_WIDTH = 384;
/** How far one `←` / `→` press moves the edge. */
export const CHAT_PANEL_KEYBOARD_STEP = 16;
/** How far one `Shift`+`←` / `→` press moves the edge. */
export const CHAT_PANEL_KEYBOARD_SHIFT_STEP = CHAT_PANEL_KEYBOARD_STEP * 4;
/** Widest the panel may be, as a share of the viewport (FR-16). */
export const CHAT_PANEL_MAX_VIEWPORT_SHARE = 0.5;

/**
 * The narrowest window in which Ever SI starts docked open for a person who
 * has not opened or closed it yet (owner, 2026-11-28): a 240 px sidebar and
 * the 384 px panel still leave the page more than 640 px. Narrower windows
 * start collapsed, with the robot button on the sidebar's edge.
 */
export const CHAT_PANEL_DEFAULT_OPEN_MIN_VIEWPORT = 1280;

/**
 * Whether the panel starts open: the person's remembered choice when there is
 * one (`chat-panel-open` cookie), else open only in a window at least
 * {@link CHAT_PANEL_DEFAULT_OPEN_MIN_VIEWPORT} wide. Opening by default is not
 * a choice, so nothing is stored until the person opens or closes it.
 */
export function chatPanelOpenByDefault(
    rememberedChoice: boolean | null,
    viewportWidth: number,
): boolean {
    if (rememberedChoice !== null) return rememberedChoice;
    return viewportWidth >= CHAT_PANEL_DEFAULT_OPEN_MIN_VIEWPORT;
}

/** The widest the panel may be in a window this wide: 640 px, or half the window when that is less. */
export function maxChatPanelWidth(viewportWidth: number): number {
    const half = Math.floor(viewportWidth * CHAT_PANEL_MAX_VIEWPORT_SHARE);
    return Math.max(CHAT_PANEL_MIN_WIDTH, Math.min(CHAT_PANEL_MAX_WIDTH, half));
}

/** Bound a width to ≥ 320 px and ≤ 640 px or half the viewport, whichever is less. */
export function clampChatPanelWidth(width: number, viewportWidth: number): number {
    return Math.max(
        CHAT_PANEL_MIN_WIDTH,
        Math.min(maxChatPanelWidth(viewportWidth), Math.round(width)),
    );
}

/** The width the reset gestures restore, bounded like every other width. */
export function resetChatPanelWidth(viewportWidth: number): number {
    return clampChatPanelWidth(CHAT_PANEL_RESET_WIDTH, viewportWidth);
}

/**
 * The width a key press on the focused handle asks for, or `null` for a key
 * the handle does not use. The handle sits on the panel's right edge, so `→`
 * widens and `←` narrows; with `Shift` the step is four times bigger. In a
 * right-to-left layout the caller passes `direction: -1`, as the edge then
 * moves the other way.
 */
export function chatPanelWidthForKey(
    key: string,
    width: number,
    viewportWidth: number,
    { shiftKey = false, direction = 1 }: { shiftKey?: boolean; direction?: 1 | -1 } = {},
): number | null {
    const step = (shiftKey ? CHAT_PANEL_KEYBOARD_SHIFT_STEP : CHAT_PANEL_KEYBOARD_STEP) * direction;
    if (key === 'ArrowRight') return clampChatPanelWidth(width + step, viewportWidth);
    if (key === 'ArrowLeft') return clampChatPanelWidth(width - step, viewportWidth);
    if (key === 'Home') return resetChatPanelWidth(viewportWidth);
    return null;
}

// ── Persisted width of the docked panel ───────────────────────────────────

/** The width the panel starts at before anything has been saved. */
export const DEFAULT_CHAT_PANEL_WIDTH = CHAT_PANEL_RESET_WIDTH;

/** localStorage key the resizable width is remembered under. */
export const CHAT_PANEL_WIDTH_STORAGE_KEY = 'chat-width';

/**
 * The width the previous session saved, or `null` when nothing usable is
 * stored — a first visit, cleared storage, or a corrupted value.
 */
export function readSavedChatPanelWidth(): number | null {
    try {
        const raw = localStorage.getItem(CHAT_PANEL_WIDTH_STORAGE_KEY);
        if (!raw) return null;
        const parsed = parseInt(raw, 10);
        return Number.isFinite(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

/**
 * The width a saved value may actually be adopted at on THIS viewport.
 *
 * A width is clamped when it is dragged, but it is dragged against the
 * viewport of the moment: 640 px is legal in a 1600 px window, and that
 * number is what gets saved. Opened later in a 1024 px window it would take
 * well over half of it. `layout-client.tsx` used to carry a mount-time
 * effect for exactly this, but with `[]` deps it closed over the first
 * render's width — always the default — so it only ever fired below 760 px.
 * Before EW-817 that did not show, because the race overwrote the saved width
 * anyway; now the saved width is authoritative, so the guard has to live
 * where the value is actually known. FR-16: at most half the viewport.
 *
 * Both bounds, not just the upper one. A viewport narrow enough that half of
 * it is under {@link CHAT_PANEL_MIN_WIDTH} has no valid width left to pick, so
 * there the 240 floor of the effect this replaces is kept — and a 240 saved
 * that way would otherwise be adopted verbatim on the next desktop visit,
 * docking the panel 80 px below the minimum its own handle advertises as
 * `aria-valuemin`. Anywhere else, `clampChatPanelWidth` applies the same
 * [min, max] bounds the drag and keyboard paths already enforce.
 */
export function adoptableChatPanelWidth(saved: number | null): number {
    const width = saved ?? DEFAULT_CHAT_PANEL_WIDTH;
    try {
        const max = Math.floor(window.innerWidth * CHAT_PANEL_MAX_VIEWPORT_SHARE);
        // Nothing in [CHAT_PANEL_MIN_WIDTH, max] to choose from: this is the
        // mobile-overlay range, where no docked panel renders at all.
        if (max < CHAT_PANEL_MIN_WIDTH) return Math.max(240, max);
        return clampChatPanelWidth(width, window.innerWidth);
    } catch {
        // No window (or a hostile one): the unclamped width is still better
        // than losing the user's preference outright.
        return width;
    }
}

/**
 * The docked panel's resizable width, round-tripped through localStorage.
 *
 * The `savedWidthAdopted` gate between the two effects below is the whole
 * point (EW-817) — the gate alone, not their declaration order, which is not
 * load-bearing: a state flag is only observable in a LATER commit, so putting
 * the persist effect first changes nothing. (Checked, by swapping them: the
 * suite stays green. The claim that the order mattered was in this comment
 * first, and it was wrong in the way that costs the most — it invites the
 * next reader to preserve the order while swapping the state gate for a ref,
 * which is the one substitution that actually breaks this.) Storage may only be written
 * once the saved width has been read *and* committed to state — otherwise the
 * persist effect fires on the first commit, while `chatWidth` is still the
 * default, and overwrites the width the user dragged to last session.
 *
 * The gate is state rather than a ref on purpose, and the difference is not
 * stylistic. A ref flips during the very commit the read happens in, so the
 * persist effect — which runs straight after, still holding the first render's
 * `chatWidth` in its closure — sees an open gate and writes the default to
 * storage. It then corrects itself on the next render, so a single mount ends
 * up looking right; but under React's StrictMode double mount (dev builds) the
 * read effect runs a second time in that same commit, reads the default back,
 * and the panel snaps to the default again. A state flag cannot do that: it only opens
 * the gate in a later render, one where `chatWidth` is already the adopted
 * width, so the default is never written at all and a second read has nothing
 * stale to find. `use-chat-panel.unit.spec.ts` pins that no-intermediate-write
 * property directly, because jsdom does not reproduce the double invocation.
 *
 * The flag also keeps a first-ever visit persisting the default: it changes
 * even when the width does not, so the persist effect still gets its turn.
 *
 * ## What this hook CANNOT do for you
 *
 * `isChatExpanded` suppresses the write while it is true; it cannot suppress
 * the write on the commit where it goes true → false. On that commit
 * `chatWidth` is whatever the caller left there, and if that is still the
 * expanded width, the expanded width is what gets persisted. The hook has no
 * way to tell "1240 because the panel is expanded" from "1240 because the
 * user dragged there" — expansion sets the flag and the width in one batch,
 * so by the time the hook sees the flag the pre-expand width is already gone.
 *
 * So the contract is on the caller: **every path out of expanded mode must
 * restore the resizable width in the same batch as clearing the flag.**
 * `ensureResizableMode`, `setChatOpen(true, true)`, `startDrag`,
 * `resetChatWidth` and `handleResizeKey` all do. `handleCollapse` did not
 * until EW-817's follow-up, and one click of the collapse chevron therefore
 * wrote the expanded width over the user's saved one.
 */
export function useChatPanelWidth(
    isChatExpanded: boolean,
): readonly [number, Dispatch<SetStateAction<number>>] {
    const [chatWidth, setChatWidth] = useState<number>(DEFAULT_CHAT_PANEL_WIDTH);
    const [savedWidthAdopted, setSavedWidthAdopted] = useState(false);

    // Adopted after mount, never during render: browser storage does not exist
    // on the server, so reading it while rendering would make the server HTML
    // and the hydrated panel disagree on the width.
    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- one-shot: the saved width is only knowable after mount.
        setChatWidth(adoptableChatPanelWidth(readSavedChatPanelWidth()));
        // Opens the persist gate below — in a later render, where `chatWidth`
        // is already the adopted width.
        setSavedWidthAdopted(true);
    }, []);

    useEffect(() => {
        if (!savedWidthAdopted) return;
        // Only persist the width in resizable (non-expanded) mode. This keeps
        // the expanded width from overwriting the user's preferred resizable
        // width in localStorage.
        if (isChatExpanded) return;
        try {
            localStorage.setItem(CHAT_PANEL_WIDTH_STORAGE_KEY, String(chatWidth));
        } catch {}
    }, [chatWidth, isChatExpanded, savedWidthAdopted]);

    return [chatWidth, setChatWidth] as const;
}
