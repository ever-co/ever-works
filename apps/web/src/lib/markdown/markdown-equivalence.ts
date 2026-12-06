import { unified, type Plugin } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { remarkInlineOnly } from './markdown-inline-only';
import { assessInlineMarkdownText, assessMarkdownText } from './markdown-limits';

/**
 * Does a Markdown text still MEAN the same after the rich editor rewrote it?
 *
 * The rich editor (`MarkdownField` → Tiptap + `tiptap-markdown`) reads
 * Markdown into its own document and writes Markdown back. The text it writes
 * is normalized (`*` bullets become `-`, `_it_` becomes `*it*`, a setext
 * heading becomes `#`), which is harmless, but some Markdown it cannot hold at
 * all: an image, a footnote, a task list or raw HTML would be lost or turned
 * into text. This module is the guard: it parses both texts with the SAME
 * parser the detail pages render with (`remark-parse` + `remark-gfm`, see
 * `MarkdownContent`) and compares the trees, ignoring what the page does not
 * show differently (positions, list tightness, whitespace runs in text,
 * reference-style vs inline links, a table row shorter or longer than its
 * header). A text whose trees differ is never put in the rich editor; it is
 * edited as Markdown instead.
 */

/** The mdast nodes this module reads. Anything else compares by type and children. */
interface MdNode {
    type: string;
    children?: MdNode[];
    value?: string;
    depth?: number;
    ordered?: boolean | null;
    start?: number | null;
    checked?: boolean | null;
    lang?: string | null;
    meta?: string | null;
    url?: string;
    title?: string | null;
    alt?: string | null;
    align?: (string | null)[] | null;
    identifier?: string;
    label?: string | null;
    position?: { start: { offset?: number }; end: { offset?: number } };
}

type Canonical = { type: string; [key: string]: unknown };

const blockProcessor = unified().use(remarkParse).use(remarkGfm);
const inlineProcessor = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkInlineOnly as Plugin);

/**
 * Whitespace runs as the page shows them: spaces and tabs fold into one
 * space, but a line break inside a paragraph (a soft break) stays one, and
 * the spaces around it never show. The break is kept as typed in the stored
 * text, so a rewrite that joins two lines is a difference, not a space.
 */
function foldWhitespace(text: string): string {
    return text.replace(/[ \t\f\v]*(?:\r\n|\r|\n)[ \t\f\v]*/g, '\n').replace(/[ \t\f\v]+/g, ' ');
}

/** The containers whose first and last text are trimmed (the parser trims them too). */
const TEXT_BLOCKS = new Set(['paragraph', 'heading', 'tableCell']);

function collectDefinitions(root: MdNode): Map<string, MdNode> {
    const definitions = new Map<string, MdNode>();
    const stack: MdNode[] = [root];
    while (stack.length > 0) {
        const node = stack.pop() as MdNode;
        if (node.type === 'definition' && node.identifier && !definitions.has(node.identifier)) {
            definitions.set(node.identifier, node);
        }
        if (node.children) stack.push(...node.children);
    }
    return definitions;
}

function canonicalChildren(
    node: MdNode,
    definitions: Map<string, MdNode>,
    trimEdges: boolean,
): Canonical[] {
    const out: Canonical[] = [];
    for (const child of node.children ?? []) {
        const canonical = canonicalNode(child, definitions);
        if (!canonical) continue;
        const previous = out[out.length - 1];
        if (canonical.type === 'text' && previous?.type === 'text') {
            previous.value = foldWhitespace(
                `${previous.value as string}${canonical.value as string}`,
            );
        } else {
            out.push(canonical);
        }
    }
    // A hard break ends a visual line: the spaces around it never show.
    for (let i = 0; i < out.length; i += 1) {
        const item = out[i];
        if (item.type !== 'text') continue;
        let value = item.value as string;
        if ((trimEdges && i === 0) || out[i - 1]?.type === 'break') value = value.trimStart();
        if ((trimEdges && i === out.length - 1) || out[i + 1]?.type === 'break') {
            value = value.trimEnd();
        }
        item.value = value;
    }
    return out.filter((item) => item.type !== 'text' || (item.value as string).length > 0);
}

