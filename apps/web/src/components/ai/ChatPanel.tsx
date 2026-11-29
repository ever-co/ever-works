'use client';

import type { KeyboardEvent, PointerEvent, ReactNode } from 'react';
import { ChatPanelVisibleProvider } from '@/lib/hooks/use-chat-panel';
import { useMounted } from '@/lib/hooks/use-mounted';
import { cn } from '@/lib/utils/cn';
import { Tooltip } from '@/components/ui/tooltip';
import { ConversationPanelRouter } from './conversations/ConversationPanelRouter';
import { Bot, ChevronLeft, ChevronRight, GripVertical } from 'lucide-react';
import { useTranslations } from 'next-intl';

/** The panel's id, for the `aria-controls` of the controls that open, size and close it. */
export const EVER_SI_PANEL_ID = 'ever-si-panel';

/** The robot button on the sidebar's edge; the keyboard focus goes back to it when the panel collapses. */
export const EVER_SI_OPEN_BUTTON_ID = 'ever-si-open-button';

/**
 * Moves the keyboard focus to an element that the click being handled is about
 * to put on the page (the panel, or the button that reopens it), so the focus
 * does not fall back to the top of the document when its button goes away.
 */
export function focusElementSoon(id: string): void {
    if (typeof window === 'undefined') return;
    window.requestAnimationFrame(() => {
        document.getElementById(id)?.focus({ preventScroll: true });
    });
}

/**
 * A small round button on an edge: 24 px, the smallest target WCAG 2.2 allows.
 * Its surface stays opaque, hovered or not, because it lies half over a
 * hairline that must not show through it.
 */
const edgeButtonClass = cn(
    'flex items-center justify-center rounded-full cursor-pointer',
    'bg-white dark:bg-surface-dark',
    'border border-border dark:border-white/10',
    'text-text-muted dark:text-text-muted-dark',
    'hover:text-text dark:hover:text-white',
    'hover:border-border-secondary dark:hover:border-white/20',
    'shadow-sm hover:shadow transition-[color,border-color,box-shadow]',
    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary',
);

/** Chevrons point where the edge moves; in a right-to-left layout the panel grows the other way. */
const chevronClass = 'w-3.5 h-3.5 rtl:rotate-180';

interface ChatPanelProps {
    open: boolean;
    onClose: () => void;
}

export function ChatPanel({
    open,
    onClose,
    className,
    style,
}: ChatPanelProps & { className?: string; style?: React.CSSProperties }) {
    const mounted = useMounted();
    const t = useTranslations('dashboard.aiChat');

    return (
        <div
            className={cn(
                'relative h-full shrink-0',
                mounted && 'transition-all duration-200',
                className,
            )}
            style={style}
        >
            {/* Focusable from code only: the robot button on the sidebar's edge
                hands the focus over when it opens the panel. */}
            <aside
                id={EVER_SI_PANEL_ID}
                aria-label={t('panelTitle')}
                tabIndex={-1}
                className={cn(
                    'absolute inset-0 flex flex-col overflow-hidden outline-none',
                    'bg-white dark:bg-surface-dark',
                    'border-e border-border dark:border-border-dark',
                    mounted && 'transition-opacity duration-200',
                    open ? 'opacity-100' : 'opacity-0 pointer-events-none',
                )}
            >
                <div className="flex-1 flex flex-col min-h-0 w-full max-w-[60rem] mx-auto">
                    {/* The view stack: the assistant's ChatInterface as before,
                        plus one Agent's Conversations and the switcher. It stays
                        mounted while the panel is closed; the visibility flag
                        lets live delivery inside it stand down meanwhile. */}
                    <ChatPanelVisibleProvider visible={open}>
                        <ConversationPanelRouter onClose={onClose} />
                    </ChatPanelVisibleProvider>
                </div>
            </aside>
        </div>
    );
}

function EdgeTooltip({
    label,
    position,
    className,
    children,
}: {
    label: string;
    position: 'right' | 'left';
    className: string;
    children: ReactNode;
}) {
    // The tooltip wraps its trigger in an inline box, so the box is what sits
    // on the edge, and the button fills it.
    return (
        <div className={className}>
            <Tooltip content={label} position={position}>
                {children}
            </Tooltip>
        </div>
    );
}

/**
 * Ever SI, collapsed: a round 28 px robot button centred on the sidebar's
 * right edge, half over the page (one Ever shell, 2026-11-28). It replaces the
 * "Ever SI" sidebar row where the sidebar stands beside the page (lg and up);
 * below lg the sidebar is a drawer and keeps the row. Opening docks the panel
 * and moves the focus into it.
 */
export function ChatPanelExpandButton({ onClick }: { onClick: () => void }) {
    const t = useTranslations('dashboard.aiChat');
    const label = t('openPanel');
    return (
        <EdgeTooltip
            label={label}
            position="right"
            className="absolute top-1/2 -end-3.5 z-30 hidden -translate-y-1/2 lg:block"
        >
            <button
                type="button"
                id={EVER_SI_OPEN_BUTTON_ID}
                onClick={() => {
                    onClick();
                    focusElementSoon(EVER_SI_PANEL_ID);
                }}
                aria-label={label}
                aria-expanded={false}
                aria-controls={EVER_SI_PANEL_ID}
                data-testid="ever-si-handle"
                className={cn(edgeButtonClass, 'size-7')}
            >
                <Bot className="w-4 h-4" aria-hidden="true" />
            </button>
        </EdgeTooltip>
    );
}

