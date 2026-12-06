import { Node } from '@tiptap/react';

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
    name: 'softBreak',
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
                serialize(state: { write: (text: string) => void }) {
                    state.write('\n');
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
