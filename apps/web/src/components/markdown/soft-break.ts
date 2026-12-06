import { Node } from '@tiptap/react';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state';
import { isHistoryTransaction } from '@tiptap/pm/history';
// The node's name: `RepresentableEmphasis` counts a soft break as part of an emphasis run.
import { SOFT_BREAK_NODE } from './representable-emphasis';
import { escapeMarkdownText, textPosition } from './markdown-text';

/**
 * What the Markdown writers here use of `tiptap-markdown`'s serializer state
 * (prosemirror-markdown's `MarkdownSerializerState`).
 */
interface MarkdownSerializerState {
    out: string;
    /** Set while a table's cells are written (`markdown-table.ts`). */
    inTable?: boolean;
    write(content?: string): void;
    text(text: string, escape?: boolean): void;
    esc(text: string, startOfLine?: boolean): string;
}

/**
 * The Markdown for a soft break at `index` of `parent`. Where the break is
 * not between two pieces of one line, writing `\n` would change the text:
 *  - at either edge of its block (left there by an edit): nothing, as the
 *    page shows nothing there (a `\n` would add a blank line or a stray
 *    newline at the end of the value);
 *  - right after a hard break, which already ends the line: nothing (a `\n`
 *    would end the paragraph and leave the hard break's `\` as text);
 *  - in a heading, which is one line: a space, which is how the page shows a
 *    soft break (a `\n` would move the rest of the heading into a paragraph).
 */
export function softBreakMarkdown(parent: ProseMirrorNode, index: number): string {
    if (index === 0 || index === parent.childCount - 1) return '';
    if (parent.child(index - 1).type.name === 'hardBreak') return '';
    return parent.type.name === 'heading' ? ' ' : '\n';
}

/**
 * How `esc(text, true)`, written for the first line of a block, is adjusted
 * for a line that continues a paragraph, in order, on the text `esc` escaped.
 */
const CONTINUATION_LINE_STARTS: ReadonlyArray<readonly [RegExp, string]> = [
    // Not a block start there, so written as it was (an untouched line stays
    // byte for byte): a `-` before anything but a space or a run of dashes,
    // pipes and colons (an underline, a thematic break, a table's delimiter
    // row), as in `-5 degrees`; and an ordered item not numbered 1 (only a
    // `1.` item can interrupt a paragraph: `2. two` stays text).
    [/^\\-(?!\s|[\s|:-]*$)/, '-'],
    [/^(\s*(?!0*1\\)\d+)\\\./, '$1.'],
    // Block starts `esc` leaves as they are: a setext underline (`===` makes
    // the line above a heading), a table's delimiter row (`| --- |` makes the
    // line above its header), an ordered item `1)`, and a bullet or an
    // underline behind spaces.
    [/^(\s*)(=+\s*)$/, '$1\\$2'],
    [/^(\s*)([|:])(?=[\s|:-]*-[\s|:-]*$)/, '$1\\$2'],
    [/^(\s*0*1)\)(?=\s)/, '$1\\)'],
    [/^(\s+)-(?=\s|[\s|:-]*$)/, '$1\\-'],
    [/^(\s+)\+(?=\s)/, '$1\\+'],
];

/**
 * `text`, escaped as the first text of a line that continues a paragraph:
 * what the serializer escapes at the start of a block (prosemirror-markdown's
 * `esc(text, true)`: `\#`, `\-`, `\+ `, `\*`, `1\.`), adjusted to what starts
 * a block on a continuation line ({@link CONTINUATION_LINE_STARTS}).
 */
function escapeContinuationLineStart(state: MarkdownSerializerState, text: string): string {
    return CONTINUATION_LINE_STARTS.reduce(
        (escaped, [start, replacement]) => escaped.replace(start, replacement),
        state.esc(text, true),
    );
}

/**
 * The text node, written as the other variants' `MarkdownText` writes it
 * (`escapeMarkdownText`: `&`, `<` and `>` as typed unless Markdown would read
 * them as something else), except at the start of a line a soft break began.
 * There the serializer escaped nothing (it escapes a line start only at the
 * start of a block), so a line typed as `# two`, `- two`, `1. two` or `===`
 * was saved as is and read back as a heading, a list, or a heading made of the
 * line above: the next load changed what the user wrote. It is escaped there
 * as the serializer escapes the start of a block. Only when the text itself
 * starts the line: a line opened by a delimiter (`**# two**`) is no block
 * start and is left alone.
 *
 * It replaces StarterKit's `text` node in the `document` variant (the one with
 * `SoftBreak`); the node is the same, only its Markdown differs.
 */