export interface ChatPanelEdgeControlsProps {
    width: number;
    minWidth: number;
    maxWidth: number;
    /** Back to the robot button on the sidebar's edge. */
    onCollapse: () => void;
    /** On to Ever SI's full page, in place of the page. */
    onExpand: () => void;
    onResizeStart: (event: PointerEvent<HTMLDivElement>) => void;
    onResizeKey: (event: KeyboardEvent<HTMLDivElement>) => void;
    /** Double-click: back to the default width. */
    onResetWidth: () => void;
}

/**
 * The docked panel's edge, top to bottom: "<" collapse (back to the robot
 * button), the grip (drag; arrow keys, 64 px with Shift; double-click or Home
 * resets), and ">" on to the full page — as on Ever Teams and Ever Platform.
 */
export function ChatPanelEdgeControls({
    width,
    minWidth,
    maxWidth,
    onCollapse,
    onExpand,
    onResizeStart,
    onResizeKey,
    onResetWidth,
}: ChatPanelEdgeControlsProps) {
    const t = useTranslations('dashboard.aiChat');
    const collapseLabel = t('collapseChat');
    const expandLabel = t('expandChat');
    const resizeLabel = t('resizeChat');

    return (
        <>
            {/* The whole 8 px gutter drags; a hairline shows in it on hover, and
                the focus colour for the keyboard. */}
            <div
                role="separator"
                tabIndex={0}
                aria-orientation="vertical"
                aria-controls={EVER_SI_PANEL_ID}
                aria-label={resizeLabel}
                aria-describedby="chat-panel-resize-hint"
                aria-valuenow={width}
                aria-valuemin={minWidth}
                aria-valuemax={maxWidth}
                title={resizeLabel}
                data-testid="chat-panel-resize-handle"
                onPointerDown={(event) => {
                    if (event.button !== 0) return;
                    onResizeStart(event);
                }}
                onDoubleClick={onResetWidth}
                onKeyDown={onResizeKey}
                className="group/resize absolute inset-y-0 -end-1 z-20 flex w-2 cursor-col-resize touch-none justify-center outline-none"
            >
                <span
                    aria-hidden="true"
                    className="h-full w-px bg-transparent transition-colors group-hover/resize:bg-text/15 group-focus-visible/resize:w-0.5 group-focus-visible/resize:bg-primary group-active/resize:bg-text/25 dark:group-hover/resize:bg-white/20"
                />
                {/* The grip in its middle, between the edge's two buttons. */}
                <span
                    aria-hidden="true"
                    className="pointer-events-none absolute top-1/2 left-1/2 flex h-5 w-3 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-sm border border-border bg-white text-text-muted shadow-sm transition-colors group-hover/resize:text-text group-focus-visible/resize:border-primary dark:border-white/15 dark:bg-surface-dark dark:text-text-muted-dark dark:group-hover/resize:text-white"
                >
                    <GripVertical className="h-3 w-3" />
                </span>
                <span id="chat-panel-resize-hint" className="sr-only">
                    {t('panel.resizeHint')}
                </span>
            </div>
            <EdgeTooltip
                label={collapseLabel}
                position="right"
                className="absolute -end-3 top-[calc(50%-2.75rem)] z-30"
            >
                <button
                    type="button"
                    onClick={onCollapse}
                    aria-label={collapseLabel}
                    aria-controls={EVER_SI_PANEL_ID}
                    aria-expanded
                    data-testid="chat-panel-collapse"
                    className={cn(edgeButtonClass, 'size-6')}
                >
                    <ChevronLeft className={chevronClass} aria-hidden="true" />
                </button>
            </EdgeTooltip>
            <EdgeTooltip
                label={expandLabel}
                position="right"
                className="absolute -end-3 top-[calc(50%+1.25rem)] z-30"
            >
                <button
                    type="button"
                    onClick={onExpand}
                    aria-label={expandLabel}
                    aria-controls={EVER_SI_PANEL_ID}
                    data-testid="chat-panel-expand"
                    className={cn(edgeButtonClass, 'size-6')}
                >
                    <ChevronRight className={chevronClass} aria-hidden="true" />
                </button>
            </EdgeTooltip>
        </>
    );
}

/**
 * Ever SI's full page (the panel widened over the page, same conversation):
 * on its far edge, "<" goes back to the page it was widened from, with the
 * panel docked beside it at the width the person gave it.
 */
export function ChatPanelDockButton({ onDock }: { onDock: () => void }) {
    const t = useTranslations('dashboard.aiChat');
    const label = t('dockChat');
    return (
        <EdgeTooltip
            label={label}
            position="left"
            className="absolute end-3 top-1/2 z-30 -translate-y-1/2"
        >
            <button
                type="button"
                onClick={onDock}
                aria-label={label}
                aria-controls={EVER_SI_PANEL_ID}
                data-testid="chat-panel-dock"
                className={cn(edgeButtonClass, 'size-6')}
            >
                <ChevronLeft className={chevronClass} aria-hidden="true" />
            </button>
        </EdgeTooltip>
    );
}
