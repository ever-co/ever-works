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

/** A line that opens a code fence: indentation, then three or more backticks or tildes. */
const FENCE_OPEN = /^[ \t]*(`{3,}|~{3,})/;

/** The body without fenced code blocks (any fence length) and HTML comments. */
function visibleBody(body: string): string {
    const withoutComments = body
        .slice(0, TASK_PR_REFERENCE_SCAN_MAX_CHARS)
        .replace(/<!--[\s\S]*?(?:-->|$)/g, '');
    const kept: string[] = [];
    let fenceChar = '';
    let fenceLength = 0;
    for (const line of withoutComments.split(/\r?\n/)) {
        if (fenceLength === 0) {
            const open = FENCE_OPEN.exec(line);
            if (open) {
                fenceChar = open[1][0];
                fenceLength = open[1].length;
                continue;
            }
            kept.push(line);
            continue;
        }
        // Inside a fence: only a line of the SAME character, at least as long as
        // the opening one and with nothing after it, closes it.
        const trimmed = line.trim();
        if (
            trimmed.length >= fenceLength &&
            trimmed.split('').every((ch) => ch === fenceChar)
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
