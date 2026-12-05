import {
    Editor,
    Extension,
    Node,
    generateJSON,
    type AnyExtension,
    type JSONContent,
} from '@tiptap/react';
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import type { MarkType, Node as ProseMirrorNode, Schema } from '@tiptap/pm/model';
import StarterKit from '@tiptap/starter-kit';
import Link from '@tiptap/extension-link';
import Placeholder from '@tiptap/extension-placeholder';
import { Markdown } from 'tiptap-markdown';
import {
    canonicalMarkdown,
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
 * Three variants:
 *  - `document`: a record's Markdown description. Single newlines are soft
 *    breaks (`breaks: false`), as on the detail pages, which render without
 *    `remark-breaks`; pasted Markdown is formatted.
 *  - `lines`: one item per line (a Goal's Definition-of-Done criteria, split
 *    by `parseDodLines`). Each line is one paragraph of INLINE Markdown, as the
 *    Goal page renders a criterion: Enter starts the next criterion, and no
 *    block (list, heading, quote, code block) can be made.
 *  - `inline`: one paragraph (a Work's description, which the API keeps on one
 *    line: `sanitizeDescription` removes newlines). Inline formatting only;
 *    Enter adds nothing and a pasted text joins onto the line.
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

/** The marks Markdown writes as `*` / `~` delimiter runs. */
const DELIMITER_MARKS = ['bold', 'italic', 'strike'];
/** How many characters a broken emphasis run is trimmed by, at most, before it is removed. */
const MAX_EMPHASIS_TRIM = 4;

interface EmphasisRun {
    from: number;
    to: number;
    type: MarkType;
}

/** The words a Markdown text shows (text, code, link text), whitespace runs as one space. */
function renderedWords(markdown: string): string {
    const walk = (node: { type: string; value?: unknown; children?: unknown[] }): string =>
        node.type === 'text' || node.type === 'inlineCode'
            ? String(node.value ?? '')
            : (node.children ?? []).map((child) => walk(child as { type: string })).join('');
    return walk(canonicalMarkdown(markdown)).replace(/\s+/g, ' ').trim();
}

/**
 * Emphasis Markdown cannot write as the editor shows it.
 *
 * Markdown only opens `**` / `*` / `~~` where the run can open and closes it
 * where it can close (CommonMark "flanking"): `celebrate**.**` is literal
 * text, not a bold period. `tiptap-markdown` tries to move such delimiters
 * inward, but it drops ONE of the two when nothing is left inside (bolding the
 * final "." of a sentence saved `celebrate.**`), and skips the move entirely
 * for a mark at the very start of the text (`**Ship it. Then (**maybe)`).
 *
 * So every paragraph a change touches, if it has emphasis, is written out and
 * read back with the page's own parser; when its words come back different (a
 * stray `*` is now text), the emphasis is trimmed at its ends by the fewest
 * characters that make it writable, or removed when nothing short does. The
 * change lands in the document itself, in the same undo step as the edit, so
 * the editor shows exactly what will be saved.
 */
function representableEmphasis(serialize: (doc: ProseMirrorNode) => string): Plugin {
    // Paragraphs already known to write out right (nodes are immutable, so an
    // untouched paragraph is the same object in the next state).
    const fine = new WeakSet<ProseMirrorNode>();

    const writesItsText = (block: ProseMirrorNode): boolean => {
        const { schema } = block.type;
        const paragraph = schema.nodes.paragraph.create(null, block.content);
        const markdown = serialize(schema.topNodeType.create(null, paragraph));
        return renderedWords(markdown) === block.textContent.replace(/\s+/g, ' ').trim();
    };

    const runsIn = (block: ProseMirrorNode, start: number, schema: Schema): EmphasisRun[] => {
        const runs: EmphasisRun[] = [];
        for (const name of DELIMITER_MARKS) {
            const type = schema.marks[name];
            if (!type) continue;
            block.forEach((child, offset) => {
                if (!child.isText || !type.isInSet(child.marks)) return;
                const from = start + offset;
                const last = runs[runs.length - 1];
                if (last && last.type === type && last.to === from) last.to = from + child.nodeSize;
                else runs.push({ from, to: from + child.nodeSize, type });
            });
        }
        return runs;
    };

    /** The run's mark, kept on `[from + head, to - tail)` only. */
    const trim = (tr: Transaction, run: EmphasisRun, head: number, tail: number) => {
        if (head > 0) tr.removeMark(run.from, run.from + head, run.type);
        if (tail > 0) tr.removeMark(run.to - tail, run.to, run.type);
        return tr;
    };

    return new Plugin({
        key: new PluginKey('markdownFieldRepresentableEmphasis'),
        appendTransaction: (transactions, _oldState, state) => {
            if (!transactions.some((tr) => tr.docChanged)) return null;
            const fix = state.tr;
            state.doc.descendants((block, pos) => {
                if (!block.isTextblock) return true;
                if (fine.has(block)) return false;
                const runs = runsIn(block, pos + 1, state.schema);
                if (runs.length === 0 || writesItsText(block)) {
                    fine.add(block);
                    return false;
                }
                const passes = (trial: Transaction) =>
                    writesItsText(trial.doc.nodeAt(pos) as ProseMirrorNode);
                // The smallest trim of one run that keeps some of it…
                for (let cut = 1; cut <= MAX_EMPHASIS_TRIM; cut += 1) {
                    for (const run of runs) {
                        if (cut >= run.to - run.from) continue;
                        for (let head = 0; head <= cut; head += 1) {
                            if (passes(trim(state.tr, run, head, cut - head))) {
                                trim(fix, run, head, cut - head);
                                return false;
                            }
                        }
                    }
                }
                // …else one run removed, else all of the paragraph's emphasis.
                for (const run of runs) {
                    if (passes(state.tr.removeMark(run.from, run.to, run.type))) {
                        fix.removeMark(run.from, run.to, run.type);
                        return false;
                    }
                }
                const bare = state.tr;
                for (const run of runs) bare.removeMark(run.from, run.to, run.type);
                if (passes(bare)) {
                    for (const run of runs) fix.removeMark(run.from, run.to, run.type);
                }
                return false;
            });
            // Part of the user's own step: one undo takes both back.
            return fix.docChanged ? fix : null;
        },
    });
}

const RepresentableEmphasis = Extension.create({
    name: 'markdownFieldRepresentableEmphasis',
    addProseMirrorPlugins() {
        const editor = this.editor;
        // `tiptap-markdown` sets its serializer on the editor's storage when the
        // editor is created; read it when the plugin runs.
        const serialize = (doc: ProseMirrorNode): string => {
            const storage = editor.storage as unknown as Record<
                string,
                { serializer?: { serialize(node: ProseMirrorNode): string } } | undefined
            >;
            return storage.markdown?.serializer?.serialize(doc) ?? '';
        };
        return [representableEmphasis(serialize)];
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
        StarterKit.configure({
            link: false,
            underline: false,
            trailingNode: false,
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
    if (variant === 'inline') return joinLines(markdown);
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
