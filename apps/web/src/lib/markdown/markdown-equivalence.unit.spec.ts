import { describe, expect, it } from 'vitest';
import {
    isParseableMarkdown,
    markdownLines,
    rendersTheSame,
    restoreAngleBrackets,
} from './markdown-equivalence';

describe('rendersTheSame (document)', () => {
    it.each([
        ['bullet markers', '* a\n* b', '- a\n- b'],
        ['emphasis markers', '_it_ and __bold__', '*it* and **bold**'],
        ['setext vs ATX heading', 'Title\n=====', '# Title'],
        [
            'reference vs inline link',
            'see [docs][1]\n\n[1]: https://x.com "T"',
            'see [docs](https://x.com "T")',
        ],
        ['a soft break kept as typed', 'one\ntwo', 'one\ntwo'],
        ['spaces around a soft break', 'one \n  two', 'one\ntwo'],
        ['trailing spaces and blank lines', 'a   \n\n\n\nb', 'a\n\nb'],
        ['tight vs loose list', '- a\n\n- b', '- a\n- b'],
        ['escaped vs plain text', 'a \\* b &lt; c', 'a * b < c'],
        ['indented vs fenced code', '    const x = 1;', '```\nconst x = 1;\n```'],
        ['two-space vs backslash hard break', 'a  \nb', 'a\\\nb'],
        [
            'a padded vs a plain table',
            '|a  |b|\n|:--|-:|\n|1  |2|',
            '| a | b |\n| :--- | ---: |\n| 1 | 2 |',
        ],
        [
            'a short table row vs its empty cells',
            '| a | b |\n|---|---|\n| 1 |',
            '| a | b |\n| --- | --- |\n| 1 |  |',
        ],
        ['a long table row vs its shown cells', '| a |\n|---|\n| 1 | 2 |', '| a |\n| --- |\n| 1 |'],
    ])('treats %s as the same', (_name, original, rewritten) => {
        expect(rendersTheSame(original, rewritten, 'document')).toBe(true);
    });

    it.each([
        ['a table flattened to text', '| a | b |\n|---|---|\n| 1 | 2 |', 'ab12'],
        ['a table column alignment', '| a |\n|:-:|\n| 1 |', '| a |\n| --- |\n| 1 |'],
        ['a table cell', '| a | b |\n|---|---|\n| 1 | 2 |', '| a | b |\n|---|---|\n| 1 | 3 |'],
        ['an image dropped', 'x ![alt](https://x.com/a.png)', 'x'],
        ['raw HTML escaped', 'a <b>bold</b>', 'a &lt;b&gt;bold&lt;/b&gt;'],
        ['a task list escaped', '- [ ] todo', '- \\[ \\] todo'],
        ['a footnote rewritten', 'x[^1]\n\n[^1]: note', 'x[^1](note)'],
        ['a heading level', '## a', '### a'],
        ['a code language', '```ts\nx\n```', '```js\nx\n```'],
        ['a link target', '[a](https://x.com)', '[a](https://y.com)'],
        ['an ordered list start', '3. a', '1. a'],
        ['a hard break lost', 'a\\\nb', 'a b'],
        ['a soft break joined into a space', 'one\ntwo', 'one two'],
        ['a soft break joined into nothing', 'one\ntwo', 'onetwo'],
        ['a soft break turned into a hard break', 'one\ntwo', 'one\\\ntwo'],
        ['a soft break inside emphasis joined', '*one\ntwo*', '*one two*'],
        ['text changed', 'hello', 'help'],
    ])('detects %s', (_name, original, rewritten) => {
        expect(rendersTheSame(original, rewritten, 'document')).toBe(false);
    });
});

describe('restoreAngleBrackets', () => {
    it.each([
        ['lines', 'a &lt; b and c &gt; d', 'a < b and c > d'],
        ['lines', 'keep &lt;b&gt; as text', 'keep &lt;b> as text'],
        ['lines', 'code `&lt;` stays', 'code `&lt;` stays'],
        ['lines', 'x &lt; 1\ny &gt; 2', 'x < 1\ny > 2'],
        ['inline', 'A -&gt; B, p95 &lt; 200', 'A -> B, p95 < 200'],
        ['inline', '&gt; not a quote', '&gt; not a quote'],
        ['inline', 'see [a &lt; b](https://x.com)', 'see [a < b](https://x.com)'],
        [
            'lines',
            'x &lt;/script&gt; &lt;img src=x onerror=alert(1)&gt;',
            'x &lt;/script> &lt;img src=x onerror=alert(1)>',
        ],
        // `<http://x.com>` would be an autolink: the escaped form is kept.
        ['inline', 'see &lt;http://x.com&gt;', 'see &lt;http://x.com&gt;'],
    ] as const)('%s: %j becomes %j', (variant, markdown, expected) => {
        const out = restoreAngleBrackets(markdown, variant);
        expect(out).toBe(expected);
        expect(rendersTheSame(markdown, out, variant)).toBe(true);
    });
});

describe('rendersTheSame (lines)', () => {
    it('compares criterion by criterion, ignoring blank lines', () => {
        expect(rendersTheSame('a\n\n  b  \n', 'a\nb', 'lines')).toBe(true);
        expect(rendersTheSame('a\nb', 'a b', 'lines')).toBe(false);
        expect(rendersTheSame('a\nb', 'b\na', 'lines')).toBe(false);
    });

    it('reads a criterion as inline Markdown, like the Goal page does', () => {
        // Inline only: a list marker or a heading mark is text, escaped or not.
        expect(rendersTheSame('1. Ship it', '1\\. Ship it', 'lines')).toBe(true);
        expect(rendersTheSame('- dashed', '\\- dashed', 'lines')).toBe(true);
        expect(rendersTheSame('**bold** one', '__bold__ one', 'lines')).toBe(true);
        expect(rendersTheSame('**bold** one', 'bold one', 'lines')).toBe(false);
    });
});

describe('markdownLines', () => {
    it('splits like parseDodLines: trimmed, blank lines dropped, CRLF or LF', () => {
        expect(markdownLines(' a \r\n\r\n b\n\n')).toEqual(['a', 'b']);
    });
});

describe('isParseableMarkdown', () => {
    it('accepts ordinary text and refuses what the renderer refuses to parse', () => {
        expect(isParseableMarkdown('# ok\n\n- a', 'document')).toBe(true);
        expect(isParseableMarkdown('- '.repeat(2000), 'document')).toBe(false);
        expect(isParseableMarkdown('x'.repeat(40 * 1024), 'document')).toBe(false);
        expect(isParseableMarkdown(`ok\n${'x'.repeat(2000)}`, 'lines')).toBe(false);
    });
});
