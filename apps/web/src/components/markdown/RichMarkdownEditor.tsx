'use client';

import {
    useEffect,
    useMemo,
    useRef,
    useState,
    type CSSProperties,
    type KeyboardEvent,
    type ReactNode,
    type Ref,
} from 'react';
import { useTranslations } from 'next-intl';
import { EditorContent, useEditor, useEditorState, type Editor } from '@tiptap/react';
import {
    Bold,
    Code,
    Heading2,
    Italic,
    Link2,
    List,
    ListOrdered,
    SquareCode,
    Strikethrough,
    TextQuote,
} from 'lucide-react';
import { cn } from '@/lib/utils/cn';
import { useLatestRef } from '@/lib/hooks/use-latest-ref';
import type { MarkdownFieldVariant } from '@/lib/markdown/markdown-equivalence';
import { loadRichContent, readEditorMarkdown, richMarkdownExtensions } from './rich-markdown';
import { MARKDOWN_BLOCK_CLASS } from './markdown-prose';

export interface RichMarkdownEditorProps {
    /** id of the editable element; `labelledBy` names it, the toolbar controls it. */
    id: string;
    labelledBy: string;
    describedBy?: string;
    value: string;
    onChange: (value: string) => void;
    /** The value cannot be edited here without changing what it renders as; the field shows Markdown instead. */
    onUnavailable: (reason: 'complex' | 'unsupported') => void;
    variant: MarkdownFieldVariant;
    placeholder?: string;
    disabled?: boolean;
    /** Announced on the editable element (a contenteditable has no native `required`). */
    required?: boolean;
    autoFocus?: boolean;
    invalid?: boolean;
    onBlur?: () => void;
    testId?: string;
    /** The scroll box the field sizes and resizes. */
    boxRef: Ref<HTMLDivElement>;
    boxStyle: CSSProperties;
    boxClassName?: string;
}

type ToolbarAction =
    | 'bold'
    | 'italic'
    | 'strike'
    | 'code'
    | 'heading'
    | 'bulletList'
    | 'orderedList'
    | 'blockquote'
    | 'codeBlock'
    | 'link';

const INLINE_ACTIONS: readonly ToolbarAction[] = ['bold', 'italic', 'strike', 'code', 'link'];
const DOCUMENT_ACTIONS: readonly ToolbarAction[] = [
    'bold',
    'italic',
    'strike',
    'code',
    'heading',
    'bulletList',
    'orderedList',
    'blockquote',
    'codeBlock',
    'link',
];

const ICONS: Record<ToolbarAction, ReactNode> = {
    bold: <Bold className="size-3.5" aria-hidden="true" />,
    italic: <Italic className="size-3.5" aria-hidden="true" />,
    strike: <Strikethrough className="size-3.5" aria-hidden="true" />,
    code: <Code className="size-3.5" aria-hidden="true" />,
    heading: <Heading2 className="size-3.5" aria-hidden="true" />,
    bulletList: <List className="size-3.5" aria-hidden="true" />,
    orderedList: <ListOrdered className="size-3.5" aria-hidden="true" />,
    blockquote: <TextQuote className="size-3.5" aria-hidden="true" />,
    codeBlock: <SquareCode className="size-3.5" aria-hidden="true" />,
    link: <Link2 className="size-3.5" aria-hidden="true" />,
};

