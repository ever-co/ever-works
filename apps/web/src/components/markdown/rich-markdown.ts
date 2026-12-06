import {
    Editor,
    Extension,
    Node,
    generateJSON,
    type AnyExtension,
    type JSONContent,
} from '@tiptap/react';
import type { Mark } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import StarterKit from '@tiptap/starter-kit';
import Link from '@tiptap/extension-link';
import Placeholder from '@tiptap/extension-placeholder';
import { Markdown } from 'tiptap-markdown';
import { markdownTableExtensions } from './markdown-table';
import { MarkdownText } from './markdown-text';
import { RepresentableEmphasis } from './representable-emphasis';
import { SoftBreak, SoftBreakText } from './soft-break';
import {
    isParseableMarkdown,
    markdownLines,
    rendersTheSame,
    restoreAngleBrackets,
    type MarkdownFieldVariant,
} from '@/lib/markdown/markdown-equivalence';

/**
 * The rich (WYSIWYG) side of `MarkdownField`: the Tiptap extension set, how a
 * Markdown value goes into the editor and comes back out, and the round-trip
 * guard. Kept apart from the React component so unit specs can drive a real,
 * headless editor, and so the Tiptap bundle loads only with the rich editor.
 *
 * Same editor and Markdown bridge as the Knowledge Base workbench
 * (`kb/workbench/TiptapEditor`): Tiptap 3 + `tiptap-markdown`, StarterKit
 * without the extensions Markdown cannot write (underline) or that would
 * change a document nobody edited (trailing node).
 *
 * Three variants:
 *  - `document`: a record's Markdown description. Single newlines are soft
 *    breaks (`breaks: false`), as on the detail pages, which render without
 *    `remark-breaks`; a soft break is kept as typed (`SoftBreak`, written back
 *    as `\n`, with the line it begins escaped where it would start a block:
 *    `SoftBreakText`); pasted Markdown is formatted. A GFM table is a table
 *    (`markdown-table.ts`).
 *  - `lines`: one item per line (a Goal's Definition-of-Done criteria, split
 *    by `parseDodLines`). Each line is one paragraph of INLINE Markdown, as the
 *    Goal page renders a criterion: Enter starts the next criterion, and no
 *    block (list, heading, quote, code block) can be made.
 *  - `inline`: one paragraph (a Work's description, which the API keeps on one
 *    line: `sanitizeDescription` removes newlines). Inline formatting only;
 *    Enter adds nothing and a pasted text joins onto the line.
 *
 * In every variant a text's `&`, `<` and `>` are written as typed, escaped
 * only where Markdown would read them as something else (`markdown-text.ts`),
 * and a link is always written `[text](address)` ({@link MarkdownLink}).
 */

/** A document of exactly one paragraph (the `inline` variant). */
const SingleParagraphDocument = Node.create({
    name: 'doc',
    topNode: true,
    content: 'paragraph',
});

/** `inline`: Enter and a pasted line break never start a second paragraph. */
const SingleLine = Extension.create({
    name: 'markdownFieldSingleLine',
    addKeyboardShortcuts() {
        return { Enter: () => true, 'Shift-Enter': () => true, 'Mod-Enter': () => true };
    },
    addProseMirrorPlugins() {
        return [
            new Plugin({
                key: new PluginKey('markdownFieldSingleLine'),
                props: {
                    // A pasted text joins onto the line as plain text.
                    handlePaste: (view, event) => {
                        const text = event.clipboardData?.getData('text/plain');
                        if (!text) return false;
                        view.dispatch(view.state.tr.insertText(joinLines(text)).scrollIntoView());
                        return true;
                    },
                },
            }),
        ];
    },
});

