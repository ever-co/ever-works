'use client';

import {
    lazy,
    Suspense,
    useCallback,
    useEffect,
    useId,
    useLayoutEffect,
    useRef,
    useState,
    type CSSProperties,
    type KeyboardEvent,
    type PointerEvent,
    type ReactNode,
} from 'react';
import { useTranslations } from 'next-intl';
import { Code2, GripHorizontal, Type } from 'lucide-react';
import { cn } from '@/lib/utils/cn';
import { validatorLength } from '@/lib/utils/text-length';
import type { MarkdownFieldVariant } from '@/lib/markdown/markdown-equivalence';
import {
    useIsClient,
    useMarkdownFieldModePreference,
    type MarkdownFieldMode,
} from '@/lib/markdown/use-markdown-field-mode';

// Tiptap loads with the first rich editor shown, not with every form.
const RichMarkdownEditor = lazy(() => import('./RichMarkdownEditor'));

const MODES: readonly MarkdownFieldMode[] = ['rich', 'markdown'];

/** One line of `text-sm leading-relaxed` text, and the box's vertical padding, in px. */
const LINE_PX = 22;
const PADDING_PX = 16;
/** How tall the box grows by itself with its content before it scrolls. */
const AUTO_MAX_PX = 448;
/** How far a drag or a key may take it: the whole content, or this share of the window if more. */
const DRAG_MAX_VIEWPORT_SHARE = 0.8;
const KEY_STEP_PX = 24;
const KEY_PAGE_PX = 96;

/**
 * `true` when a `MarkdownField` value is over its `maxLength`: the trimmed
 * text (what the forms save), counted like the API counts it. The field's
 * counter counts the same way, so the two never disagree.
 */
export function isOverMarkdownLimit(value: string, maxLength: number): boolean {
    return validatorLength(value.trim()) > maxLength;
}

/** The tallest a drag or a key may make the box: all of its content, or most of the window if that is more. */
function dragMaxHeight(element: HTMLElement | null, minHeight: number): number {
    const viewport = typeof window === 'undefined' ? 0 : window.innerHeight;
    const content = element
        ? element.scrollHeight + (element.offsetHeight - element.clientHeight)
        : 0;
    return Math.round(Math.max(minHeight, content, viewport * DRAG_MAX_VIEWPORT_SHARE));
}

export interface MarkdownFieldProps {
    /** id of the editable element (the textarea, or the rich editor); every other id derives from it. */
    id: string;
    label: string;
    /** Markdown, as the API stores it. */
    value: string;
    onChange: (value: string) => void;
    /**
     * `document` (the default): a Markdown description. `lines`: one item per
     * line (Definition-of-Done criteria): the rich editor makes each line one
     * paragraph of inline formatting, and the value stays one item per line.
     * `inline`: one line of inline formatting, for a text the API keeps on
     * one line (a Work's description).
     */
    variant?: MarkdownFieldVariant;
    /**
     * Shown as a live `n / max` counter, counted like the API's `@MaxLength`.
     * Over it, the field marks itself invalid and says so; the caller refuses
     * to save (`isOverMarkdownLimit`). Typing is never blocked: a paste that
     * goes over is shortened by the user, not cut silently.
     */
    maxLength?: number;
    /** The box's minimum height, in lines of text. */
    rows?: number;
    placeholder?: string;
    /** Replaces the default "saved as Markdown" hint under the field. */
    hint?: ReactNode;
    /** Validation message for the field (renders under it, linked by aria-describedby). */
    error?: string | null;
    required?: boolean;
    disabled?: boolean;
    autoFocus?: boolean;
    /** Keep the label for assistive tech only, when a heading above already names the field. */
    hideLabel?: boolean;
    /** Submits the value under this name with a surrounding `<form>` (a hidden input). */
    name?: string;
    onBlur?: () => void;
    className?: string;
    'data-testid'?: string;
}

/**
 * The one field for long Markdown text — record descriptions, a Goal's
 * Definition of Done — on every create and edit form.
 *
 *  - **Rich text** (the default): a WYSIWYG editor (Tiptap, as in the Knowledge
 *    Base) that reads and writes Markdown, with a small toolbar and the usual
 *    shortcuts and Markdown input rules (`## `, `- `, `**bold**`).
 *  - **Markdown**: the same value as plain Markdown source in a monospace
 *    textarea, for those who prefer to write it.
 *
 * The value is always the Markdown string the API stores: switching modes
 * never changes it, and opening a value in the rich editor does not either —
 * only an edit there writes (normalized) Markdown back. A value the rich
 * editor cannot keep exactly (a table, an image, a footnote, a task list, raw
 * HTML; checked against the renderer the detail pages use) opens as Markdown,
 * with a note, so nothing is lost. The choice of mode is remembered in this
 * browser for every field.
 *
 * The box grows with its content up to a height, then scrolls; the handle
 * under it resizes it by dragging, or from the keyboard (Arrow keys, Page
 * Up / Down, Home / End; a double click or Escape returns it to automatic).
 *
 * Accessibility: the label names the editable element in both modes; the
 * mode switch is a radio group (Arrow keys move); the hint, the counter, the
 * note and the error are wired through `aria-describedby`.
 */
