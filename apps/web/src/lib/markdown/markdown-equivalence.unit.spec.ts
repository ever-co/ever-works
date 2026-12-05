import { describe, expect, it } from 'vitest';
import { isParseableMarkdown, markdownLines, rendersTheSame } from './markdown-equivalence';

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
        ['a soft break vs a space', 'one\ntwo', 'one two'],
        ['trailing spaces and blank lines', 'a   \n\n\n\nb', 'a\n\nb'],
        ['tight vs loose list', '- a\n\n- b', '- a\n- b'],
        ['escaped vs plain text', 'a \\* b &lt; c', 'a * b < c'],
        ['indented vs fenced code', '    const x = 1;', '```\nconst x = 1;\n```'],
        ['two-space vs backslash hard break', 'a  \nb', 'a\\\nb'],
    ])('treats %s as the same', (_name, original, rewritten) => {
        expect(rendersTheSame(original, rewritten, 'document')).toBe(true);
    });

    it.each([
        ['a table flattened to text', '| a | b |\n|---|---|\n| 1 | 2 |', 'ab12'],
        ['an image dropped', 'x ![alt](https://x.com/a.png)', 'x'],
        ['raw HTML escaped', 'a <b>bold</b>', 'a &lt;b&gt;bold&lt;/b&gt;'],
        ['a task list escaped', '- [ ] todo', '- \\[ \\] todo'],
        ['a footnote rewritten', 'x[^1]\n\n[^1]: note', 'x[^1](note)'],
        ['a heading level', '## a', '### a'],
        ['a code language', '```ts\nx\n```', '```js\nx\n```'],
        ['a link target', '[a](https://x.com)', '[a](https://y.com)'],
        ['an ordered list start', '3. a', '1. a'],
        ['a hard break lost', 'a\\\nb', 'a b'],
        ['text changed', 'hello', 'help'],
    ])('detects %s', (_name, original, rewritten) => {
        expect(rendersTheSame(original, rewritten, 'document')).toBe(false);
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
