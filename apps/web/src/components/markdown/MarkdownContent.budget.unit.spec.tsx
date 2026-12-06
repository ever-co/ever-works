import { beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';

vi.mock('next-intl', () => ({
    useTranslations: () => (key: string) => key,
}));

import { MarkdownContent, MarkdownInline, assessMarkdownRender } from './MarkdownContent';
import { relativeBudget } from '@/lib/__tests__/time-budget';

/** Text pre-check + parse + exact tree walk, as the component does (no HTML step). */
const acceptsBlock = (md: string) => assessMarkdownRender(md, 'block').render;
const acceptsInline = (md: string) => assessMarkdownRender(md, 'inline').render;

/**
 * PR #3137, review B1 and its closure check: no description may keep its page
 * busy. Every input either renders as Markdown within {@link BUDGET_UNITS}
 * (jsdom, client render) or is refused by the pre-check and shown as plain
 * text — never something in between.
 *
 * The inputs are the reviewer's bypasses from both closure checks (pipe-less
 * table rows, wide tables, tables ended "by eye" by a line the parser keeps
 * as a row, tables inside quotes and list items, nesting after a quote
 * marker, tabs, email autolinks, many small elements) and, for every
 * construct, the largest text the renderer accepts, one step smaller, and one
 * step larger. The sizes are found by asking the renderer's own pre-check,
 * parse and tree walk, so the suite follows the budgets if they change.
 */

type Generator = (n: number) => string;

const cols = (n: number) => 'a|'.repeat(n - 1) + 'a';
const delim = (n: number) => '-|'.repeat(n - 1) + '-';
const header = (n: number) => `${cols(n)}\n${delim(n)}\n`;
const lines = (n: number, line: (k: number) => string) =>
    Array.from({ length: n }, (_, k) => line(k)).join('\n');

/** A full 10,000-character Mission description: sections of prose, lists, code and a table. */
function missionDescription(): string {
    const prose =
        'We grow weekly signups through the onboarding funnel, measured on the **activation** ' +
        'dashboard, and ship each change behind a flag so `pnpm test` stays green. ';
    const section = (k: number) =>
        `## Step ${k}\n\n${prose.repeat(2)}\n\n` +
        `- audit the [signup page](https://x.test/${k})\n- fix the *slowest* step\n- measure again\n\n` +
        (k % 4 === 0
            ? '| Metric | Target |\n| --- | ---: |\n| Signups | +20% |\n| Churn | -5% |\n\n'
            : '');
    let md = '';
    for (let k = 1; md.length < 10000; k++) md += section(k);
    return md.slice(0, 10000);
}
const MISSION_DESCRIPTION = missionDescription();

/** Render, see whether the plain-text fallback showed, unmount: one timed piece of work. */
function renderOnce(md: string): boolean {
    const { container } = render(<MarkdownContent content={md} />);
    const fallback = container.querySelector('[data-markdown-fallback]') !== null;
    cleanup();
    return fallback;
}

/**
 * The budgets are counted in renders of {@link MISSION_DESCRIPTION} — the
 * largest ORDINARY description — timed in this process (`relativeBudget`), not
 * in milliseconds: stage CI rendered "1,000 headings" in 1,206 ms against a
 * 500 ms budget, on a runner about ten times slower than a developer machine,
 * with nothing wrong. One unit is ~60 ms on an idle developer machine. The
 * costliest accepted text takes ~5 units idle, ~7.5 on a runner five to ten
 * times slower and ~9 at twenty times (table renders allocate more than the
 * reference, and garbage collection suffers most on a starved CPU); the Goal
 * page ~4, and ~12 at twenty times. The budgets leave room above that and
 * scale with the machine. A regression is still over on every attempt: a cap
 * raised past what the parser can take costs seconds, not units.
 *
 * The unit itself has an absolute ceiling, {@link REFERENCE_CEILING_MS}: a
 * regression that slows ORDINARY rendering (a pass quadratic in the length of
 * a description, the 10,000-character reference its worst case) would raise
 * every budget with it. ~33 units idle; the fastest of three reference renders
 * stayed under ~1.2 s of wall clock with the machine twenty times slower. It is
 * held in this thread's CPU time (`calibrate`), which a wait does not raise: a
 * render made quadratic in the length of the description (every line prefix
 * parsed again) read 2.7 s of CPU time on a developer machine (2026-12-01).
 */
const BUDGET_UNITS = 12;
const GOAL_PAGE_BUDGET_UNITS = 20;
const REFERENCE_CEILING_MS = 2000;
const budget = relativeBudget(() => renderOnce(MISSION_DESCRIPTION));

/** One render of `md`, judged against {@link BUDGET_UNITS} (assert `ms < budgetMs`). */
function renderBlock(md: string): { ms: number; budgetMs: number; fallback: boolean } {
    const { value, ms, budgetMs } = budget.measure(BUDGET_UNITS, () => renderOnce(md));
    return { ms, budgetMs, fallback: value };
}

/** The largest `n` whose text the pre-check accepts (0 when none). */
function largestAccepted(generate: Generator, accepts: (md: string) => boolean): number {
    let low = 0;
    let high = 1;
    while (accepts(generate(high)) && high < 1 << 20) high *= 2;
    while (high - low > 1) {
        const middle = (low + high) >> 1;
        if (accepts(generate(middle))) low = middle;
        else high = middle;
    }
    return low;
}

/**
 * Wall-clock allowance for one construct: the search above parses up to ~40
 * texts as large as the size limit before the three timed renders. The budgets
 * compare the machine with itself, but the web suite's `testTimeout` (30 s,
 * `vitest.config.ts`) is wall clock: in `lint-and-test`, where turbo runs every
 * package's tests at once in one pod, "prose paragraphs" and "paragraphs" ran
 * past it (stage CI, round 31, a 1,283 s web run) with no assertion failing. A
 * hang still fails.
 */
const SEARCH_TIMEOUT_MS = 120_000;

beforeAll(() => {
    // The first render pays for loading the parser; time the inputs, not that.
    renderOnce('# warm up\n\n- a **b** `c` [d](https://x.test)\n\n| a | b |\n|---|---|\n| 1 | 2 |');
    renderOnce(MISSION_DESCRIPTION);
    render(<MarkdownInline content="warm *up*" />);
    cleanup();
    budget.calibrate();
});

describe('the review bypasses: refused, or rendered within budget', () => {
    const BYPASSES: Array<[string, string]> = [
        ['8,000 pipe-less rows of a 2-column table', 'a|b\n-|-\n' + 'x\n'.repeat(8000)],
        ['1,000 pipe-less rows of a 2-column table', 'a|b\n-|-\n' + 'x\n'.repeat(1000)],
        ['a 500-column header and 400 pipe-less rows', header(500) + 'x\n'.repeat(400)],
        ['a 100-column header and 60 pipe-less rows', header(100) + 'x\n'.repeat(60)],
        [
            'a list nested by spaces after a quote marker',
            lines(250, (k) => '> ' + ' '.repeat(2 * k) + '- x'),
        ],
        [
            'a list nested by tabs after a quote marker',
            lines(500, (k) => '>' + '\t'.repeat(Math.floor(k / 2)) + (k % 2 ? '  ' : '') + '- x'),
        ],
        ['21,000 paragraphs', 'x\n\n'.repeat(21000)],
        ['16,000 headings', '# a\n'.repeat(16000)],
        ['16,000 hard line breaks', 'a  \n'.repeat(16000)],
        ['16,000 code spans', '`a` '.repeat(16000)],
        ['12,000 rules', '---\n\n'.repeat(12000)],
        ['9,000 email autolinks', 'a@b.co '.repeat(9000)],
        ['7,000 angle-bracket email autolinks', '<a@b.co> '.repeat(7000)],
        ['4,000 mailto autolinks', 'mailto:a@b.co '.repeat(4000)],
        ['8,000 "<a b=" openers', '<a b="'.repeat(8000)],
        ['16,000 "<!--" openers', '<!--'.repeat(16000)],
        ['the original 2,000 nested bullets', '- '.repeat(2000) + 'x'],
        // Second closure check: the table goes on where a text guess ends it.
        [
            '50 columns, a "```x`" line, then 1,700 pipe-less rows',
            `${header(50)}\`\`\`x\`\n` + 'x\n'.repeat(1700),
        ],
        [
            '50 columns, a "#x" line, then 1,700 pipe-less rows',
            `${header(50)}#x\n` + 'x\n'.repeat(1700),
        ],
        [
            'a 500-column table inside a quote, 200 rows',
            `> ${cols(500)}\n> ${delim(500)}\n` + '> x\n'.repeat(200),
        ],
        [
            'a 50-column table inside a quote, 300 rows',
            `> ${cols(50)}\n> ${delim(50)}\n` + '> x\n'.repeat(300),
        ],
        ['1,000 headings', '# a\n'.repeat(1000)],
    ];

    it.each(BYPASSES)('%s', (_name, md) => {
        const { ms, budgetMs, fallback } = renderBlock(md);
        expect(ms).toBeLessThan(budgetMs);
        expect(fallback).toBe(!acceptsBlock(md));
    });
});

/**
 * Third closure check: a fence the parser opens INSIDE a container (here after
 * `- a`) used to make the text pre-check stop counting until a closing fence
 * it never saw. The pre-check now counts every line; these are the reviewer's
 * seven payloads behind every kind of fence prefix.
 */
const FENCE_PREFIXES: Array<[string, string]> = [
    ['a list item, fence indented 3 spaces (the review)', '- a\n   ```\n'],
    ['a list item, fence indented 2 spaces', '- a\n  ```\n'],
    ['a list item, fence indented 1 space', '- a\n ```\n'],
    ['a list item, a ~~~ fence', '- a\n   ~~~\n'],
    ['a nested list item', '- a\n  - b\n     ```\n'],
    ['a quote', '> a\n> ```\n'],
    ['an unclosed top-level fence', '```\n'],
    ['a fence opened with more backticks than it is closed with', '````\n```\n'],
];

const tabbedQuoteList = (n: number) => {
    let s = '';
    for (let k = 0; k < n; k++)
        s += '>' + '\t'.repeat(Math.floor(k / 2)) + (k % 2 ? '  ' : '') + '- x\n';
    return s;
};

const FENCE_PAYLOADS: Array<[string, string]> = [
    ['8,000 piped table rows (16.7 s in the review)', 'a|b\n-|-\n' + 'x|y\n'.repeat(8000)],
    ['32 KB of "*a" (6.3 s)', '*a'.repeat(16000)],
    ['4,000 nested list levels (12.7 s)', '- '.repeat(4000) + 'x'],
    ['2,000 nested list levels (3.2 s)', '- '.repeat(2000) + 'x'],
    ['2,000 nested images (rendered in 9.8 s)', '!['.repeat(2000) + 'a' + '](b)'.repeat(2000)],
    ['1,000 nested images (2.1 s)', '!['.repeat(1000) + 'a' + '](b)'.repeat(1000)],
    ['a tab-nested list in a quote, 300 levels (2.8 s)', tabbedQuoteList(300)],
];

const FENCE_CASES: Array<[string, string]> = FENCE_PREFIXES.flatMap(([where, prefix]) =>
    FENCE_PAYLOADS.map(([what, payload]): [string, string] => [
        `${what} behind ${where}`,
        (prefix + payload).slice(0, 32 * 1024),
    ]),
);

describe('a fence opened inside a container hides nothing from the pre-check', () => {
    it.each(FENCE_CASES)('%s', (_name, md) => {
        const { ms, budgetMs, fallback } = renderBlock(md);
        expect(ms).toBeLessThan(budgetMs);
        expect(fallback).toBe(!acceptsBlock(md));
        // None of these may render as Markdown.
        expect(fallback).toBe(true);
    });

    it('a description with large real code blocks still renders as Markdown', () => {
        const python = Array.from(
            { length: 150 },
            (_, k) =>
                `${'    '.repeat(k % 4)}result_${k} = compute(item_${k}, factor=2 * k)  # step [${k}]`,
        ).join('\n');
        const tsx = Array.from(
            { length: 120 },
            (_, k) =>
                `${'  '.repeat(k % 6)}<Item key={${k}} value={items[${k}]} onClick={() => select(${k})} />`,
        ).join('\n');
        const prose = 'We migrate the export job to the new queue and keep the old one running. ';
        const md = `## Plan\n\n${prose.repeat(5)}\n\n\`\`\`python\n${python}\n\`\`\`\n\n${prose.repeat(3)}\n\n\`\`\`tsx\n${tsx}\n\`\`\`\n`;
        const { ms, budgetMs, fallback } = renderBlock(md);
        expect(fallback).toBe(false);
        expect(ms).toBeLessThan(budgetMs);
    });
});

/**
 * Fourth closure check: the parser ends a line at "\r" and "\r\n" as well as
 * "\n". Text written with lone "\r" was one line to the pre-check; the
 * renderer now normalizes line endings once, before the check and the parse.
 */
const tabbedQuoteLines = (n: number) =>
    Array.from(
        { length: n },
        (_, k) => '>' + '\t'.repeat(Math.floor(k / 2)) + (k % 2 ? '  ' : '') + '- x',
    );
/** Line endings cycling through "\r", "\r\n" and "\n". */
const mixedEndings = (lines: string[]) =>
    lines.map((line, k) => line + ['\r', '\r\n', '\n'][k % 3]).join('');

const LINE_ENDING_CASES: Array<[string, string]> = [
    ['8,000 table rows ended by "\\r" (12.9 s in the review)', 'a|b\r-|-\r' + 'x|y\r'.repeat(8000)],
    ['3,000 table rows ended by "\\r" (1.1 s)', 'a|b\r-|-\r' + 'x|y\r'.repeat(3000)],
    ['4,000 nested list levels after "x\\r" (8.6 s)', 'x\r' + '- '.repeat(4000) + 'x'],
    ['2,000 nested list levels after "x\\r" (2.2 s)', 'x\r' + '- '.repeat(2000) + 'x'],
    [
        'a tab-nested quote list joined by "\\r", 300 levels (1.8 s)',
        'x\r' + tabbedQuoteLines(300).join('\r'),
    ],
    ['a "\\r" table after "\\n" lines (1.1 s)', 'intro\n\n' + 'a|b\r-|-\r' + 'x|y\r'.repeat(3000)],
    [
        '3,000 table rows with mixed "\\r", "\\r\\n" and "\\n"',
        mixedEndings(['a|b', '-|-', ...Array.from({ length: 3000 }, () => 'x|y')]),
    ],
    ['2,000 nested list levels after a "\\r\\n" line', 'x\r\n' + '- '.repeat(2000) + 'x'],
    [
        'a tab-nested quote list with mixed endings, 300 levels',
        mixedEndings(['x', ...tabbedQuoteLines(300)]),
    ],
];

describe('line endings: "\\r" and "\\r\\n" end lines for the check as for the parser', () => {
    it.each(LINE_ENDING_CASES)('%s', (_name, md) => {
        const { ms, budgetMs, fallback } = renderBlock(md);
        expect(ms).toBeLessThan(budgetMs);
        expect(fallback).toBe(true);
    });

    it('a "\\r\\n" description renders exactly like its "\\n" twin', () => {
        const lf =
            '## Plan\n\nShip **pricing** with `three` tiers.\n\n- one\n- two\n  - nested\n\n' +
            '| a | b |\n|---|---|\n| 1 | 2 |\n\n> quoted\n\n```ts\nconst x = 1;\n```\n';
        const crlf = lf.replace(/\n/g, '\r\n');
        const cr = lf.replace(/\n/g, '\r');
        const html = (md: string) => {
            const { container } = render(<MarkdownContent content={md} />);
            const out = container.innerHTML;
            cleanup();
            return out;
        };
        const expected = html(lf);
        expect(expected).toContain('<table');
        expect(expected).not.toContain('data-markdown-fallback');
        expect(html(crlf)).toBe(expected);
        expect(html(cr)).toBe(expected);
    });

    it('the inline variant normalizes too', () => {
        const { container } = render(<MarkdownInline content={'**a**\r\n*b*\rc'} />);
        expect(container.querySelector('strong')?.textContent).toBe('a');
        expect(container.querySelector('em')?.textContent).toBe('b');
        expect(container.textContent).not.toContain('\r');
        cleanup();
    });
});

/** Lines that look like they end a table but that the parser keeps as rows. */
const ROW_LINES: Array<[string, string]> = [
    ['"```x`" (not a fence)', '```x`'],
    ['"#x" (not a heading)', '#x'],
    ['"-x" (not a list item)', '-x'],
    ['"1.x" (not a list item)', '1.x'],
    ['"***x" (not a rule)', '***x'],
    ['"[r]: x" (not a definition here)', '[r]: x'],
    ['"<b>x</b>" (inline HTML)', '<b>x</b>'],
    ['"    x" (indented)', '    x'],
    ['"|" (a lone pipe)', '|'],
    ['plain text', 'x'],
];

const CONSTRUCTS: Array<[string, Generator]> = [
    [
        'prose paragraphs',
        (n) => 'Lorem ipsum dolor sit amet, consectetur adipiscing elit.\n\n'.repeat(n),
    ],
    ['plain characters', (n) => 'a'.repeat(n)],
    ['paragraphs', (n) => 'x\n\n'.repeat(n)],
    ['headings', (n) => '# a\n'.repeat(n)],
    ['rules', (n) => '---\n\n'.repeat(n)],
    ['hard line breaks', (n) => 'a  \n'.repeat(n)],
    ['flat list items', (n) => '- x\n'.repeat(n)],
    ['ordered list items', (n) => '1. x\n'.repeat(n)],
    ['nested lists, 10 levels a line', (n) => ('- '.repeat(10) + 'x\n').repeat(n)],
    ['quotes 30 deep', (n) => lines(n, () => '> '.repeat(30) + 'x')],
    ['a quote with a list indented 30 deep', (n) => lines(n, () => '> ' + ' '.repeat(56) + '- x')],
    [
        'a tab-indented ladder after a quote',
        (n) => lines(n, (k) => '>' + '\t'.repeat(Math.floor(k / 2)) + (k % 2 ? '  ' : '') + '- x'),
    ],
    ['a space-indented ladder', (n) => lines(n, (k) => ' '.repeat(2 * Math.min(k, 30)) + '- x')],
    ['emphasis', (n) => '*a'.repeat(n)],
    ['nested emphasis', (n) => '*'.repeat(n) + 'a' + '*'.repeat(n)],
    ['code spans', (n) => '`a` '.repeat(n)],
    ['link openers', (n) => '[a]('.repeat(n)],
    ['nested links', (n) => '['.repeat(n) + 'a' + '](u)'.repeat(n)],
    ['nested images', (n) => '!['.repeat(n) + 'a' + '](u)'.repeat(n)],
    ['Markdown links', (n) => '[a](https://x.test) '.repeat(n)],
    ['URL autolinks', (n) => 'https://x.test '.repeat(n)],
    ['www autolinks', (n) => 'www.x.test '.repeat(n)],
    ['email autolinks', (n) => 'a@b.co '.repeat(n)],
    ['angle-bracket email autolinks', (n) => '<a@b.co> '.repeat(n)],
    ['mailto autolinks', (n) => 'mailto:a@b.co '.repeat(n)],
    ['raw HTML openers', (n) => '<a b="'.repeat(n)],
    ['pipe-less table rows, 2 columns', (n) => 'a|b\n-|-\n' + 'x\n'.repeat(n)],
    ['piped table rows, 2 columns', (n) => '| a | b |\n|---|---|\n' + '| x | y |\n'.repeat(n)],
    ['pipe-less table rows, 50 columns', (n) => header(50) + 'x\n'.repeat(n)],
    ['piped table rows, 50 columns', (n) => header(50) + ('b|'.repeat(49) + 'b\n').repeat(n)],
    ['table columns', (n) => header(n) + 'x\n'],
    [
        'a 50-column table inside a quote',
        (n) => `> ${cols(50)}\n> ${delim(50)}\n` + '> x\n'.repeat(n),
    ],
    [
        'a 50-column table inside a list item',
        (n) => `- ${cols(50)}\n  ${delim(50)}\n` + '  x\n'.repeat(n),
    ],
    [
        'a 50-column table in a quote in a list item',
        (n) => `- > ${cols(50)}\n  > ${delim(50)}\n` + '  > x\n'.repeat(n),
    ],
    [
        'uneven rows wider than the header',
        (n) => 'a|b\n-|-\n' + ('c|'.repeat(39) + 'c\n').repeat(n),
    ],
    ['uneven rows narrower than the header', (n) => header(40) + 'c|d\n'.repeat(n)],
    ['many small tables (5 × 5 each)', (n) => (header(5) + 'x|y\n'.repeat(4) + '\n').repeat(n)],
    ...ROW_LINES.map(([kind, line]): [string, Generator] => [
        `a 50-column table continued by ${kind} lines`,
        (n) => header(50) + `${line}\n`.repeat(n),
    ]),
    ['entities', (n) => '&amp;'.repeat(n)],
    [
        'mixed constructs',
        (n) =>
            [
                '# a\n'.repeat(n),
                '- x\n'.repeat(n),
                '*a'.repeat(n),
                '\n\n' + 'a@b.co '.repeat(n),
                '\n\na|b\n-|-\n' + 'x\n'.repeat(n),
            ].join('\n'),
    ],
    [
        'structured sections',
        (n) =>
            (
                '## Section\n\nSome **bold** text with `code` and a [link](https://x.test).\n\n' +
                '- item one\n- item two\n  - nested\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n'
            ).repeat(n),
    ],
];

describe('each construct at, just under and just over its limit', () => {
    it.each(CONSTRUCTS)(
        '%s',
        (_name, generate) => {
            const limit = largestAccepted(generate, acceptsBlock);
            expect(limit).toBeGreaterThan(0);

            for (const n of [limit - 1, limit].filter((value) => value > 0)) {
                const { ms, budgetMs, fallback } = renderBlock(generate(n));
                expect(fallback).toBe(false);
                expect(ms).toBeLessThan(budgetMs);
            }

            const over = renderBlock(generate(limit + 1));
            expect(over.fallback).toBe(true);
            expect(over.ms).toBeLessThan(over.budgetMs);
        },
        SEARCH_TIMEOUT_MS,
    );

    it('a full 10,000-character Mission description renders as Markdown, under an absolute ceiling', () => {
        // Sections of prose, lists, code and a table: the Mission/Goal maximum
        // (and the unit the budgets are counted in).
        expect(MISSION_DESCRIPTION).toHaveLength(10000);
        const { fallback } = renderBlock(MISSION_DESCRIPTION);
        expect(fallback).toBe(false);
        // Not in units of itself: the fastest of three renders, in ms of CPU time.
        expect(budget.calibrate()).toBeLessThan(REFERENCE_CEILING_MS);
    });
});

const INLINE_CONSTRUCTS: Array<[string, Generator]> = [
    ['emphasis', (n) => '*a'.repeat(n)],
    ['nested emphasis', (n) => '*'.repeat(n) + 'a' + '*'.repeat(n)],
    ['code spans', (n) => '`a` '.repeat(n)],
    ['Markdown links', (n) => '[a](https://x.test) '.repeat(n)],
    ['email autolinks', (n) => 'a@b.co '.repeat(n)],
    ['link openers', (n) => '[a]('.repeat(n)],
    ['hard line breaks', (n) => 'a  \n'.repeat(n)],
    ['plain words', (n) => 'word '.repeat(n)],
    // The review's case: a wide pipe-less table written into a criterion.
    ['a wide table', (n) => (header(100) + 'x\n'.repeat(60)).slice(0, n)],
];

describe('a Goal page: 50 Definition-of-Done criteria at the inline limit', () => {
    it.each(INLINE_CONSTRUCTS)(
        '%s',
        (_name, generate) => {
            const limit = largestAccepted(generate, acceptsInline);
            expect(limit).toBeGreaterThan(0);
            const criterion = generate(limit);

            const renderPage = () => {
                const { container } = render(
                    <ul>
                        {Array.from({ length: 50 }, (_, i) => (
                            <li key={i}>
                                {/* memo() is per instance: each of the 50 parses its own text. */}
                                <MarkdownInline content={criterion} />
                            </li>
                        ))}
                    </ul>,
                );
                const page = {
                    fallbacks: container.querySelectorAll('[data-markdown-fallback]').length,
                    blocks: container.querySelector('table,ul ul,blockquote,pre,h1,h2,h3'),
                };
                cleanup();
                return page;
            };
            const { value, ms, budgetMs } = budget.measure(GOAL_PAGE_BUDGET_UNITS, renderPage);
            expect(value.fallbacks).toBe(0);
            expect(value.blocks).toBeNull();
            expect(ms).toBeLessThan(budgetMs);

            // One step over the limit: plain text, never parsed.
            const over = render(<MarkdownInline content={generate(limit + 1)} />);
            expect(over.container.querySelector('[data-markdown-fallback]')).not.toBeNull();
            cleanup();
        },
        SEARCH_TIMEOUT_MS,
    );
});
