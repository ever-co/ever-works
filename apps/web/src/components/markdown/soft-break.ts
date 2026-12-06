import { Node } from '@tiptap/react';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state';
import { isHistoryTransaction } from '@tiptap/pm/history';
import { ReplaceStep } from '@tiptap/pm/transform';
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
    /** What starts each line of the block being written: `> ` in a quote, spaces in a list item. */
    delim: string;
    write(content?: string): void;
    text(text: string, escape?: boolean): void;
    esc(text: string, startOfLine?: boolean): string;
}

const HARD_BREAK_NODE = 'hardBreak';

function isLineBreak(node: ProseMirrorNode): boolean {
    return node.type.name === SOFT_BREAK_NODE || node.type.name === HARD_BREAK_NODE;
}

/**
 * The Markdown for a soft break at `index` of `parent`. Where the break is
 * not between two pieces of one line, writing `\n` would change the text:
 *  - at either edge of its block, line breaks aside (left there by an edit):
 *    nothing, as the page shows nothing there (a `\n` would add a blank line
 *    or a stray newline at the end of the value);
 *  - right after a line break, which already ended the line: nothing. After a
 *    hard break, a `\n` would end the paragraph and leave the hard break's `\`
 *    as text. After a soft break (two left side by side when the text between
 *    them is deleted), a second `\n` would be a blank line, which splits the
 *    paragraph in two on the next load. A paragraph has no empty line in
 *    Markdown, and the page shows a soft break as a space, so one break shows
 *    the same;
 *  - in a heading, which is one line: a space, which is how the page shows a
 *    soft break (a `\n` would move the rest of the heading into a paragraph).
 */
export function softBreakMarkdown(parent: ProseMirrorNode, index: number): string {
    if (index === 0 || isLineBreak(parent.child(index - 1))) return '';
    let next = index + 1;
    while (next < parent.childCount && isLineBreak(parent.child(next))) next += 1;
    if (next === parent.childCount) return '';
    return parent.type.name === 'heading' ? ' ' : '\n';
}

/**
 * Does the child at `index` of `parent` follow line breaks that ended a line
 * of the Markdown? A hard break always does when something follows it (`\`
 * and a newline); a soft break when it writes `\n` ({@link softBreakMarkdown}).
 */
function followsWrittenLineBreak(parent: ProseMirrorNode, index: number): boolean {
    for (let at = index - 1; at >= 0; at -= 1) {
        const node = parent.child(at);
        if (node.type.name === HARD_BREAK_NODE) return true;
        if (node.type.name !== SOFT_BREAK_NODE) return false;
        if (softBreakMarkdown(parent, at) === '\n') return true;
    }
    return false;
}

/**
 * How `esc(text, true)`, written for the first line of a block, is adjusted
 * for a line that continues a paragraph, in order, on the text `esc` escaped.
 */
const CONTINUATION_LINE_STARTS: ReadonlyArray<readonly [RegExp, string]> = [
    // Not a block start there, so written as it was (an untouched line stays
    // byte for byte): a `-` before anything but a space or a run of dashes
    // and spaces (a setext underline, a thematic break), as in `-5 degrees`;
    // and an ordered item not numbered 1 (only a `1.` item can interrupt a
    // paragraph: `2. two` stays text).
    [/^\\-(?!\s|[\s-]*$)/, '-'],
    [/^(\s*(?!0*1\\)\d+)\\\./, '$1.'],
    // Block starts `esc` leaves as they are: a setext underline (`===` makes
    // the line above a heading), an ordered item `1)`, and a bullet or an
    // underline behind spaces.
    [/^(\s*)(=+\s*)$/, '$1\\$2'],
    [/^(\s*0*1)\)(?=\s)/, '$1\\)'],
    [/^(\s+)-(?=\s|[\s-]*$)/, '$1\\-'],
    [/^(\s+)\+(?=\s)/, '$1\\+'],
];

/**
 * A line that can only be a table's delimiter row: `|`, `:`, `-` and spaces,
 * with a `-` and a `|` or a `:` (dashes and spaces alone are a setext
 * underline or a thematic break), not opened by a `-` and a space (a bullet).
 */
const DELIMITER_ROW = /^(?=.*-)(?=.*[|:])\s*(?:[|:]|-(?!\s))[\s|:-]*$/;

/** The cells of a delimiter row, or 0 when a cell is not `-`s with optional `:`s at its ends. */
function delimiterRowCells(line: string): number {
    const cells = line.trim().split('|');
    if (cells.length > 1 && cells[0].trim() === '') cells.shift();
    if (cells.length > 1 && cells[cells.length - 1].trim() === '') cells.pop();
    return cells.every((cell) => /^:?-+:?$/.test(cell.trim())) ? cells.length : 0;
}

/**
 * The cells of `line` as the header row of a table, as each parser counts
 * them (a leading and a trailing `|` open and close the row; an escaped `|`
 * divides nothing): markdown-it, the editor's, needs a `|` in the line and
 * reads a `|` right after any `\` as text; micromark, the page's, also reads
 * `\\` as an escape, so its `\\|` divides.
 */
