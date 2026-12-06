import { Node } from '@tiptap/react';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { SOFT_BREAK_NODE } from './representable-emphasis';

/**
 * How the rich field writes a text node's `&`, `<` and `>` as Markdown.
 *
 * `tiptap-markdown` (0.9.0) writes EVERY `<` and `>` of a text as `&lt;` /
 * `&gt;` and leaves `&` as it is. Both are wrong for a value people also read
 * as written (Markdown mode, a Goal's rename box, agents, a repository
 * description):
 *  - one edit rewrote every `<` and `>` of the value, untouched paragraphs
 *    too (`Latency < 200 ms` was saved as `Latency &lt; 200 ms`);
 *  - a character reference typed as text was saved as it is, so it was read
 *    back as the character it names: `&lt;` typed in rich text came back as
 *    `<`, `&amp;` as `&`.
 *
 * So a character is escaped only where Markdown would read it as something
 * else:
 *  - a `&` that starts a character reference (`&lt;`, `&#60;`, `&#x3C;`) is
 *    written `&amp;`, so the text reads back as typed;
 *  - a `<` that could open raw HTML, a comment or an autolink (a letter, `/`,
 *    `!` or `?` after it, or an e-mail address up to its `@`) is written
 *    `&lt;`, and so is a `<` that ends the text right before more of the line
 *    (the next text, written after a delimiter, cannot be checked here);
 *  - a `>` that starts a line, behind spaces at most, is written `&gt;`: there
 *    it would start a quote. A line starts at the start of the block and after
 *    a line break (a hard break, or the `document` variant's soft break); a
 *    table cell's text, written after the row's `| `, never starts one.
 *
 * Everything else is written as typed: `p95 < 200 ms`, `A -> B`, `x > y`,
 * `AT&T`. Code (a code mark, a code block) never reaches this writer: its
 * text is written as it is.
 */

/** Where a text node sits in the line its block writes. */
export interface TextPosition {
    /** The text begins a line: the start of its block, or right after a line break. */
    startsLine: boolean;
    /** The text ends a line: the end of its block, or right before a line break. */
    endsLine: boolean;
}

function isLineBreak(node: ProseMirrorNode | null | undefined): boolean {
    return node?.type.name === 'hardBreak' || node?.type.name === SOFT_BREAK_NODE;
}

/**
 * The {@link TextPosition} of the child at `index` of `parent`. `inTableCell`:
 * the text is in a table cell (the serializer state's `inTable`), one line of
 * inline Markdown that never starts a block.
 */
export function textPosition(
    parent: ProseMirrorNode,
    index: number,
    inTableCell = false,
): TextPosition {
    return {
        startsLine: !inTableCell && (index === 0 || isLineBreak(parent.maybeChild(index - 1))),
        endsLine: index === parent.childCount - 1 || isLineBreak(parent.maybeChild(index + 1)),
    };
}

/** What follows a `&` in a character reference (CommonMark entity and numeric references). */
const CHARACTER_REFERENCE = /#[0-9]{1,7};|#[xX][0-9a-fA-F]{1,6};|[A-Za-z][A-Za-z0-9]{0,31};/y;
/**
 * What follows a `<` that opens raw HTML (a tag, closing tag, comment,
 * declaration or processing instruction), a URI autolink (a scheme starts with
 * a letter) or an e-mail autolink (its local part, up to the `@`).
 */
const OPENS_HTML_OR_AUTOLINK = /[A-Za-z/!?]|[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@/y;

function followedBy(pattern: RegExp, text: string, at: number): boolean {
    pattern.lastIndex = at;
    return pattern.test(text);
}

/** Is the character at `at` the first of its line, behind spaces or tabs at most? */
function startsLineAt(text: string, at: number, position: TextPosition): boolean {
    let before = at - 1;
    while (before >= 0 && (text[before] === ' ' || text[before] === '\t')) before -= 1;
    return before < 0 ? position.startsLine : text[before] === '\n';
}

/**
 * `text` with each `&`, `<` and `>` escaped only where Markdown would read it
 * as something else (see the module comment). The result goes through the
 * serializer's own escape (`esc`) afterwards, which none of these entities
 * meets.
 */
export function escapeMarkdownText(text: string, position: TextPosition): string {
    return text.replace(/[&<>]/g, (char: string, at: number) => {
        if (char === '&') return followedBy(CHARACTER_REFERENCE, text, at + 1) ? '&amp;' : '&';
        if (char === '<') {
            const opens =
                followedBy(OPENS_HTML_OR_AUTOLINK, text, at + 1) ||
                (at === text.length - 1 && !position.endsLine);
            return opens ? '&lt;' : '<';
        }
        return startsLineAt(text, at, position) ? '&gt;' : '>';
    });
}

/**
 * The text node of the `lines` and `inline` variants: StarterKit's, written
 * with {@link escapeMarkdownText} instead of `tiptap-markdown`'s own escape.
 * (The `document` variant has `SoftBreakText`, which writes the same way.)
 */
export const MarkdownText = Node.create({
    name: 'text',
    group: 'inline',
    addStorage() {
        return {
            markdown: {
                serialize(
                    state: { inTable?: boolean; text(text: string, escape?: boolean): void },
                    node: ProseMirrorNode,
                    parent: ProseMirrorNode,
                    index: number,
                ) {
                    const position = textPosition(parent, index, state.inTable === true);
                    state.text(escapeMarkdownText(node.text ?? '', position));
                },
            },
        };
    },
});
