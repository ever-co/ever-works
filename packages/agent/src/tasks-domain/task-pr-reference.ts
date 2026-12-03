/**
 * Which Task a pull request names — the pure parser behind
 * `TaskPullRequestReferenceService`.
 *
 * Two explicit forms, and nothing looser:
 *
 *   * the TITLE carries a bracketed slug — `fix: guard the empty list [T-2569]`;
 *   * the BODY has a line that starts with a closing keyword and a slug —
 *     `Closes T-2569`, `Fixes T-2569`, `Resolves T-2569` (any case, an
 *     optional colon, an optional list marker or quote in front).
 *
 * A slug mentioned in passing ("see T-12", "unlike T-12 this …", a slug in
 * the middle of a sentence) is NOT a reference: it would mark a Task done
 * because somebody discussed it. Text inside a fenced code block or an HTML
 * comment never counts either — a pull request template's own placeholder
 * (`<!-- Closes T-123 -->`) must not link the pull request to Task 123.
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

/** The body without fenced code blocks and HTML comments. */
function visibleBody(body: string): string {
    return body
        .slice(0, TASK_PR_REFERENCE_SCAN_MAX_CHARS)
        .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
        .replace(/^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:^[ \t]*\1[ \t]*$|(?![\s\S]))/gm, '');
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
    const keyword = new RegExp(
        `^[ \\t>*+-]*(?:closes|fixes|resolves)[ \\t]*:?[ \\t]+(${SLUG})(?![\\w-])`,
        'gim',
    );
    for (const match of body.matchAll(keyword)) {
        add(match[1], 'body');
    }
    return found;
}
