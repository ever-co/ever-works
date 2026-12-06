import { Node } from '@tiptap/react';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
// The node's name: `RepresentableEmphasis` counts a soft break as part of an emphasis run.
import { SOFT_BREAK_NODE } from './representable-emphasis';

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
    addStorage() {
        return {
            markdown: {
                serialize(
                    state: { write: (text: string) => void },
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
