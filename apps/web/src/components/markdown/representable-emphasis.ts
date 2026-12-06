import { Extension } from '@tiptap/react';
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import type { MarkType, Node as ProseMirrorNode, Schema } from '@tiptap/pm/model';
import { canonicalMarkdown } from '@/lib/markdown/markdown-equivalence';

/**
 * Emphasis Markdown cannot write as the editor shows it: for every Tiptap
 * editor that saves Markdown through `tiptap-markdown` (`MarkdownField`'s rich
 * editor and the Knowledge Base workbench editor).
 *
 * Markdown only opens `**` / `*` / `~~` where the run can open and closes it
 * where it can close (CommonMark "flanking"): `celebrate**.**` is literal
 * text, not a bold period. `tiptap-markdown` (0.9.0) tries to move such
 * delimiters inward, but it drops ONE of the two when nothing is left inside
 * (bolding the final "." of a sentence saved `celebrate.**`), and it skips the
 * move entirely for a mark at the very start of the text (its check reads
 * offset 0 as "unset"), which saved `**Ship it. Then (**maybe)`.
 *
 * So every paragraph a change touches, if it has emphasis, is written out and
 * read back with the page's own parser (`canonicalMarkdown`: remark-parse +
 * remark-gfm), and compared with the same paragraph written WITHOUT its
 * emphasis. When the words differ (a stray `*` is now text), the emphasis is
 * trimmed at its ends by the fewest characters that make it writable, or
 * removed when nothing short does. The change lands in the document itself,
 * in the same undo step as the edit, so the editor shows exactly what will be
 * saved. Comparing against the paragraph without emphasis (not its plain
 * text) keeps nodes that write their own Markdown (mentions, wikilinks,
 * links) out of the comparison.
 */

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
export function renderedWords(markdown: string): string {
    const walk = (node: { type: string; value?: unknown; children?: unknown[] }): string =>
        node.type === 'text' || node.type === 'inlineCode'
            ? String(node.value ?? '')
            : (node.children ?? []).map((child) => walk(child as { type: string })).join('');
    return walk(canonicalMarkdown(markdown)).replace(/\s+/g, ' ').trim();
}

/**
 * The name of the rich field's soft-break node (`SoftBreak` in `soft-break.ts`,
 * which takes its name from here, so this module loads without it).
 */
export const SOFT_BREAK_NODE = 'softBreak';

/**
 * The nodes a delimiter run is made of: text, and a soft break inside the
 * run (`SoftBreak`, the rich field's `\n`), which carries the run's mark too.
 * Without the break, `*one\ntwo*` read as two runs; the "no emphasis" copy
 * kept the mark on the break, so it wrote a stray `*`, and every edit in that
 * paragraph broke the emphasis (`one\n*two`).
 */
function inRun(child: ProseMirrorNode): boolean {
    return child.isText || child.type.name === SOFT_BREAK_NODE;
}

function runsIn(block: ProseMirrorNode, start: number, schema: Schema): EmphasisRun[] {
    const runs: EmphasisRun[] = [];
    for (const name of DELIMITER_MARKS) {
        const type = schema.marks[name];
        if (!type) continue;
        block.forEach((child, offset) => {
            if (!inRun(child) || !type.isInSet(child.marks)) return;
            const from = start + offset;
            const last = runs[runs.length - 1];
            if (last && last.type === type && last.to === from) last.to = from + child.nodeSize;
            else runs.push({ from, to: from + child.nodeSize, type });
        });
    }
    return runs;
}

/** The run's mark, kept on `[from + head, to - tail)` only. */
function trim(tr: Transaction, run: EmphasisRun, head: number, tail: number): Transaction {
    if (head > 0) tr.removeMark(run.from, run.from + head, run.type);
    if (tail > 0) tr.removeMark(run.to - tail, run.to, run.type);
    return tr;
}

/**
 * The ranges of `state.doc` the user's own changes touched: the replaced
 * content of every step and the range of every mark step (a mark step moves
 * no position, so its step map is empty). A change made with `preventUpdate`
 * (loading a document, `setContent(…, { emitUpdate: false })`) is not an
 * edit and is left alone, so loading never changes a document.
 */