function canonicalNode(node: MdNode, definitions: Map<string, MdNode>): Canonical | null {
    const children = () => canonicalChildren(node, definitions, TEXT_BLOCKS.has(node.type));
    switch (node.type) {
        case 'definition':
            // Resolved into the references that use it (below).
            return null;
        case 'text':
            return { type: 'text', value: foldWhitespace(node.value ?? '') };
        case 'heading':
            return { type: 'heading', depth: node.depth, children: children() };
        case 'list':
            return {
                type: 'list',
                ordered: Boolean(node.ordered),
                start: node.ordered ? (node.start ?? 1) : null,
                children: children(),
            };
        case 'listItem':
            return { type: 'listItem', checked: node.checked ?? null, children: children() };
        case 'code':
            return {
                type: 'code',
                lang: node.lang ?? null,
                meta: node.meta ?? null,
                value: (node.value ?? '').replace(/\n+$/, ''),
            };
        case 'inlineCode':
            return { type: 'inlineCode', value: node.value ?? '' };
        case 'html':
            return { type: 'html', value: (node.value ?? '').trim() };
        case 'link':
            return {
                type: 'link',
                url: node.url ?? '',
                title: node.title ?? null,
                children: children(),
            };
        case 'linkReference': {
            const definition = node.identifier ? definitions.get(node.identifier) : undefined;
            if (!definition) {
                return { type: 'linkReference', label: node.label ?? null, children: children() };
            }
            return {
                type: 'link',
                url: definition.url ?? '',
                title: definition.title ?? null,
                children: children(),
            };
        }
        case 'image':
            return {
                type: 'image',
                url: node.url ?? '',
                title: node.title ?? null,
                alt: node.alt ?? '',
            };
        case 'imageReference': {
            const definition = node.identifier ? definitions.get(node.identifier) : undefined;
            if (!definition) return { type: 'imageReference', label: node.label ?? null };
            return {
                type: 'image',
                url: definition.url ?? '',
                title: definition.title ?? null,
                alt: node.alt ?? '',
            };
        }
        case 'table': {
            // The page shows every row as long as the header row: a short row
            // gets empty cells, a long row loses its extra ones (remark-rehype).
            const align = node.align ?? [];
            const rows = children().map((row) => {
                const cells = ((row.children as Canonical[] | undefined) ?? []).slice(
                    0,
                    align.length,
                );
                while (cells.length < align.length) cells.push({ type: 'tableCell', children: [] });
                return { ...row, children: cells };
            });
            return { type: 'table', align, children: rows };
        }
        case 'footnoteReference':
        case 'footnoteDefinition':
            return { type: node.type, identifier: node.identifier, children: children() };
        default:
            return node.children ? { type: node.type, children: children() } : { type: node.type };
    }
}

/** The comparable form of a Markdown text, as the detail pages would parse it. */
export function canonicalMarkdown(markdown: string, { inline = false } = {}): Canonical {
    const tree = (inline ? inlineProcessor : blockProcessor).parse(markdown) as unknown as MdNode;
    return canonicalNode(tree, collectDefinitions(tree)) as Canonical;
}

/** The criteria of a one-per-line field, split exactly like `parseDodLines` splits them. */
export function markdownLines(text: string): string[] {
    return text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
}

/**
 * `document`: block Markdown (a description). `lines`: one inline-Markdown
 * item per line (Definition-of-Done criteria). `inline`: one line of Markdown
 * (a Work's description, which the API keeps on one line).
 */
export type MarkdownFieldVariant = 'document' | 'lines' | 'inline';

/**
 * May this text go through the parsers at all? The same pre-check the renderer
 * runs (`markdown-limits`): a text too long or too deeply nested to parse
 * safely is edited as Markdown, never parsed by the rich editor or this guard.
 */
export function isParseableMarkdown(text: string, variant: MarkdownFieldVariant): boolean {
    if (variant === 'lines') {
        return markdownLines(text).every((line) => assessInlineMarkdownText(line).render);
    }
    return assessMarkdownText(text).render;
}

