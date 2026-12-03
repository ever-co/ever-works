/**
 * Which Task a pull request names — the pure parser behind
 * `TaskPullRequestReferenceService`.
 *
 * Two explicit forms, and nothing looser:
 *
 *   * the TITLE carries a bracketed slug — `fix: guard the empty list [T-2569]`;
 *   * the BODY has a line that starts with a closing keyword and a slug —
 *     `Closes T-2569`, `Fixes T-2569`, `Resolves T-2569` (any case, an
 *     optional colon with or without a space after it — `Closes:T-2569` —
 *     and an optional list marker in front).
 *
 * A slug mentioned in passing ("see T-12", "unlike T-12 this …", a slug in
 * the middle of a sentence) is NOT a reference: it would mark a Task done
 * because somebody discussed it. Text that is quoted (`> Closes T-12`, a
 * reply quoting an earlier comment), indented as a code block (four spaces or
 * a tab), inside a fenced code block of any length (three or more backticks or
 * tildes) or inside an HTML comment never counts either — a pull request
 * template's own placeholder (`<!-- Closes T-123 -->`) must not link the pull
 * request to Task 123.
 *
 * Every step is a single pass over text bounded by
 * {@link TASK_PR_REFERENCE_SCAN_MAX_CHARS}.
 */

/** A Task slug as the platform mints it: `T-` and a positive number. */
const SLUG = 'T-[1-9]\\d{0,8}';

/** Bound on the text scanned, so a pasted log in a body cannot cost a scan. */
export const TASK_PR_REFERENCE_SCAN_MAX_CHARS = 20_000;

/** The most references one pull request is read for. */
export const TASK_PR_REFERENCE_MAX = 10;

export type TaskPrReferenceSource = 'title' | 'body';

export interface TaskPrReference {
    /** Canonical slug, `T-123`. */
    slug: string;
    source: TaskPrReferenceSource;
}

function canonical(slug: string): string {
    return `T-${slug.slice(2)}`;
}

/**
 * A line that opens a code fence: indentation, any number of list markers
 * (`-`, `*`, `+`, `1.`, `1)`) each followed by whitespace — a fence may open
 * inside a list item — then three or more backticks or tildes. Group 1 is the
 * text in front of the fence, group 2 the fence. Linear: whitespace is only
 * ever matched by one quantifier at a time (the indentation, or the gap after
 * a marker), so there is no backtracking between them.
 */
const FENCE_OPEN = /^([ \t]*(?:(?:[*+-]|\d{1,9}[.)])[ \t]+)*)(`{3,}|~{3,})/;

/** How wide a run of leading whitespace is, a tab counting as four columns. */
function indentWidth(text: string): number {
    let width = 0;
    for (const ch of text) width += ch === '\t' ? 4 : 1;
    return width;
}

/**
 * CommonMark closes a fence with up to three spaces of indentation, counted from
 * the container the fence sits in: a top-level fence from column 0, a fence in a
 * list item from the item's content (the column where the fence starts). Four or
 * more spaces beyond that is not a closing fence.
 */
const CLOSING_FENCE_MAX_INDENT = 3;

/** The body without fenced code blocks (any fence length) and HTML comments. */
function visibleBody(body: string): string {
    const withoutComments = body
        .slice(0, TASK_PR_REFERENCE_SCAN_MAX_CHARS)
        .replace(/<!--[\s\S]*?(?:-->|$)/g, '');
    const kept: string[] = [];
    let fenceChar = '';
    let fenceLength = 0;
    let closingMaxIndent = CLOSING_FENCE_MAX_INDENT;
    for (const line of withoutComments.split(/\r?\n/)) {
        if (fenceLength === 0) {
            const open = FENCE_OPEN.exec(line);
            if (open) {
                fenceChar = open[2][0];
                fenceLength = open[2].length;
                // A fence in a list item closes relative to the item's content; a
                // top-level one at most three spaces in (or, for an over-indented
                // opener we still treat as a fence, as far in as it opened).
                const opened = indentWidth(open[1]);
                closingMaxIndent = /[^ \t]/.test(open[1])
                    ? opened + CLOSING_FENCE_MAX_INDENT
                    : Math.max(opened, CLOSING_FENCE_MAX_INDENT);
                continue;
            }
            kept.push(line);
            continue;
        }
        // Inside a fence: only a line of the SAME character, at least as long as
        // the opening one, with nothing after it and not indented four or more
        // spaces past its container, closes it.
        const trimmed = line.trim();
        if (
            trimmed.length >= fenceLength &&
            trimmed.split('').every((ch) => ch === fenceChar) &&
            indentWidth(line.slice(0, line.length - line.trimStart().length)) <= closingMaxIndent
        ) {
            fenceChar = '';
            fenceLength = 0;
        }
    }
    return kept.join('\n');
}

/**
 * Every distinct Task slug the pull request names, title first, each group in
 * reading order. Empty when it names none.
 */
export function extractTaskPrReferences(input: {
    title?: string | null;
    body?: string | null;
}): TaskPrReference[] {
    const found: TaskPrReference[] = [];
    const seen = new Set<string>();
    const add = (raw: string, source: TaskPrReferenceSource): void => {
        const slug = canonical(raw.toUpperCase());
        if (seen.has(slug) || found.length >= TASK_PR_REFERENCE_MAX) return;
        seen.add(slug);
        found.push({ slug, source });
    };

    const title = typeof input.title === 'string' ? input.title.slice(0, 1000) : '';
    for (const match of title.matchAll(new RegExp(`\\[(${SLUG})\\]`, 'gi'))) {
        add(match[1], 'title');
    }

    const body = typeof input.body === 'string' ? visibleBody(input.body) : '';
    // Up to three spaces of indentation (four is an indented code block), then
    // an optional list marker. A `>` quote prefix is deliberately not accepted.
    const keyword = new RegExp(
        `^ {0,3}(?:[*+-][ \\t]+)?(?:closes|fixes|resolves)(?:[ \\t]*:[ \\t]*|[ \\t]+)(${SLUG})(?![\\w-])`,
        'gim',
    );
    for (const match of body.matchAll(keyword)) {
        add(match[1], 'body');
    }
    return found;
}