/** Every run of whitespace with a line break in it becomes one space. */
function joinLines(text: string): string {
    return text.replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

/**
 * The link mark, always written `[text](address)`. `tiptap-markdown` (through
 * prosemirror-markdown) writes a link whose text is its address as an
 * `<address>` autolink, but that text still goes through the text escapes,
 * which an autolink does not read (`<https://x.com/~team>` came back as
 * `<https://x.com/\~team>`, a link to another address); and the directory
 * site compiles an item body as MDX, which has no autolinks. The address is
 * escaped as prosemirror-markdown escapes it.
 */
const MarkdownLink = Link.extend({
    addStorage() {
        return {
            ...this.parent?.(),
            markdown: {
                serialize: {
                    open: '[',
                    close(_state: unknown, mark: Mark) {
                        const { href, title } = mark.attrs as {
                            href: string;
                            title?: string | null;
                        };
                        const escapedTitle = title ? ` "${title.replace(/"/g, '\\"')}"` : '';
                        return `](${href.replace(/[()"]/g, '\\$&')}${escapedTitle})`;
                    },
                    mixable: true,
                },
            },
        };
    },
});

export interface RichMarkdownOptions {
    variant: MarkdownFieldVariant;
    placeholder?: string;
}

export function richMarkdownExtensions({
    variant,
    placeholder,
}: RichMarkdownOptions): AnyExtension[] {
    const inlineOnly = variant !== 'document';
    return [
        ...(variant === 'inline' ? [SingleParagraphDocument, SingleLine] : []),
        RepresentableEmphasis,
        // The text node (`markdown-text.ts`); in `document`, with the soft
        // break, the one that also escapes a line a soft break begins.
        ...(variant === 'document' ? [SoftBreak, SoftBreakText] : [MarkdownText]),
        ...(variant === 'document' ? markdownTableExtensions : []),
        StarterKit.configure({
            link: false,
            underline: false,
            trailingNode: false,
            text: false,
            ...(variant === 'inline' ? { document: false } : {}),
            ...(inlineOnly
                ? {
                      blockquote: false,
                      bulletList: false,
                      codeBlock: false,
                      hardBreak: false,
                      heading: false,
                      horizontalRule: false,
                      listItem: false,
                      listKeymap: false,
                      orderedList: false,
                  }
                : {}),
        }),
        MarkdownLink.configure({
            openOnClick: false,
            HTMLAttributes: { rel: 'noopener noreferrer nofollow', target: null },
        }),
        Placeholder.configure({ placeholder: placeholder ?? '' }),
        Markdown.configure({
            html: false,
            breaks: false,
            tightLists: true,
            linkify: false,
            // A pasted Markdown text is formatted; in a `lines` field the
            // browser's plain-text paste already makes one paragraph per line.
            transformPastedText: !inlineOnly,
            transformCopiedText: false,
        }),
    ];
}

interface MarkdownStorage {
    getMarkdown?: () => string;
    parser?: { md?: { renderInline(text: string): string } };
}

function markdownStorage(editor: Editor): MarkdownStorage {
    const storage = editor.storage as unknown as Record<string, MarkdownStorage | undefined>;
    return storage.markdown ?? {};
}

function escapeHtml(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * The editor content for a value. A `document` value is Markdown, which
 * `tiptap-markdown` parses itself; a `lines` value becomes one paragraph per
 * criterion, each read as inline Markdown only (so `1. Ship it` stays text,
 * as on the Goal page).
 */
export function editorContentFor(
    editor: Editor,
    value: string,
    variant: MarkdownFieldVariant,
): string | JSONContent {
    if (variant === 'document') return value;
    const md = markdownStorage(editor).parser?.md;
    const inline = (text: string) => (md ? md.renderInline(text) : escapeHtml(text));
    if (variant === 'inline') {
        return generateJSON(
            `<p>${inline(joinLines(value))}</p>`,
            editor.extensionManager.extensions,
        );
    }
    const html = markdownLines(value)
        .map((line) => `<p>${inline(line)}</p>`)
        .join('');
    return generateJSON(html || '<p></p>', editor.extensionManager.extensions);
}

/** The value for the editor's current content (see {@link editorContentFor}). */
export function readEditorMarkdown(editor: Editor, variant: MarkdownFieldVariant): string {
    const markdown = markdownStorage(editor).getMarkdown?.() ?? '';
    if (variant === 'document') return markdown;
    // One line, as the API keeps it. The page renders it as block Markdown, so
    // a leading `\#` or `1\.` keeps its escape here.
    if (variant === 'inline') return restoreAngleBrackets(joinLines(markdown), 'inline');
    // Paragraphs come out separated by a blank line; a criterion is one line.
    return restoreAngleBrackets(markdownLines(markdown).map(unescapeLineStart).join('\n'), 'lines');
}

/**
 * The serializer escapes what would START a block at the beginning of a line
 * (`1\. `, `\- `, `\+ `, `\# `, `\>`). A criterion is read as inline Markdown
 * only, where none of those starts a block, so the escape is noise in the
 * stored text (and in what agents read). `\*` stays: `*` is emphasis inline too.
 */
export function unescapeLineStart(line: string): string {
    return line
        .replace(/^\\([-+>])/, '$1')
        .replace(/^\\(#{1,6})(?=\s|$)/, '$1')
        .replace(/^(\d+)\\\./, '$1.');
}

export type RichContent =
    { ok: true; doc: JSONContent } | { ok: false; reason: 'complex' | 'unsupported' };

/**
 * The rich editor's document for a value, or why the value cannot be edited
 * there without changing what the page shows. Parses the value into a
 * headless editor of the same extension set, writes it back, and compares
 * what both texts render (`rendersTheSame`). The document is handed to the
 * visible editor as its initial content, so loading a value is never an
 * undo step and never an edit.
 */
export function loadRichContent(value: string, variant: MarkdownFieldVariant): RichContent {
    if (!isParseableMarkdown(value, variant)) return { ok: false, reason: 'complex' };
    const editor = new Editor({ extensions: richMarkdownExtensions({ variant }), content: '' });
    try {
        editor.commands.setContent(editorContentFor(editor, value, variant), { emitUpdate: false });
        if (
            value.trim().length > 0 &&
            !rendersTheSame(value, readEditorMarkdown(editor, variant), variant)
        ) {
            return { ok: false, reason: 'unsupported' };
        }
        return { ok: true, doc: editor.getJSON() };
    } catch {
        return { ok: false, reason: 'unsupported' };
    } finally {
        editor.destroy();
    }
}