function touchedRanges(transactions: readonly Transaction[]): { from: number; to: number }[] {
    const ranges: { from: number; to: number }[] = [];
    transactions.forEach((tr, index) => {
        if (!tr.docChanged || tr.getMeta('preventUpdate')) return;
        tr.steps.forEach((step, stepIndex) => {
            let from: number | null = null;
            let to: number | null = null;
            step.getMap().forEach((_oldStart, _oldEnd, newStart, newEnd) => {
                from = from === null ? newStart : Math.min(from, newStart);
                to = to === null ? newEnd : Math.max(to, newEnd);
            });
            const bounds = step as unknown as { from?: unknown; to?: unknown };
            if (from === null && typeof bounds.from === 'number' && typeof bounds.to === 'number') {
                from = bounds.from;
                to = bounds.to;
            }
            if (from === null || to === null) return;
            // Into this transaction's final document, then through the later ones.
            const rest = tr.mapping.slice(stepIndex + 1);
            let start = rest.map(from, -1);
            let end = rest.map(to, 1);
            for (const later of transactions.slice(index + 1)) {
                start = later.mapping.map(start, -1);
                end = later.mapping.map(end, 1);
            }
            ranges.push({ from: start, to: end });
        });
    });
    return ranges;
}

/** The plugin, given the editor's Markdown serializer. */
export function representableEmphasisPlugin(serialize: (doc: ProseMirrorNode) => string): Plugin {
    // Paragraphs already known to write out right (nodes are immutable, so an
    // untouched paragraph is the same object in the next state).
    const fine = new WeakSet<ProseMirrorNode>();

    /** The words a textblock shows once written out, as a paragraph on its own. */
    const wordsOf = (block: ProseMirrorNode): string => {
        const { schema } = block.type;
        const paragraph = schema.nodes.paragraph.create(null, block.content);
        return renderedWords(serialize(schema.topNodeType.create(null, paragraph)));
    };

    return new Plugin({
        key: new PluginKey('representableEmphasis'),
        appendTransaction: (transactions, _oldState, state) => {
            const ranges = touchedRanges(transactions);
            if (ranges.length === 0) return null;
            const fix = state.tr;
            const size = state.doc.content.size;
            // Only the paragraphs the change touched: the work per keystroke
            // does not grow with the document.
            const touched = new Map<number, ProseMirrorNode>();
            for (const range of ranges) {
                const from = Math.max(0, Math.min(range.from, size));
                const to = Math.max(from, Math.min(range.to, size));
                state.doc.nodesBetween(from, to, (node, pos) => {
                    if (!node.isTextblock) return true;
                    touched.set(pos, node);
                    return false;
                });
            }
            touched.forEach((block, pos) => {
                if (fine.has(block)) return;
                const runs = runsIn(block, pos + 1, state.schema);
                if (runs.length === 0) {
                    fine.add(block);
                    return;
                }
                // What the paragraph shows with no emphasis at all: the words
                // the emphasis must not change.
                const bare = state.tr;
                for (const run of runs) bare.removeMark(run.from, run.to, run.type);
                const expected = wordsOf(bare.doc.nodeAt(pos) as ProseMirrorNode);
                if (wordsOf(block) === expected) {
                    fine.add(block);
                    return;
                }
                const passes = (trial: Transaction) =>
                    wordsOf(trial.doc.nodeAt(pos) as ProseMirrorNode) === expected;
                // The smallest trim of one run that keeps some of it…
                for (let cut = 1; cut <= MAX_EMPHASIS_TRIM; cut += 1) {
                    for (const run of runs) {
                        if (cut >= run.to - run.from) continue;
                        for (let head = 0; head <= cut; head += 1) {
                            if (passes(trim(state.tr, run, head, cut - head))) {
                                trim(fix, run, head, cut - head);
                                return;
                            }
                        }
                    }
                }
                // …else one run removed, else all of the paragraph's emphasis.
                for (const run of runs) {
                    if (passes(state.tr.removeMark(run.from, run.to, run.type))) {
                        fix.removeMark(run.from, run.to, run.type);
                        return;
                    }
                }
                for (const run of runs) fix.removeMark(run.from, run.to, run.type);
            });
            // Part of the user's own step: one undo takes both back.
            return fix.docChanged ? fix : null;
        },
    });
}

/**
 * The Tiptap extension: add it next to `tiptap-markdown`'s `Markdown`, whose
 * serializer it reads from the editor's storage when it runs.
 */
export const RepresentableEmphasis = Extension.create({
    name: 'representableEmphasis',
    addProseMirrorPlugins() {
        const editor = this.editor;
        const serialize = (doc: ProseMirrorNode): string => {
            const storage = editor.storage as unknown as Record<
                string,
                { serializer?: { serialize(node: ProseMirrorNode): string } } | undefined
            >;
            return storage.markdown?.serializer?.serialize(doc) ?? '';
        };
        return [representableEmphasisPlugin(serialize)];
    },
});