export const SoftBreakText = Node.create({
    name: 'text',
    group: 'inline',
    addStorage() {
        return {
            markdown: {
                serialize(
                    state: MarkdownSerializerState,
                    node: ProseMirrorNode,
                    parent: ProseMirrorNode,
                    index: number,
                ) {
                    const position = textPosition(parent, index, state.inTable === true);
                    const text = escapeMarkdownText(node.text ?? '', position);
                    const startsLine =
                        index > 0 &&
                        parent.child(index - 1).type.name === SOFT_BREAK_NODE &&
                        softBreakMarkdown(parent, index - 1) === '\n' &&
                        // Nothing written since the break's `\n` (a closing `*`, say).
                        state.out.endsWith('\n');
                    if (startsLine) state.text(escapeContinuationLineStart(state, text), false);
                    else state.text(text);
                },
            },
        };
    },
});

/**
 * Soft breaks a change dropped from a block that is now a code block, put back
 * as the `\n` they were read from. A code block holds text only, so ProseMirror
 * deletes any other inline node when a paragraph becomes one (the toolbar's
 * code block button, ``` typed at its start) or is joined onto one
 * (Backspace), and the paragraph's lines were joined with nothing
 * (`one\ntwo` became `onetwo`). The hard break is the schema's line break
 * replacement, which ProseMirror turns into `\n` itself; the soft break cannot
 * be a second one. As on the page, no line is added at either end of the
 * code block or next to a line break already there (a soft break right after
 * a hard break). An undo or redo replays the change, `\n` included, so it is
 * left alone.
 */
function restoreSoftBreaksInCode(
    transactions: readonly Transaction[],
    state: EditorState,
): Transaction | null {
    const dropped: number[] = [];
    transactions.forEach((tr, trIndex) => {
        if (isHistoryTransaction(tr)) return;
        tr.steps.forEach((step, stepIndex) => {
            // The positions this step deletes one at a time: a soft break?
            const deleted: number[] = [];
            step.getMap().forEach((oldStart, oldEnd, newStart, newEnd) => {
                if (oldEnd - oldStart === 1 && newStart === newEnd) deleted.push(oldStart);
            });
            for (const at of deleted) {
                if (tr.docs[stepIndex].nodeAt(at)?.type.name !== SOFT_BREAK_NODE) continue;
                // Where it was, in the final document.
                let pos = tr.mapping.slice(stepIndex + 1).map(at);
                for (const later of transactions.slice(trIndex + 1)) pos = later.mapping.map(pos);
                dropped.push(pos);
            }
        });
    });
    if (dropped.length === 0) return null;
    const fix = state.tr;
    for (const point of dropped) {
        const pos = fix.mapping.map(point);
        const $pos = fix.doc.resolve(pos);
        if ($pos.parent.type.whitespace !== 'pre') continue;
        // A code block holds text only: its offsets index its text.
        const code = $pos.parent.textContent;
        const offset = $pos.parentOffset;
        if (offset === 0 || offset === code.length) continue;
        if (code[offset - 1] === '\n' || code[offset] === '\n') continue;
        fix.insertText('\n', pos);
    }
    return fix.docChanged ? fix : null;
}

/**
 * A single line break inside a paragraph (a Markdown "soft break"), kept as
 * its own inline node so it is written back as the `\n` it was read from.
 *
 * Without it, Tiptap reads `one\ntwo` as the text "one two" (the HTML
 * parser folds the newline into a space), so the first edit anywhere in the
 * value silently joined every line break in every paragraph, including the
 * ones the user never touched. Reading the break as a node and writing it as
 * `\n` keeps those lines byte for byte. It is neither the hard break the
 * editor makes with Shift+Enter (written `\` + newline) nor a space.
 *
 * Only the `document` variant has it: the other variants are single-line
 * values (a criterion is one line, a description is joined onto one).
 */
export const SoftBreak = Node.create({
    name: SOFT_BREAK_NODE,
    group: 'inline',
    inline: true,
    selectable: false,
    // Above the hard break's own `br` rule, which would otherwise claim it.
    parseHTML() {
        return [{ tag: 'br[data-soft-break]', priority: 100 }];
    },
    renderHTML() {
        return ['br', { 'data-soft-break': '' }];
    },
    renderText() {
        return '\n';
    },
    addProseMirrorPlugins() {
        return [
            new Plugin({
                key: new PluginKey('softBreakInCode'),
                appendTransaction: (transactions, _oldState, state) =>
                    restoreSoftBreaksInCode(transactions, state),
            }),
        ];
    },
    addStorage() {
        return {
            markdown: {
                serialize(
                    state: MarkdownSerializerState,
                    _node: ProseMirrorNode,
                    parent: ProseMirrorNode,
                    index: number,
                ) {
                    const text = softBreakMarkdown(parent, index);
                    if (text) state.write(text);
                },
                parse: {
                    // Markdown-it writes a soft break as a bare newline, which the
                    // HTML parser would fold into a space: mark it instead.
                    setup(md: { renderer: { rules: Record<string, (() => string) | undefined> } }) {
                        md.renderer.rules.softbreak = () => '<br data-soft-break>';
                    },
                },
            },
        };
    },
});