function headerRowCells(line: string): number[] {
    const row = line.trim();
    return [false, true].map((backslashPairs) => {
        if (!backslashPairs && !row.includes('|')) return 0;
        let dividers = 0;
        let edges = 0;
        for (let at = 0; at < row.length; at += 1) {
            if (row[at] === '\\') {
                if (row[at + 1] === '|' || (backslashPairs && row[at + 1] === '\\')) at += 1;
            } else if (row[at] === '|') {
                dividers += 1;
                if (at === 0) edges += 1;
                if (at === row.length - 1) edges += 1;
            }
        }
        return dividers + 1 - edges;
    });
}

/**
 * The line above the one about to be written (the serializer's output ends
 * with its newline), without the block's line prefix (`> `, a list item's
 * indent or marker, which is as wide).
 */
function lineAbove(state: MarkdownSerializerState): string {
    const end = state.out.length - 1;
    return state.out.slice(state.out.lastIndexOf('\n', end - 1) + 1, end).slice(state.delim.length);
}

/**
 * `text`, escaped as the first text of a line that continues a paragraph:
 * what the serializer escapes at the start of a block (prosemirror-markdown's
 * `esc(text, true)`: `\#`, `\-`, `\+ `, `\*`, `1\.`), adjusted to what starts
 * a block on a continuation line ({@link CONTINUATION_LINE_STARTS}).
 *
 * A line shaped like a table's delimiter row ({@link DELIMITER_ROW}) starts
 * one only under a line with as many cells, which it makes the table's
 * header: its first character is escaped then, and it is written as typed
 * otherwise (`| --- |` under `a | b`). `wholeLine`: the text is the whole
 * line (no formatting or hard break after it, which a delimiter row cannot
 * hold).
 */
function escapeContinuationLineStart(
    state: MarkdownSerializerState,
    text: string,
    wholeLine: boolean,
): string {
    if (DELIMITER_ROW.test(text)) {
        const cells = wholeLine ? delimiterRowCells(text) : 0;
        const formsTable = cells > 0 && headerRowCells(lineAbove(state)).includes(cells);
        return formsTable ? text.replace(/^\s*/, '$&\\') : text;
    }
    return CONTINUATION_LINE_STARTS.reduce(
        (escaped, [start, replacement]) => escaped.replace(start, replacement),
        state.esc(text, true),
    );
}

/**
 * The text node, written as the other variants' `MarkdownText` writes it
 * (`escapeMarkdownText`: `&`, `<` and `>` as typed unless Markdown would read
 * them as something else), except at the start of a line a line break began
 * (a soft break, or a hard break's `\` and newline). There the serializer
 * escaped nothing (it escapes a line start only at the start of a block), so
 * a line typed as `# two`, `- two`, `1. two` or `===` was saved as is and
 * read back as a heading, a list, or a heading made of the line above: the
 * next load changed what the user wrote. It is escaped there as the
 * serializer escapes the start of a block. Only when the text itself starts
 * the line: a line opened by a delimiter (`**# two**`) is no block start and
 * is left alone.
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
                        followsWrittenLineBreak(parent, index) &&
                        // Nothing written since the break's newline (a closing `*`, say).
                        state.out.endsWith('\n');
                    if (!startsLine) {
                        state.text(text);
                        return;
                    }
                    const next = parent.maybeChild(index + 1);
                    const wholeLine = !next || next.type.name === SOFT_BREAK_NODE;
                    state.text(escapeContinuationLineStart(state, text, wholeLine), false);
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
 * The lines of a code block that turned back into a paragraph or a heading,
 * made soft breaks: the paragraph text the code block was. ProseMirror puts
 * the schema's line break replacement, the hard break, in place of each `\n`
 * (`setBlockType`), so turning a code block off wrote every line as a hard
 * break (`one\` and a newline), and in a heading cut it off at the first line.
 * A `\n` sits in a paragraph or a heading only within that change: a step
 * that puts a hard break in place of one is the conversion, never a typed
 * hard break. An undo or redo replays the change, soft breaks included, so it
 * is left alone.
 */
function softBreaksFromCode(
    transactions: readonly Transaction[],
    state: EditorState,
): Transaction | null {
    const converted: number[] = [];
    transactions.forEach((tr, trIndex) => {
        if (isHistoryTransaction(tr)) return;
        tr.steps.forEach((step, stepIndex) => {
            if (!(step instanceof ReplaceStep) || step.to !== step.from + 1) return;
            const inserted = step.slice.content;
            if (inserted.childCount !== 1 || inserted.firstChild?.type.name !== HARD_BREAK_NODE) {
                return;
            }
            const before = tr.docs[stepIndex];
            if (!before.nodeAt(step.from)?.isText) return;
            if (before.textBetween(step.from, step.to) !== '\n') return;
            // Where the hard break is, in the final document.
            let pos = tr.mapping.slice(stepIndex + 1).map(step.from);
            for (const later of transactions.slice(trIndex + 1)) pos = later.mapping.map(pos);
            converted.push(pos);
        });
    });
    if (converted.length === 0) return null;
    const softBreak = state.schema.nodes[SOFT_BREAK_NODE];
    const fix = state.tr;
    for (const point of converted) {
        const pos = fix.mapping.map(point);
        if (fix.doc.nodeAt(pos)?.type.name !== HARD_BREAK_NODE) continue;
        fix.replaceWith(pos, pos + 1, softBreak.create());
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
            new Plugin({
                key: new PluginKey('softBreakFromCode'),
                appendTransaction: (transactions, _oldState, state) =>
                    softBreaksFromCode(transactions, state),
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