/** http(s), mailto, an in-page anchor or a same-origin path — what the page's renderer links. */
const SAFE_HREF = /^(https?:\/\/|mailto:|#|\/(?!\/))/i;

function isActive(editor: Editor, action: ToolbarAction): boolean {
    if (action === 'heading') return editor.isActive('heading');
    return editor.isActive(action);
}

function run(editor: Editor, action: ToolbarAction, promptForLink: () => string | null) {
    const chain = editor.chain().focus();
    switch (action) {
        case 'bold':
            chain.toggleBold().run();
            return;
        case 'italic':
            chain.toggleItalic().run();
            return;
        case 'strike':
            chain.toggleStrike().run();
            return;
        case 'code':
            chain.toggleCode().run();
            return;
        case 'heading':
            chain.toggleHeading({ level: 2 }).run();
            return;
        case 'bulletList':
            chain.toggleBulletList().run();
            return;
        case 'orderedList':
            chain.toggleOrderedList().run();
            return;
        case 'blockquote':
            chain.toggleBlockquote().run();
            return;
        case 'codeBlock':
            chain.toggleCodeBlock().run();
            return;
        case 'link': {
            if (editor.isActive('link')) {
                chain.extendMarkRange('link').unsetLink().run();
                return;
            }
            const href = promptForLink()?.trim();
            if (!href || !SAFE_HREF.test(href)) return;
            if (editor.state.selection.empty) {
                chain
                    .insertContent({
                        type: 'text',
                        text: href,
                        marks: [{ type: 'link', attrs: { href } }],
                    })
                    .run();
            } else {
                chain.extendMarkRange('link').setLink({ href }).run();
            }
        }
    }
}

/**
 * The rich (WYSIWYG) half of `MarkdownField`: Tiptap with the Knowledge Base
 * editor's Markdown bridge (see `rich-markdown.ts`). Loaded on demand by the
 * field, so pages pay for Tiptap only when a rich editor is shown.
 *
 * The value is Markdown in and Markdown out. Loading a value is not an edit:
 * nothing is written back until the user changes something, so a field
 * opened and left alone keeps its exact text. A value whose Markdown this
 * editor cannot keep (a table, an image, raw HTML…) is never loaded here: it
 * reports `onUnavailable` and the field shows the Markdown source instead.
 */
export function RichMarkdownEditor({
    id,
    labelledBy,
    describedBy,
    value,
    onChange,
    onUnavailable,
    variant,
    placeholder,
    disabled = false,
    required = false,
    autoFocus = false,
    invalid = false,
    onBlur,
    testId,
    boxRef,
    boxStyle,
    boxClassName,
}: RichMarkdownEditorProps) {
    const t = useTranslations('common.markdown');
    // Decided once, for the value the editor opens with; later outside
    // changes are checked again where they are taken in (below).
    const [initial] = useState(() => loadRichContent(value, variant));
    const onChangeRef = useLatestRef(onChange);
    const onBlurRef = useLatestRef(onBlur);
    const onUnavailableRef = useLatestRef(onUnavailable);
    // The value this editor last wrote (or opened with): a `value` prop equal
    // to it is our own echo; anything else is a change made outside the editor.
    const lastValueRef = useRef(value);

    const extensions = useMemo(
        () => richMarkdownExtensions({ variant, placeholder }),
        [variant, placeholder],
    );
    const editor = useEditor({
        immediatelyRender: false,
        editable: !disabled,
        extensions,
        content: initial.ok ? initial.doc : '',
        autofocus: autoFocus ? 'end' : false,
        // Re-applied by useEditor whenever they change, so the ARIA wiring
        // follows the field's props.
        editorProps: {
            attributes: {
                id,
                role: 'textbox',
                // `inline` is one line, a textbox's default.
                ...(variant === 'inline' ? {} : { 'aria-multiline': 'true' }),
                'aria-labelledby': labelledBy,
                ...(describedBy ? { 'aria-describedby': describedBy } : {}),
                ...(required ? { 'aria-required': 'true' } : {}),
                ...(invalid ? { 'aria-invalid': 'true' } : {}),
                ...(disabled ? { 'aria-disabled': 'true' } : {}),
                ...(testId ? { 'data-testid': `${testId}-editor` } : {}),
                class: cn(
                    // The detail pages' typography (headings shown two levels
                    // down, as they render there: `#` reads like an h3).
                    MARKDOWN_BLOCK_CLASS,
                    'prose-sm text-sm',
                    'prose-h1:text-[1.2857em] prose-h2:text-[1em] prose-h3:text-[1em] prose-h4:text-[1em]',
                    'flex-1 px-3 py-2 focus:outline-none',
                ),
            },
        },
        onUpdate: ({ editor: current }) => {
            const next = readEditorMarkdown(current, variant);
            lastValueRef.current = next;
            onChangeRef.current(next);
        },
        onBlur: () => onBlurRef.current?.(),
    });

    useEffect(() => {
        if (!initial.ok) onUnavailableRef.current(initial.reason);
    }, [initial, onUnavailableRef]);

    useEffect(() => {
        editor?.setEditable(!disabled, false);
    }, [editor, disabled]);

    // A value changed outside the editor (a form reset, a dialog reopened on
    // the record): take it in without writing it back, if it can be kept.
    useEffect(() => {
        if (!editor || value === lastValueRef.current) return;
        lastValueRef.current = value;
        const next = loadRichContent(value, variant);
        if (!next.ok) {
            onUnavailableRef.current(next.reason);
            return;
        }
        const doc = editor.schema.nodeFromJSON(next.doc);
        const tr = editor.state.tr
            .replaceWith(0, editor.state.doc.content.size, doc.content)
            .setMeta('addToHistory', false)
            .setMeta('preventUpdate', true);
        editor.view.dispatch(tr);
    }, [editor, value, variant, onUnavailableRef]);

    const actions = variant === 'document' ? DOCUMENT_ACTIONS : INLINE_ACTIONS;
    const active = useEditorState({
        editor,
        selector: ({ editor: current }) =>
            current ? actions.map((action) => isActive(current, action)) : actions.map(() => false),
    });

    const [focusIndex, setFocusIndex] = useState(0);
    const buttonRefs = useRef<(HTMLButtonElement | null)[]>([]);
    const onToolbarKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        let next: number | null = null;
        if (event.key === 'ArrowRight') next = (focusIndex + 1) % actions.length;
        else if (event.key === 'ArrowLeft')
            next = (focusIndex - 1 + actions.length) % actions.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = actions.length - 1;
        if (next === null) return;
        event.preventDefault();
        setFocusIndex(next);
        buttonRefs.current[next]?.focus();
    };

    if (!initial.ok) return null;

    return (
        <>
            <div
                role="toolbar"
                aria-label={t('toolbarLabel')}
                aria-controls={id}
                onKeyDown={onToolbarKeyDown}
                data-testid={testId ? `${testId}-toolbar` : undefined}
                className="flex flex-wrap items-center gap-0.5 border-b border-border/60 dark:border-border-dark/60 px-1.5 py-1"
            >
                {actions.map((action, index) => (
                    <button
                        key={action}
                        ref={(element) => {
                            buttonRefs.current[index] = element;
                        }}
                        type="button"
                        tabIndex={index === focusIndex ? 0 : -1}
                        aria-pressed={active?.[index] ?? false}
                        aria-label={t(`toolbar.${action}`)}
                        title={t(`toolbar.${action}`)}
                        disabled={disabled || !editor}
                        // Keep the editor's selection: the button acts on it.
                        onMouseDown={(event) => event.preventDefault()}
                        onFocus={() => setFocusIndex(index)}
                        onClick={() => {
                            if (editor) run(editor, action, () => window.prompt(t('linkPrompt')));
                        }}
                        data-testid={testId ? `${testId}-toolbar-${action}` : undefined}
                        className={cn(
                            'inline-flex size-7 items-center justify-center rounded-md transition-colors',
                            'text-text-secondary dark:text-text-secondary-dark',
                            'hover:bg-surface-secondary hover:text-text dark:hover:bg-surface-secondary-dark dark:hover:text-text-dark',
                            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40',
                            'disabled:opacity-50 disabled:cursor-not-allowed',
                            active?.[index] &&
                                'bg-surface-secondary text-text dark:bg-surface-secondary-dark dark:text-text-dark',
                        )}
                    >
                        {ICONS[action]}
                    </button>
                ))}
            </div>
            <div
                ref={boxRef}
                style={boxStyle}
                // A click on the empty part of the box lands in the editor.
                onMouseDown={(event) => {
                    if (event.target === event.currentTarget && editor) {
                        event.preventDefault();
                        editor.commands.focus('end');
                    }
                }}
                className={cn('ew-markdown-field-rich flex flex-col overflow-y-auto', boxClassName)}
            >
                {editor ? (
                    <EditorContent editor={editor} className="flex flex-1 flex-col" />
                ) : (
                    <div className="flex-1" aria-hidden="true" />
                )}
            </div>
        </>
    );
}

export default RichMarkdownEditor;