/**
 * `true` when `rewritten` renders like `original`: the same blocks, inline
 * formatting, links, code and text (whitespace runs aside). For a `lines`
 * field each criterion is compared on its own, read as inline Markdown like
 * the Goal page reads it (`MarkdownInline`). Call {@link isParseableMarkdown}
 * on `original` first.
 */
export function rendersTheSame(
    original: string,
    rewritten: string,
    variant: MarkdownFieldVariant,
): boolean {
    if (variant === 'lines') {
        const before = markdownLines(original);
        const after = markdownLines(rewritten);
        if (before.length !== after.length) return false;
        return before.every(
            (line, index) =>
                JSON.stringify(canonicalMarkdown(line, { inline: true })) ===
                JSON.stringify(canonicalMarkdown(after[index], { inline: true })),
        );
    }
    return (
        JSON.stringify(canonicalMarkdown(original)) === JSON.stringify(canonicalMarkdown(rewritten))
    );
}

/** A `<` followed by one of these could open raw HTML, a comment or an autolink. */
const OPENS_TAG = /^[A-Za-z/!?]/;

function restoreAngleBracketsIn(markdown: string, variant: 'lines' | 'inline'): string {
    if (!markdown.includes('&lt;') && !markdown.includes('&gt;')) return markdown;
    const processor = variant === 'lines' ? inlineProcessor : blockProcessor;
    const tree = processor.parse(markdown) as unknown as MdNode;
    const ranges: Array<[number, number]> = [];
    const collect = (node: MdNode) => {
        const start = node.position?.start.offset;
        const end = node.position?.end.offset;
        if (node.type === 'text' && start !== undefined && end !== undefined) {
            ranges.push([start, end]);
        }
        node.children?.forEach(collect);
    };
    collect(tree);
    ranges.sort((a, b) => a[0] - b[0]);
    let out = '';
    let last = 0;
    for (const [start, end] of ranges) {
        const text = markdown.slice(start, end);
        out += markdown.slice(last, start);
        out += text.replace(/&lt;|&gt;/g, (entity, index: number) => {
            if (entity === '&gt;') return '>';
            return OPENS_TAG.test(text.slice(index + entity.length)) ? entity : '<';
        });
        last = end;
    }
    out += markdown.slice(last);
    return out !== markdown && rendersTheSame(markdown, out, variant) ? out : markdown;
}

/**
 * Criteria already restored. The editor reads the whole value back on every
 * keystroke, but an edit changes one line: the others are not parsed again
 * (each line with an `&lt;` or `&gt;` costs three parses).
 */
const restoredLines = new Map<string, string>();
const RESTORED_LINES_MAX = 256;

function restoreLine(line: string): string {
    if (!line.includes('&lt;') && !line.includes('&gt;')) return line;
    const known = restoredLines.get(line);
    if (known !== undefined) return known;
    const restored = restoreAngleBracketsIn(line, 'lines');
    if (restoredLines.size >= RESTORED_LINES_MAX) restoredLines.clear();
    restoredLines.set(line, restored);
    return restored;
}

/**
 * The rich editor's text writer (`components/markdown/markdown-text.ts`)
 * writes a `<` and `>` as typed, but a `>` that starts a line as `&gt;`:
 * block Markdown would read a quote there. A criterion is read as inline
 * Markdown, where it is none, and these one-line texts are also read as
 * written: a criterion's text fills the Goal page's rename box, and a Work's
 * description becomes its repository description. So in text (never in code)
 * the character comes back unless a `<` could open a tag, and the result is
 * kept only when it still renders the same. A character reference typed as
 * text is written `&amp;lt;`, which this leaves alone. (`tiptap-markdown`'s
 * own writer wrote EVERY `<` and `>` as an entity: one edit rewrote every
 * criterion that had one, `Latency < 200 ms` became `Latency &lt; 200 ms`.)
 */
export function restoreAngleBrackets(markdown: string, variant: 'lines' | 'inline'): string {
    if (variant === 'inline') return restoreAngleBracketsIn(markdown, 'inline');
    return markdown.split('\n').map(restoreLine).join('\n');
}
