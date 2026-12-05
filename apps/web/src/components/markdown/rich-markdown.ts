import { Editor, generateJSON, type AnyExtension, type JSONContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Link from '@tiptap/extension-link';
import Placeholder from '@tiptap/extension-placeholder';
import { Markdown } from 'tiptap-markdown';
import {
    isParseableMarkdown,
    markdownLines,
    rendersTheSame,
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
 * Two variants:
 *  - `document`: a record's Markdown description. Single newlines are soft
 *    breaks (`breaks: false`), as on the detail pages, which render without
 *    `remark-breaks`; pasted Markdown is formatted.
 *  - `lines`: one item per line (a Goal's Definition-of-Done criteria, split
 *    by `parseDodLines`). Each line is one paragraph of INLINE Markdown, as the
 *    Goal page renders a criterion: Enter starts the next criterion, and no
 *    block (list, heading, quote, code block) can be made.
 */

export interface RichMarkdownOptions {
    variant: MarkdownFieldVariant;
    placeholder?: string;
}

export function richMarkdownExtensions({
    variant,
    placeholder,
}: RichMarkdownOptions): AnyExtension[] {
    const lines = variant === 'lines';
    return [
        StarterKit.configure({
            link: false,
            underline: false,
            trailingNode: false,
            ...(lines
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
        Link.configure({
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
            transformPastedText: !lines,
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
    const html = markdownLines(value)
        .map((line) => `<p>${md ? md.renderInline(line) : escapeHtml(line)}</p>`)
        .join('');
    return generateJSON(html || '<p></p>', editor.extensionManager.extensions);
}

/** The value for the editor's current content (see {@link editorContentFor}). */
export function readEditorMarkdown(editor: Editor, variant: MarkdownFieldVariant): string {
    const markdown = markdownStorage(editor).getMarkdown?.() ?? '';
    if (variant === 'document') return markdown;
    // Paragraphs come out separated by a blank line; a criterion is one line.
    return markdownLines(markdown).map(unescapeLineStart).join('\n');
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
    | { ok: true; doc: JSONContent }
    | { ok: false; reason: 'complex' | 'unsupported' };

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
