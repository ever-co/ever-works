/**
 * Inline-only Markdown: what a one-line field (a Definition-of-Done
 * criterion) may use. Shared by the renderer (`MarkdownContent`'s
 * `MarkdownInline`) and the editor's round-trip guard
 * (`markdown-equivalence`), so both read a criterion the same way.
 *
 * Every block construct the tokenizer knows, by its micromark name. The
 * inline variant switches them off, so a criterion is ONE paragraph of inline
 * Markdown: a table, list, heading, quote or code block in it is never built
 * (building a table there took 233 ms per criterion in the PR #3137 review).
 */
export const BLOCK_CONSTRUCTS = [
    'blockQuote',
    'codeFenced',
    'codeIndented',
    'definition',
    'headingAtx',
    'htmlFlow',
    'list',
    'setextUnderline',
    'thematicBreak',
    'table',
    'tasklistCheck',
    'gfmFootnoteDefinition',
    'gfmFootnoteCall',
    'gfmPotentialFootnoteCall',
];

/** remark plugin: inline Markdown only (see {@link BLOCK_CONSTRUCTS}). */
export function remarkInlineOnly(this: { data(): unknown }) {
    const data = this.data() as { micromarkExtensions?: unknown[] };
    data.micromarkExtensions = [
        ...(data.micromarkExtensions ?? []),
        { disable: { null: BLOCK_CONSTRUCTS } },
    ];
}