export function MarkdownField({
    id,
    label,
    value,
    onChange,
    variant = 'document',
    maxLength,
    rows = 6,
    placeholder,
    hint,
    error,
    required,
    disabled,
    autoFocus,
    hideLabel = false,
    name,
    onBlur,
    className,
    'data-testid': testId,
}: MarkdownFieldProps) {
    const t = useTranslations('common.markdown');
    const isClient = useIsClient();
    const [preference, setPreference] = useMarkdownFieldModePreference();
    // This field's own switch, over the remembered choice; and why the rich
    // editor refused the value, if it did.
    const [choice, setChoice] = useState<MarkdownFieldMode | null>(null);
    const [unavailable, setUnavailable] = useState<'complex' | 'unsupported' | null>(null);
    const requested = choice ?? preference ?? 'rich';
    const mode: MarkdownFieldMode = requested === 'rich' && !unavailable ? 'rich' : 'markdown';

    const baseId = useId();
    const labelId = `${baseId}-label`;
    const hintId = `${baseId}-hint`;
    const counterId = `${baseId}-counter`;
    const noteId = `${baseId}-note`;
    const errorId = `${baseId}-error`;

    // Counted like the API's `@MaxLength` (an emoji is one character, not
    // two), on the trimmed text every form saves.
    const length = validatorLength(value.trim());
    const overLimit = typeof maxLength === 'number' && length > maxLength;
    const invalid = Boolean(error) || overLimit;
    // The caller's message first; over the limit, the field says so itself.
    const message = error || (overLimit ? t('tooLong', { count: length, max: maxLength }) : null);
    const describedBy = [
        hintId,
        maxLength ? counterId : null,
        unavailable && mode === 'markdown' ? noteId : null,
        message ? errorId : null,
    ]
        .filter(Boolean)
        .join(' ');

    // ── Size ────────────────────────────────────────────────────────────
    const minHeight = Math.max(rows, 2) * LINE_PX + PADDING_PX;
    // `null`: automatic (grows with the content up to AUTO_MAX_PX).
    const [manualHeight, setManualHeight] = useState<number | null>(null);
    // The box's height and how far it may be resized, as the separator reports them.
    const [size, setSize] = useState({ height: minHeight, max: minHeight });
    const scrollRef = useRef<HTMLElement | null>(null);
    const observerRef = useRef<ResizeObserver | null>(null);
    const dragRef = useRef<{ startY: number; startHeight: number; maxHeight: number } | null>(null);

    const setScrollElement = useCallback(
        (element: HTMLElement | null) => {
            observerRef.current?.disconnect();
            scrollRef.current = element;
            if (!element || typeof ResizeObserver === 'undefined') return;
            observerRef.current = new ResizeObserver(() => {
                setSize({
                    height: Math.round(element.getBoundingClientRect().height),
                    max: dragMaxHeight(element, minHeight),
                });
            });
            observerRef.current.observe(element);
        },
        [minHeight],
    );
    useEffect(() => () => observerRef.current?.disconnect(), []);

    // The textarea sizes itself to its text (a contenteditable does that on its own).
    useLayoutEffect(() => {
        const element = scrollRef.current;
        if (mode !== 'markdown' || !(element instanceof HTMLTextAreaElement)) return;
        if (manualHeight !== null) {
            element.style.height = `${manualHeight}px`;
            return;
        }
        element.style.height = 'auto';
        const border = element.offsetHeight - element.clientHeight;
        const content = element.scrollHeight + border;
        element.style.height = `${Math.min(Math.max(content, minHeight), AUTO_MAX_PX)}px`;
    }, [mode, value, manualHeight, minHeight, isClient]);

    const currentHeight = (): number =>
        Math.round(scrollRef.current?.getBoundingClientRect().height ?? manualHeight ?? minHeight);
    const resizeTo = (next: number, maxHeight: number) =>
        setManualHeight(Math.round(Math.min(Math.max(next, minHeight), maxHeight)));

    const onHandlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture?.(event.pointerId);
        dragRef.current = {
            startY: event.clientY,
            startHeight: currentHeight(),
            maxHeight: dragMaxHeight(scrollRef.current, minHeight),
        };
    };
    const onHandlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
        const drag = dragRef.current;
        if (!drag) return;
        resizeTo(drag.startHeight + (event.clientY - drag.startY), drag.maxHeight);
    };
    const onHandlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
        dragRef.current = null;
        event.currentTarget.releasePointerCapture?.(event.pointerId);
    };
    const onHandleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        const maxHeight = dragMaxHeight(scrollRef.current, minHeight);
        const height = currentHeight();
        const step = event.shiftKey ? KEY_PAGE_PX : KEY_STEP_PX;
        let next: number | null = null;
        if (event.key === 'ArrowDown') next = height + step;
        else if (event.key === 'ArrowUp') next = height - step;
        else if (event.key === 'PageDown') next = height + KEY_PAGE_PX;
        else if (event.key === 'PageUp') next = height - KEY_PAGE_PX;
        else if (event.key === 'Home') next = minHeight;
        else if (event.key === 'End') next = maxHeight;
        else if (event.key === 'Escape' && manualHeight !== null) {
            event.preventDefault();
            setManualHeight(null);
            return;
        }
        if (next === null) return;
        event.preventDefault();
        resizeTo(next, maxHeight);
    };

    // ── Mode switch ─────────────────────────────────────────────────────
    const modeRefs = useRef<Record<MarkdownFieldMode, HTMLButtonElement | null>>({
        rich: null,
        markdown: null,
    });
    const selectMode = (next: MarkdownFieldMode, focus: boolean) => {
        setChoice(next);
        setPreference(next);
        // Asking for the rich editor again re-checks the value as it is now.
        if (next === 'rich') setUnavailable(null);
        if (focus) modeRefs.current[next]?.focus();
    };
    const onModeKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
        const index = MODES.indexOf(mode);
        let next: MarkdownFieldMode | null = null;
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown')
            next = MODES[(index + 1) % MODES.length];
        else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
            next = MODES[(index - 1 + MODES.length) % MODES.length];
        }
        if (!next) return;
        event.preventDefault();
        selectMode(next, true);
    };
    const onUnavailable = useCallback(
        (reason: 'complex' | 'unsupported') => setUnavailable(reason),
        [],
    );

    // A click on the label lands in the rich editor too (a <label> only focuses form controls).
    const focusEditor = () => {
        if (mode === 'rich') document.getElementById(id)?.focus();
    };

    const boxStyle: CSSProperties =
        manualHeight !== null
            ? { minHeight, height: manualHeight, maxHeight: 'none' }
            : { minHeight, maxHeight: AUTO_MAX_PX };

    return (
        <div
            className={cn('space-y-1.5', className)}
            data-testid={testId}
            data-mode={isClient ? mode : undefined}
        >
            <div
                className={cn(
                    'flex flex-wrap items-center gap-2',
                    hideLabel ? 'justify-end' : 'justify-between',
                )}
            >
                <label
                    id={labelId}
                    htmlFor={mode === 'markdown' ? id : undefined}
                    onClick={focusEditor}
                    className={cn(
                        'text-sm font-medium text-text dark:text-text-dark',
                        hideLabel && 'sr-only',
                    )}
                >
                    {label}
                    {required ? (
                        <span aria-hidden="true" className="ml-0.5 text-danger">
                            *
                        </span>
                    ) : null}
                </label>
                <div
                    role="radiogroup"
                    aria-label={t('modeLabel', { field: label })}
                    className="inline-flex rounded-md border border-border/60 dark:border-border-dark/60 p-0.5"
                >
                    {MODES.map((m) => (
                        <button
                            key={m}
                            ref={(element) => {
                                modeRefs.current[m] = element;
                            }}
                            type="button"
                            role="radio"
                            aria-checked={mode === m}
                            tabIndex={mode === m ? 0 : -1}
                            onClick={() => selectMode(m, false)}
                            onKeyDown={onModeKeyDown}
                            data-testid={testId ? `${testId}-mode-${m}` : undefined}
                            className={cn(
                                'inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] transition-colors',
                                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40',
                                mode === m
                                    ? 'bg-surface-secondary dark:bg-surface-secondary-dark font-medium text-text dark:text-text-dark'
                                    : 'text-text-secondary dark:text-text-secondary-dark hover:text-text dark:hover:text-text-dark',
                            )}
                        >
                            {m === 'rich' ? (
                                <Type className="size-3" aria-hidden="true" />
                            ) : (
                                <Code2 className="size-3" aria-hidden="true" />
                            )}
                            {m === 'rich' ? t('modeRich') : t('modeMarkdown')}
                        </button>
                    ))}
                </div>
            </div>

            <div
                className={cn(
                    'overflow-hidden rounded-lg border bg-white dark:bg-card-primary-dark transition-colors',
                    'focus-within:ring-2 focus-within:ring-primary/30',
                    disabled && 'opacity-60',
                    invalid
                        ? 'border-danger/50 focus-within:border-danger'
                        : 'border-border dark:border-border-dark focus-within:border-primary',
                )}
            >
                {!isClient ? (
                    <div style={{ minHeight }} aria-hidden="true" />
                ) : mode === 'rich' ? (
                    <Suspense
                        fallback={
                            <div
                                style={{ minHeight }}
                                className="px-3 py-2 text-xs text-text-muted dark:text-text-muted-dark"
                            >
                                {t('loading')}
                            </div>
                        }
                    >
                        <RichMarkdownEditor
                            id={id}
                            labelledBy={labelId}
                            describedBy={describedBy}
                            value={value}
                            onChange={onChange}
                            onUnavailable={onUnavailable}
                            variant={variant}
                            placeholder={placeholder}
                            disabled={disabled}
                            required={required}
                            autoFocus={autoFocus}
                            invalid={invalid}
                            onBlur={onBlur}
                            testId={testId}
                            boxRef={setScrollElement}
                            boxStyle={boxStyle}
                        />
                    </Suspense>
                ) : (
                    <textarea
                        ref={setScrollElement}
                        id={id}
                        value={value}
                        onChange={(event) => onChange(event.target.value)}
                        onBlur={onBlur}
                        placeholder={placeholder}
                        required={required}
                        disabled={disabled}
                        autoFocus={autoFocus}
                        spellCheck
                        aria-invalid={invalid ? true : undefined}
                        aria-describedby={describedBy}
                        data-testid={testId ? `${testId}-textarea` : undefined}
                        style={{
                            minHeight,
                            maxHeight: manualHeight !== null ? 'none' : AUTO_MAX_PX,
                        }}
                        className={cn(
                            'block w-full resize-none border-0 bg-transparent px-3 py-2',
                            'font-mono text-xs leading-relaxed text-text dark:text-text-dark',
                            'placeholder:text-text-muted dark:placeholder:text-text-muted-dark',
                            'focus:outline-none disabled:cursor-not-allowed',
                        )}
                    />
                )}
                <div
                    role="separator"
                    aria-orientation="horizontal"
                    aria-controls={id}
                    aria-label={t('resizeLabel', { field: label })}
                    aria-valuemin={minHeight}
                    aria-valuemax={Math.max(size.max, size.height)}
                    aria-valuenow={size.height}
                    tabIndex={0}
                    title={t('resizeHint')}
                    onPointerDown={onHandlePointerDown}
                    onPointerMove={onHandlePointerMove}
                    onPointerUp={onHandlePointerUp}
                    onPointerCancel={onHandlePointerUp}
                    onKeyDown={onHandleKeyDown}
                    onDoubleClick={() => setManualHeight(null)}
                    data-testid={testId ? `${testId}-resize` : undefined}
                    className={cn(
                        'flex h-3 cursor-ns-resize touch-none select-none items-center justify-center',
                        'border-t border-border/40 dark:border-border-dark/40',
                        'text-text-muted hover:bg-surface-secondary dark:text-text-muted-dark dark:hover:bg-surface-secondary-dark',
                        'focus-visible:outline-none focus-visible:bg-surface-secondary dark:focus-visible:bg-surface-secondary-dark',
                    )}
                >
                    <GripHorizontal className="size-3" aria-hidden="true" />
                </div>
            </div>

            {unavailable && mode === 'markdown' ? (
                <p
                    id={noteId}
                    role="status"
                    data-testid={testId ? `${testId}-rich-unavailable` : undefined}
                    className="text-[11px] text-text-secondary dark:text-text-secondary-dark"
                >
                    {unavailable === 'complex' ? t('richUnavailableComplex') : t('richUnavailable')}
                </p>
            ) : null}

            <div className="flex items-start justify-between gap-3 text-[11px] text-text-muted dark:text-text-muted-dark">
                <span id={hintId}>
                    {hint ??
                        (variant === 'inline'
                            ? t('hintInline')
                            : mode === 'rich'
                              ? t('hintRich')
                              : t('hint'))}
                </span>
                {typeof maxLength === 'number' ? (
                    <span
                        id={counterId}
                        data-testid={testId ? `${testId}-counter` : undefined}
                        className={cn(
                            'shrink-0 tabular-nums',
                            overLimit && 'text-danger font-medium',
                        )}
                    >
                        {t('counter', { count: length, max: maxLength })}
                    </span>
                ) : null}
            </div>
            {message ? (
                <p
                    id={errorId}
                    role="alert"
                    data-testid={testId ? `${testId}-error` : undefined}
                    className="text-xs text-danger"
                >
                    {message}
                </p>
            ) : null}
            {name ? <input type="hidden" name={name} value={value} /> : null}
        </div>
    );
}
