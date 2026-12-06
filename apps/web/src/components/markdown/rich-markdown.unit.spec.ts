// A REAL headless Tiptap editor (no mocks): the Markdown that goes into the
// rich editor must come back out meaning the same, and what it cannot keep
// must be refused before it is ever loaded.

import { afterEach, describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/react';
import { parseDodLines } from '@/components/goals/goal-form-payload';
import {
    canonicalMarkdown,
    rendersTheSame,
    type MarkdownFieldVariant,
} from '@/lib/markdown/markdown-equivalence';
import {
    loadRichContent,
    readEditorMarkdown,
    richMarkdownExtensions,
    unescapeLineStart,
} from './rich-markdown';

const editors: Editor[] = [];

afterEach(() => {
    while (editors.length) editors.pop()?.destroy();
});

/** Load a value the way the field does, and read it back. */
function open(value: string, variant: MarkdownFieldVariant = 'document'): Editor {
    const loaded = loadRichContent(value, variant);
    if (!loaded.ok) throw new Error(`not loadable: ${loaded.reason}`);
    const editor = new Editor({
        extensions: richMarkdownExtensions({ variant }),
        content: loaded.doc,
    });
    editors.push(editor);
    return editor;
}

function roundTrip(value: string, variant: MarkdownFieldVariant = 'document'): string {
    return readEditorMarkdown(open(value, variant), variant);
}

const DOCUMENTS = [
    '# Launch plan\n\nShip **v2** with _care_, `code`, ~~old~~ and a [link](https://ever.works "Ever").',
    '## Steps\n\n1. one\n2. two\n   - nested\n   - more\n3. three\n\n> A quote\n> over two lines',
    '```ts\nconst answer: number = 42;\n```\n\nAfter the code.\n\n---\n\nEnd.',
    '* star bullets\n* second\n\nSetext\n======\n\nref [docs][1]\n\n[1]: https://docs.ever.works',
    'line one\nline two (a soft break)\n\nhard  \nbreak and a\\\nbackslash break',
    'Emoji 🚀, ampersand &, a lone < sign, 1. not a list start, snake_case_name and a * star',
    '3. starts at three\n4. four\n\n##### Small heading\n\n<https://auto.link>',
];

describe('loadRichContent + readEditorMarkdown (document)', () => {
    it.each(DOCUMENTS)('keeps what %j renders as', (markdown) => {
        const out = roundTrip(markdown);
        expect(rendersTheSame(markdown, out, 'document')).toBe(true);
    });

    it.each(DOCUMENTS)('is stable: a second pass writes the same text (%j)', (markdown) => {
        const once = roundTrip(markdown);
        expect(roundTrip(once)).toBe(once);
    });

    it('normalizes harmlessly: dash bullets, star emphasis, ATX headings', () => {
        expect(roundTrip('* a\n* b\n\n_it_\n\nT\n=')).toBe('- a\n- b\n\n*it*\n\n# T');
    });

    it.each([
        ['an image', 'Look: ![diagram](https://x.com/d.png)'],
        ['a task list', '- [ ] todo\n- [x] done'],
        ['a footnote', 'Claim[^1]\n\n[^1]: Source'],
        ['inline HTML', 'Press <kbd>Ctrl</kbd>'],
        ['an HTML block', '<details>\n<summary>More</summary>\n\nHidden\n</details>'],
        ['an HTML comment', '<!-- keep me -->\nText'],
    ])('refuses %s (it would be lost)', (_name, markdown) => {
        expect(loadRichContent(markdown, 'document')).toEqual({ ok: false, reason: 'unsupported' });
    });

    it('refuses what is too deep or too long to parse safely', () => {
        expect(loadRichContent('- '.repeat(2000), 'document')).toEqual({
            ok: false,
            reason: 'complex',
        });
    });

    it('opens an empty value', () => {
        expect(loadRichContent('', 'document').ok).toBe(true);
        expect(roundTrip('')).toBe('');
    });

    it('writes an edit back as Markdown', () => {
        const editor = open('Intro');
        editor.commands.setTextSelection(editor.state.doc.content.size - 1);
        editor.commands.insertContent([
            { type: 'text', text: ' and ' },
            { type: 'text', text: 'bold', marks: [{ type: 'bold' }] },
        ]);
        editor.commands.enter();
        editor.commands.toggleBulletList();
        editor.commands.insertContent('item');
        expect(readEditorMarkdown(editor, 'document')).toBe('Intro and **bold**\n\n- item');
    });
});

describe('soft line breaks (document)', () => {
    const VALUE =
        'First line\nsecond line of one paragraph\n\nSecond paragraph, one line\n\nThird\nwith *emphasis*\nand a [link](https://ever.works)\n\n- item one\n  continues here\n- item two\n\n> quoted\n> twice';

    /** Type `text` at the end of the first paragraph, the way a user edit lands. */
    function typeAtEndOfFirstParagraph(editor: Editor, text: string) {
        const end = editor.state.doc.firstChild!.nodeSize - 1;
        editor.view.dispatch(editor.state.tr.insertText(text, end));
    }

    it('writes an untouched value back byte for byte', () => {
        expect(roundTrip(VALUE)).toBe(VALUE);
    });

    it('keeps every other paragraph byte for byte when one is edited', () => {
        const editor = open(VALUE);
        typeAtEndOfFirstParagraph(editor, '!');
        expect(readEditorMarkdown(editor, 'document')).toBe(
            VALUE.replace('one paragraph', 'one paragraph!'),
        );
    });

    it('keeps the soft break inside the paragraph that is edited', () => {
        const editor = open('Alpha\nbeta');
        typeAtEndOfFirstParagraph(editor, ' gamma');
        expect(readEditorMarkdown(editor, 'document')).toBe('Alpha\nbeta gamma');
        const edited = open('Alpha\nbeta');
        edited.commands.setTextSelection(3);
        edited.commands.insertContent('X');
        expect(readEditorMarkdown(edited, 'document')).toBe('AlXpha\nbeta');
    });

    it('is not a hard break: nothing is added to the line', () => {
        const out = roundTrip('one\ntwo');
        expect(out).toBe('one\ntwo');
        expect(out).not.toMatch(/\\\n| {2}\n/);
    });

    it('keeps a soft break inside and next to emphasis, links and code', () => {
        const value = '*one\ntwo* and `code`\n**bold**\n[a](https://ever.works)\nend';
        expect(roundTrip(value)).toBe(value);
    });

    it('leaves a hard break as the editor writes it', () => {
        expect(rendersTheSame('a  \nb\nc', roundTrip('a  \nb\nc'), 'document')).toBe(true);
    });

    it('is the guard that refuses a rewrite which would join lines', () => {
        expect(rendersTheSame('one\ntwo', 'one two', 'document')).toBe(false);
    });

    it.each([
        ['emphasis', 'Some *across\nlines* end', 'Some *across\nlines* end!'],
        ['bold', '**bold\nbold2** end', '**bold\nbold2** end!'],
        ['strike', '~~strike\nx~~ end', '~~strike\nx~~ end!'],
        ['two breaks', '*a\nb\nc* end', '*a\nb\nc* end!'],
        ['emphasis to the end', 'x *one\ntwo*', 'x *one\ntwo!*'],
    ])('keeps %s across a soft break when its paragraph is edited', (_name, value, edited) => {
        const editor = open(value);
        typeAtEndOfFirstParagraph(editor, '!');
        expect(readEditorMarkdown(editor, 'document')).toBe(edited);
    });

    it.each([
        ['the whole paragraph', 'one\ntwo three', [1, 14], '**one\ntwo three**'],
        ['a line and the break after it', 'one\ntwo', [1, 5], '**one**\ntwo'],
        ['the break and the line after it', 'one\ntwo', [4, 8], 'one\n**two**'],
        ['the break alone', 'one\ntwo', [4, 5], 'one\ntwo'],
    ] as const)('bolds %s without a stray `**`', (_name, value, [from, to], bolded) => {
        const editor = open(value);
        editor.commands.setTextSelection({ from, to });
        editor.commands.toggleBold();
        expect(readEditorMarkdown(editor, 'document')).toBe(bolded);
    });

    it('leaves no stray backslash when a hard break is added right before a soft break', () => {
        const editor = open('one\ntwo');
        editor.commands.setTextSelection(4);
        editor.commands.setHardBreak();
        expect(readEditorMarkdown(editor, 'document')).toBe('one\\\ntwo');
    });

    it('writes a soft break in a heading as a space (a heading is one line)', () => {
        const editor = open('Title line\nmore text\n\nnext');
        editor.commands.setTextSelection(3);
        editor.commands.toggleHeading({ level: 2 });
        expect(readEditorMarkdown(editor, 'document')).toBe('## Title line more text\n\nnext');
    });

    it('writes nothing for a soft break an edit leaves at the edge of a paragraph', () => {
        const leading = open('one\ntwo');
        leading.view.dispatch(leading.state.tr.delete(1, 4));
        expect(readEditorMarkdown(leading, 'document')).toBe('two');
        const trailing = open('last\ntail');
        trailing.view.dispatch(trailing.state.tr.delete(6, 10));
        expect(readEditorMarkdown(trailing, 'document')).toBe('last');
        const split = open('one\ntwo');
        split.commands.setTextSelection(4);
        split.commands.enter();
        expect(readEditorMarkdown(split, 'document')).toBe('one\n\ntwo');
    });

    it('writes two soft breaks left side by side as one, keeping the paragraph whole', () => {
        const editor = open('one\ntwo\nthree');
        // Delete `two`: its two soft breaks are left side by side, an empty line.
        editor.view.dispatch(editor.state.tr.delete(5, 8));
        const out = readEditorMarkdown(editor, 'document');
        expect(out).toBe('one\nthree');
        // Read back, it is the same paragraph, without the empty line (a
        // paragraph has none in Markdown; the page shows a soft break as a
        // space, so one or two show the same).
        editor.view.dispatch(editor.state.tr.delete(4, 5));
        expect(open(out).getJSON()).toEqual(editor.getJSON());
        expect(readEditorMarkdown(open(out), 'document')).toBe(out);
        // At the end of the paragraph, nothing; after a hard break, the hard break alone.
        const trailing = open('one\ntwo\nthree');
        trailing.view.dispatch(trailing.state.tr.delete(9, 14).delete(5, 8));
        expect(readEditorMarkdown(trailing, 'document')).toBe('one');
        const hard = open('one\ntwo\nthree');
        hard.view.dispatch(hard.state.tr.delete(5, 8));
        hard.commands.setTextSelection(4);
        hard.commands.setHardBreak();
        expect(readEditorMarkdown(hard, 'document')).toBe('one\\\nthree');
    });

    /**
     * Retype the text right after the `nth` soft break (or `breakNode`) to the
     * next node, keeping its marks.
     */
    function retypeAfterSoftBreak(editor: Editor, text: string, nth = 0, breakNode = 'softBreak') {
        const breaks: number[] = [];
        editor.state.doc.descendants((node, pos) => {
            if (node.type.name === breakNode) breaks.push(pos + 1);
        });
        const from = breaks[nth];
        const after = editor.state.doc.resolve(from).nodeAfter!;
        editor.view.dispatch(editor.state.tr.insertText(text, from, from + after.nodeSize));
    }

    it.each([
        ['a heading', 'a | b\nline', '# two', 'a | b\n\\# two'],
        ['a bullet', 'a | b\nline', '- two', 'a | b\n\\- two'],
        ['a plus bullet', 'a | b\nline', '+ two', 'a | b\n\\+ two'],
        ['an ordered item', 'a | b\nline', '1. two', 'a | b\n1\\. two'],
        ['an ordered item written 1)', 'a | b\nline', '1) two', 'a | b\n1\\) two'],
        ['a setext underline (-)', 'a | b\nline', '---', 'a | b\n\\---'],
        ['a setext underline (=)', 'a | b\nline', '===', 'a | b\n\\==='],
        ['a table delimiter row', 'a | b\nline', '| --- | --- |', 'a | b\n\\| --- | --- |'],
        ['a block start behind spaces', 'a | b\nline', '  + two', 'a | b\n  \\+ two'],
        ['a heading in a quote', '> a\n> line', '# two', '> a\n> \\# two'],
        ['a bullet in a list item', '- a\n  line', '- two', '- a\n  \\- two'],
        ['a heading inside emphasis', '*a\nline* end', '# two', '*a\n\\# two* end'],
    ])(
        'escapes %s typed at the start of a line a soft break began',
        (_name, value, typed, written) => {
            const editor = open(value);
            retypeAfterSoftBreak(editor, typed);
            const out = readEditorMarkdown(editor, 'document');
            expect(out).toBe(written);
            // Read back, it is the same paragraph, as typed (minus leading spaces,
            // which Markdown drops at the start of any line).
            const typedDoc = open(value);
            retypeAfterSoftBreak(typedDoc, typed.trimStart());
            expect(open(out).getJSON()).toEqual(typedDoc.getJSON());
        },
    );

    it.each([
        ['a heading', 'a | b\\\nline', '# two', 'a | b\\\n\\# two'],
        ['a bullet', 'a | b\\\nline', '- two', 'a | b\\\n\\- two'],
        ['a plus bullet', 'a | b\\\nline', '+ two', 'a | b\\\n\\+ two'],
        ['an ordered item', 'a | b\\\nline', '1. two', 'a | b\\\n1\\. two'],
        ['an ordered item written 1)', 'a | b\\\nline', '1) two', 'a | b\\\n1\\) two'],
        ['a setext underline (-)', 'a | b\\\nline', '---', 'a | b\\\n\\---'],
        ['a setext underline (=)', 'a | b\\\nline', '===', 'a | b\\\n\\==='],
        ['a table delimiter row', 'a | b\\\nline', '| --- | --- |', 'a | b\\\n\\| --- | --- |'],
        ['a heading in a quote', '> a\\\n> line', '# two', '> a\\\n> \\# two'],
        ['a bullet in a list item', '- a\\\n  line', '- two', '- a\\\n  \\- two'],
    ])(
        'escapes %s typed at the start of a line a hard break began',
        (_name, value, typed, written) => {
            const editor = open(value);
            retypeAfterSoftBreak(editor, typed, 0, 'hardBreak');
            const out = readEditorMarkdown(editor, 'document');
            expect(out).toBe(written);
            // Read back, it is the same document: the hard break, then the line as typed.
            expect(open(out).getJSON()).toEqual(editor.getJSON());
        },
    );

    it('escapes a block start after a soft break that follows a hard break', () => {
        const editor = open('one\ntwo\nthree');
        editor.commands.setTextSelection(4);
        editor.commands.setHardBreak();
        retypeAfterSoftBreak(editor, '# two');
        const out = readEditorMarkdown(editor, 'document');
        expect(out).toBe('one\\\n\\# two\nthree');
        expect(JSON.stringify(canonicalMarkdown(out))).not.toContain('"heading"');
        expect(readEditorMarkdown(open(out), 'document')).toBe(out);
    });

    it.each([
        ['as many cells as the line above', 'a | b\nline', '|---|:--:|', 'a | b\n\\|---|:--:|'],
        ['a row led by a dash', 'a | b\nline', '-|-', 'a | b\n\\-|-'],
        ['as many cells, in a quote', '> a | b\n> line', '| - | - |', '> a | b\n> \\| - | - |'],
        ['as many cells, in a list item', '- a | b\n  line', '| - | - |', '- a | b\n  \\| - | - |'],
        // micromark (the page) needs no `|` in the header line, markdown-it does.
        ['one cell under a line without a pipe', 'one\nline', ':--', 'one\n\\:--'],
        // A pipe after `\\` divides for micromark, is text for markdown-it: both counts.
        [
            'the page’s count of an escaped backslash',
            'a \\\\| b\nline',
            '| - | - |',
            'a \\\\| b\n\\| - | - |',
        ],
        [
            'the editor’s count of an escaped backslash',
            'a \\\\| b\nline',
            '| - |',
            'a \\\\| b\n\\| - |',
        ],
    ])(
        'escapes a delimiter-like line with %s (it would make the line above a table header)',
        (_name, value, typed, written) => {
            const editor = open(value);
            retypeAfterSoftBreak(editor, typed);
            const out = readEditorMarkdown(editor, 'document');
            expect(out).toBe(written);
            expect(JSON.stringify(canonicalMarkdown(out))).not.toContain('"table"');
            expect(open(out).getJSON()).toEqual(editor.getJSON());
        },
    );

    it.each([
        ['fewer cells than the line above', 'a | b\nline', '| --- |', 'a | b\n| --- |'],
        ['more cells than the line above', 'one\nline', '| --- | --- |', 'one\n| --- | --- |'],
        ['fewer cells, in a quote', '> a | b\n> line', '| - |', '> a | b\n> | - |'],
        ['fewer cells, in a list item', '- a | b\n  line', '| - |', '- a | b\n  | - |'],
        ['a colon row under two cells', 'a | b\nline', ':--', 'a | b\n:--'],
        ['a row led by a dash, under two cells', 'a | b\nline', '-|-|-', 'a | b\n-|-|-'],
        [
            'the counts of an escaped backslash',
            'a \\\\| b\nline',
            '| - | - | - |',
            'a \\\\| b\n| - | - | - |',
        ],
        ['formatting after it', 'a | b\nline **x**', '| - | - |', 'a | b\n| - | - |**x**'],
    ])(
        'writes a delimiter-like line with %s as typed (it makes no table)',
        (_name, value, typed, written) => {
            const editor = open(value);
            retypeAfterSoftBreak(editor, typed);
            const out = readEditorMarkdown(editor, 'document');
            expect(out).toBe(written);
            expect(JSON.stringify(canonicalMarkdown(out))).not.toContain('"table"');
            expect(open(out).getJSON()).toEqual(editor.getJSON());
        },
    );

    it('escapes only a line that would start a block', () => {
        // A line opened by a delimiter, and lines a continuation cannot start a
        // block with, are written as they were.
        const editor = open('a\nline\n**bold**\n-5 degrees\n2. two\n--x');
        retypeAfterSoftBreak(editor, '# two');
        retypeAfterSoftBreak(editor, '# three', 1);
        const out = readEditorMarkdown(editor, 'document');
        expect(out).toBe('a\n\\# two\n**# three**\n-5 degrees\n2. two\n--x');
        expect(open(out).getJSON()).toEqual(editor.getJSON());
    });

    it('keeps a soft break as a line of the code block its paragraph becomes', () => {
        const editor = open('one\ntwo\nthree\n\nnext');
        editor.commands.setTextSelection(2);
        editor.commands.toggleCodeBlock();
        expect(editor.state.doc.firstChild?.type.name).toBe('codeBlock');
        expect(editor.state.doc.firstChild?.textContent).toBe('one\ntwo\nthree');
        expect(readEditorMarkdown(editor, 'document')).toBe('```\none\ntwo\nthree\n```\n\nnext');
        // One undo step takes the change back, and a redo writes each line once.
        editor.commands.undo();
        expect(readEditorMarkdown(editor, 'document')).toBe('one\ntwo\nthree\n\nnext');
        editor.commands.redo();
        expect(editor.state.doc.firstChild?.textContent).toBe('one\ntwo\nthree');
    });

    it('turns a code block back into the lines of the paragraph it was, not hard breaks', () => {
        const value = 'one\ntwo\nthree\n\nnext';
        const editor = open(value);
        const paragraph = editor.getJSON();
        editor.commands.setTextSelection(2);
        editor.commands.toggleCodeBlock();
        expect(readEditorMarkdown(editor, 'document')).toBe('```\none\ntwo\nthree\n```\n\nnext');
        editor.commands.toggleCodeBlock();
        expect(editor.getJSON()).toEqual(paragraph);
        const out = readEditorMarkdown(editor, 'document');
        expect(out).toBe(value);
        expect(open(out).getJSON()).toEqual(paragraph);
    });

    it('turns a code block read from the value into a paragraph of its lines, or a one-line heading', () => {
        const editor = open('```\nalpha\nbeta\n```');
        editor.commands.setTextSelection(2);
        editor.commands.toggleCodeBlock();
        const out = readEditorMarkdown(editor, 'document');
        expect(out).toBe('alpha\nbeta');
        expect(open(out).getJSON()).toEqual(editor.getJSON());
        // One undo step takes it back to the code block, and a redo to the lines.
        editor.commands.undo();
        expect(readEditorMarkdown(editor, 'document')).toBe('```\nalpha\nbeta\n```');
        editor.commands.redo();
        expect(readEditorMarkdown(editor, 'document')).toBe('alpha\nbeta');
        const heading = open('```\nalpha\nbeta\n```');
        heading.commands.setTextSelection(2);
        heading.commands.toggleHeading({ level: 2 });
        expect(readEditorMarkdown(heading, 'document')).toBe('## alpha beta');
    });

    it('keeps a soft break as a line when its paragraph is joined into a code block', () => {
        const editor = open('```\ncode\n```\n\none\ntwo');
        const second = editor.state.doc.firstChild!.nodeSize + 1;
        editor.commands.setTextSelection(second);
        editor.commands.joinBackward();
        expect(editor.state.doc.childCount).toBe(1);
        expect(editor.state.doc.firstChild?.textContent).toBe('codeone\ntwo');
    });

    it('adds no line for a soft break right after a hard break (the page shows one)', () => {
        const editor = open('one\ntwo\nthree');
        editor.commands.setTextSelection(4);
        editor.commands.setHardBreak();
        expect(readEditorMarkdown(editor, 'document')).toBe('one\\\ntwo\nthree');
        editor.commands.toggleCodeBlock();
        expect(editor.state.doc.firstChild?.textContent).toBe('one\ntwo\nthree');
    });

    it('does not add the node to the one-line variants', () => {
        for (const variant of ['lines', 'inline'] as const) {
            const names = richMarkdownExtensions({ variant }).map((extension) => extension.name);
            expect(names).not.toContain('softBreak');
        }
        expect(richMarkdownExtensions({ variant: 'document' }).map((e) => e.name)).toContain(
            'softBreak',
        );
    });
});

/** Replace the whole document's text with `text`, typed as one paragraph. */
function typeInto(editor: Editor, text: string) {
    editor.view.dispatch(editor.state.tr.insertText(text, 1, editor.state.doc.content.size - 1));
}

/** The text of every block, as the editor holds it. */
function blockTexts(editor: Editor): string[] {
    const texts: string[] = [];
    editor.state.doc.forEach((node) => texts.push(node.textContent));
    return texts;
}

describe('<, > and & (document)', () => {
    it('writes a typed < and > as they are, but keeps a tag-like < escaped', () => {
        const editor = open('');
        typeInto(editor, 'p95 < 200 ms, x > y, A -> B, keep <b> as text');
        expect(readEditorMarkdown(editor, 'document')).toBe(
            'p95 < 200 ms, x > y, A -> B, keep &lt;b> as text',
        );
    });

    it('an edit to one paragraph leaves a < or > in the others as written', () => {
        const value =
            'Latency < 200 ms\n\nA -> B mapping\nand x > y\n\n- item < 3\n\n`a<b` stays code\n\nDocs updated';
        const editor = open(value);
        editor.view.dispatch(editor.state.tr.insertText(' now', editor.state.doc.content.size - 1));
        expect(readEditorMarkdown(editor, 'document')).toBe(`${value} now`);
    });

    it('turns the entities an earlier save wrote back into the characters', () => {
        const editor = open('a &lt; b\n\nc &gt; d');
        editor.view.dispatch(editor.state.tr.insertText('!', editor.state.doc.content.size - 1));
        expect(readEditorMarkdown(editor, 'document')).toBe('a < b\n\nc > d!');
    });

    it.each([
        ['an entity', 'write &lt; for <', 'write &amp;lt; for <'],
        ['&amp;', 'R&amp;D', 'R&amp;amp;D'],
        ['a decimal reference', 'char &#60; here', 'char &amp;#60; here'],
        ['a hex reference', 'char &#x3C; here', 'char &amp;#x3C; here'],
    ])('keeps %s typed as text as it was typed', (_name, typed, written) => {
        const editor = open('');
        typeInto(editor, typed);
        const out = readEditorMarkdown(editor, 'document');
        expect(out).toBe(written);
        expect(blockTexts(open(out))).toEqual([typed]);
    });

    it('leaves a & that starts no character reference as it is', () => {
        const editor = open('');
        typeInto(editor, 'AT&T, Q&A, a & b, &&, &nbsp');
        expect(readEditorMarkdown(editor, 'document')).toBe('AT&T, Q&A, a & b, &&, &nbsp');
    });

    it.each([
        ['a tag', 'x <span> y'],
        ['a closing tag', 'x </span> y'],
        ['a comment', 'x <!-- c --> y'],
        ['a processing instruction', 'x <?php ?> y'],
        ['a URI autolink', 'x <https://ever.works> y'],
        ['an e-mail autolink', 'x <1.team@ever.works> y'],
    ])('keeps a < that would open %s escaped, and reads it back as typed', (_name, typed) => {
        const editor = open('');
        typeInto(editor, typed);
        const out = readEditorMarkdown(editor, 'document');
        expect(out).toBe(typed.replace('<', '&lt;'));
        expect(blockTexts(open(out))).toEqual([typed]);
    });

    it('keeps a < escaped at the end of a text a formatted one follows', () => {
        const editor = open('');
        editor.commands.insertContent([
            { type: 'text', text: 'x <' },
            { type: 'text', text: 'b', marks: [{ type: 'bold' }] },
            { type: 'text', text: '> y <' },
        ]);
        const out = readEditorMarkdown(editor, 'document');
        expect(out).toBe('x &lt;**b**> y <');
        expect(open(out).getJSON()).toEqual(editor.getJSON());
    });

    it.each([
        ['the start of a paragraph', '> not a quote'],
        ['the start of a paragraph, behind spaces', '  > not a quote'],
    ])('keeps a > at %s from starting a quote', (_name, typed) => {
        const editor = open('');
        typeInto(editor, typed);
        const out = readEditorMarkdown(editor, 'document');
        const reopened = open(out);
        expect(reopened.state.doc.firstChild?.type.name).toBe('paragraph');
        expect(blockTexts(reopened)).toEqual([typed.trimStart()]);
    });

    it('keeps a > typed after a hard break from starting a quote', () => {
        const editor = open('one');
        editor.commands.setTextSelection(editor.state.doc.content.size - 1);
        editor.commands.setHardBreak();
        // Typed as text (`insertContent` would read a string as Markdown).
        editor.view.dispatch(editor.state.tr.insertText('> two'));
        const out = readEditorMarkdown(editor, 'document');
        expect(out).toBe('one\\\n&gt; two');
        expect(open(out).getJSON()).toEqual(editor.getJSON());
    });

    it('keeps a > typed at the start of a line a soft break began from starting a quote', () => {
        const editor = open('one\nline');
        const at = editor.state.doc.firstChild!.nodeSize - 1 - 'line'.length;
        editor.view.dispatch(editor.state.tr.insertText('> two', at, at + 'line'.length));
        const out = readEditorMarkdown(editor, 'document');
        expect(out).toBe('one\n&gt; two');
        expect(open(out).getJSON()).toEqual(editor.getJSON());
    });
});

describe('links (document)', () => {
    it('writes a link whose text is its address as [address](address), never <address>', () => {
        // An `<address>` autolink is not MDX (the directory site compiles item
        // bodies as MDX), and its address cannot hold an escape.
        const editor = open('See');
        editor.commands.setTextSelection(editor.state.doc.content.size - 1);
        editor.commands.insertContent([
            { type: 'text', text: ' ' },
            {
                type: 'text',
                text: 'https://ever.works',
                marks: [{ type: 'link', attrs: { href: 'https://ever.works' } }],
            },
        ]);
        expect(readEditorMarkdown(editor, 'document')).toBe(
            'See [https://ever.works](https://ever.works)',
        );
    });

    it.each([
        ['[url](url)', '[https://ever.works/~team/_x](https://ever.works/~team/_x)'],
        ['an autolink', '<https://ever.works/~team/_x>'],
    ])('opens %s with a ~ or _ in it and writes it back to the same address', (_name, value) => {
        const editor = open(`See ${value}`);
        // An edit before the link (typed at its end, text joins the link).
        editor.view.dispatch(editor.state.tr.insertText('Now ', 1));
        const out = readEditorMarkdown(editor, 'document');
        expect(out).toBe('Now See [https://ever.works/\\~team/\\_x](https://ever.works/~team/_x)');
        expect(rendersTheSame(`Now See ${value}`, out, 'document')).toBe(true);
    });
});

describe('tables (document)', () => {
    /** The end of the text of the first cell that shows `text`. */
    function endOfCell(editor: Editor, text: string): number {
        let at = -1;
        editor.state.doc.descendants((node, pos) => {
            if (at >= 0) return false;
            if (/^table(Cell|Header)$/.test(node.type.name) && node.textContent === text) {
                // Inside the cell, inside its paragraph, after the text.
                at = pos + node.nodeSize - 2;
                return false;
            }
            return true;
        });
        if (at < 0) throw new Error(`no cell ${JSON.stringify(text)}`);
        return at;
    }

    function typeInCell(editor: Editor, cell: string, text: string) {
        editor.view.dispatch(editor.state.tr.insertText(text, endOfCell(editor, cell)));
    }

    /** The cells' text, row by row, as the page would render `markdown`'s first table. */
    function renderedCells(markdown: string): string[][] {
        const root = canonicalMarkdown(markdown) as unknown as {
            children: {
                type: string;
                children: { children: { children: { value?: string }[] }[] }[];
            }[];
        };
        const table = root.children.find((node) => node.type === 'table');
        if (!table) throw new Error(`no table in ${JSON.stringify(markdown)}`);
        const text = (node: { value?: string; children?: unknown[] }): string =>
            node.value ?? (node.children ?? []).map((child) => text(child as typeof node)).join('');
        return table.children.map((row) => row.children.map((cell) => text(cell)));
    }

    const TABLES = [
        ['the editor writes', '| Name | Value |\n| --- | --- |\n| alpha | 1 |'],
        ['compact', '|Name|Value|\n|-|-|\n|alpha|1|'],
        ['without edge pipes', 'Name | Value\n--- | ---\nalpha | 1'],
        ['padded, aligned', '| Name   | Value |\n|:-------|------:|\n| alpha  |     1 |'],
        ['centered', '| a | b |\n|---|:-:|\n| 1 | 2 |'],
        ['with a short row', '| a | b |\n| - | - |\n| 1 |'],
        ['with empty cells', '|  | b |\n|---|---|\n| 1 |  |'],
        ['header only', '| a | b |\n| --- | --- |'],
        [
            'with inline Markdown',
            '| **Bold** | `a \\| b` | [link](https://ever.works) |\n|---|---|---|\n| x \\| y | ~~old~~ | 1. not a list |',
        ],
    ];

    it.each(TABLES)('opens a table (%s) and writes it back byte for byte', (_name, table) => {
        expect(loadRichContent(table, 'document').ok).toBe(true);
        expect(roundTrip(table)).toBe(table);
    });

    it('keeps a table byte for byte when another paragraph is edited', () => {
        const table = '| Name   | Value |\n|:-------|------:|\n| alpha  |     1 |';
        const editor = open(`Intro\n\n${table}\n\nOutro`);
        editor.view.dispatch(
            editor.state.tr.insertText('!', editor.state.doc.firstChild!.nodeSize - 1),
        );
        expect(readEditorMarkdown(editor, 'document')).toBe(`Intro!\n\n${table}\n\nOutro`);
    });

    it('writes an edited table back as a GFM table, alignment included', () => {
        const editor = open(
            'Intro\n\n| Name   | Value |\n|:-------|------:|\n| alpha  |     1 |\n\nOutro',
        );
        typeInCell(editor, 'alpha', ' beta');
        const out = readEditorMarkdown(editor, 'document');
        expect(out).toBe('Intro\n\n| Name | Value |\n| :--- | ---: |\n| alpha beta | 1 |\n\nOutro');
        expect(canonicalMarkdown(out)).toMatchObject({
            children: [
                { type: 'paragraph' },
                { type: 'table', align: ['left', 'right'] },
                { type: 'paragraph' },
            ],
        });
        // And the source again once the edit is undone.
        editor.commands.undo();
        expect(readEditorMarkdown(editor, 'document')).toBe(
            'Intro\n\n| Name   | Value |\n|:-------|------:|\n| alpha  |     1 |\n\nOutro',
        );
    });

    it('escapes a | typed in a cell, in text, code and a link alike', () => {
        const editor = open('| a | b |\n| - | - |\n| 1 | 2 |');
        typeInCell(editor, '1', ' | one \\| two');
        editor.commands.setTextSelection(endOfCell(editor, '2'));
        editor.commands.insertContent([
            { type: 'text', text: ' ' },
            { type: 'text', text: 'x|y', marks: [{ type: 'code' }] },
            { type: 'text', text: ' ' },
            {
                type: 'text',
                text: 'site',
                marks: [{ type: 'link', attrs: { href: 'https://x.com/?a|b' } }],
            },
        ]);
        const out = readEditorMarkdown(editor, 'document');
        expect(out).toBe(
            '| a | b |\n| --- | --- |\n| 1 \\| one \\\\\\| two | 2 `x\\|y` [site](https://x.com/?a\\|b) |',
        );
        expect(renderedCells(out)).toEqual([
            ['a', 'b'],
            ['1 | one \\| two', '2 x|y site'],
        ]);
        expect(JSON.stringify(canonicalMarkdown(out))).toContain('"url":"https://x.com/?a|b"');
        // Read back as typed (the link aside: `markdown-it` reads its address
        // as `?a%7Cb`, a link the guard does not take for the same one).
        const withoutLink = out.replace(' [site](https://x.com/?a\\|b)', '');
        expect(roundTrip(withoutLink)).toBe(withoutLink);
    });

    it('writes text that would start a block elsewhere as typed in a cell', () => {
        const editor = open('| a | b | c | d |\n| - | - | - | - |\n| w | x | y | z |');
        const typed = ['> quote', '# not a heading', '- not a list', '1. not a list'];
        ['w', 'x', 'y', 'z'].forEach((name, index) => {
            const end = endOfCell(editor, name);
            editor.view.dispatch(editor.state.tr.insertText(typed[index], end - 1, end));
        });
        const out = readEditorMarkdown(editor, 'document');
        expect(out).toBe(
            '| a | b | c | d |\n| --- | --- | --- | --- |\n| > quote | # not a heading | - not a list | 1. not a list |',
        );
        expect(renderedCells(out)[1]).toEqual(typed);
    });

    it('adds a row with Tab in the last cell, written as a GFM row', () => {
        const editor = open('| a | b |\n| - | - |\n| 1 | 2 |');
        editor.commands.setTextSelection(endOfCell(editor, '2'));
        editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
        editor.view.dispatch(editor.state.tr.insertText('3'));
        expect(readEditorMarkdown(editor, 'document')).toBe(
            '| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 |  |',
        );
    });

    describe('never writes a table Markdown cannot hold', () => {
        const TABLE = 'Intro\n\n| a | b |\n|---|---|\n| 1 | 2 |';

        function expectUnchanged(editor: Editor) {
            expect(readEditorMarkdown(editor, 'document')).toBe(TABLE);
        }

        it('refuses a merged cell', () => {
            const editor = open(TABLE);
            editor.commands.setTextSelection(endOfCell(editor, '1'));
            editor.commands.setCellAttribute('colspan', 2);
            expectUnchanged(editor);
        });

        it('refuses a line break in a cell, and Enter adds no block there', () => {
            const editor = open(TABLE);
            editor.commands.setTextSelection(endOfCell(editor, '1'));
            editor.commands.setHardBreak();
            editor.commands.enter();
            editor.commands.toggleBulletList();
            editor.commands.toggleHeading({ level: 2 });
            expectUnchanged(editor);
        });

        it.each([
            [
                'merged cells',
                [
                    {
                        type: 'tableRow',
                        content: [
                            { type: 'tableHeader', attrs: { colspan: 2 }, content: [p('h')] },
                        ],
                    },
                    { type: 'tableRow', content: [cell('tableCell', 'x'), cell('tableCell', 'y')] },
                ],
            ],
            [
                'a header cell in a body row',
                [
                    {
                        type: 'tableRow',
                        content: [cell('tableHeader', 'h'), cell('tableHeader', 'i')],
                    },
                    {
                        type: 'tableRow',
                        content: [cell('tableHeader', 'x'), cell('tableCell', 'y')],
                    },
                ],
            ],
            [
                'a body cell in the header row',
                [
                    {
                        type: 'tableRow',
                        content: [cell('tableCell', 'h'), cell('tableHeader', 'i')],
                    },
                    { type: 'tableRow', content: [cell('tableCell', 'x'), cell('tableCell', 'y')] },
                ],
            ],
        ])('refuses a pasted table with %s', (_name, rows) => {
            const editor = open(TABLE);
            editor.commands.setTextSelection(1);
            editor.commands.insertContent({ type: 'table', content: rows });
            expectUnchanged(editor);
        });

        it('opens as Markdown a value whose table it cannot hold', () => {
            expect(loadRichContent('| a |\n|---|\n| 1<br>2 |', 'document')).toEqual({
                ok: false,
                reason: 'unsupported',
            });
            expect(
                loadRichContent('<table><tr><td colspan="2">x</td></tr></table>', 'document'),
            ).toEqual({ ok: false, reason: 'unsupported' });
            // markdown-it reads `\\|` in a cell as an escaped pipe (code `x\|y`, which
            // a cell cannot write), the page as a backslash and a divider.
            expect(loadRichContent('| a |\n|---|\n| `x\\\\|y` |', 'document')).toEqual({
                ok: false,
                reason: 'unsupported',
            });
        });
    });

    it('keeps what a table in a list or a quote renders as', () => {
        for (const value of [
            '- item\n\n  | a | b |\n  |---|---|\n  | 1 | 2 |',
            '> | a | b |\n> |---|---|\n> | 1 | 2 |',
        ]) {
            const out = roundTrip(value);
            expect(rendersTheSame(value, out, 'document')).toBe(true);
            expect(roundTrip(out)).toBe(out);
        }
    });

    it('has no table in the one-line variants', () => {
        for (const variant of ['lines', 'inline'] as const) {
            const names = richMarkdownExtensions({ variant }).map((extension) => extension.name);
            expect(names).not.toContain('table');
        }
        expect(richMarkdownExtensions({ variant: 'document' }).map((e) => e.name)).toContain(
            'table',
        );
    });
});

function p(text: string) {
    return { type: 'paragraph', content: [{ type: 'text', text }] };
}

function cell(type: 'tableCell' | 'tableHeader', text: string) {
    return { type, content: [p(text)] };
}

describe('loadRichContent + readEditorMarkdown (lines)', () => {
    const CRITERIA =
        'Tests pass on **CI**\n\n`pnpm build` is green\n1. Numbered on purpose\n- dashed\n# hashed\nSee [spec](https://x.com/spec)';

    it('keeps every criterion, one per line, as the Goal form parses them', () => {
        const out = roundTrip(CRITERIA, 'lines');
        expect(rendersTheSame(CRITERIA, out, 'lines')).toBe(true);
        expect(parseDodLines(out).map((c) => c.text)).toEqual([
            'Tests pass on **CI**',
            '`pnpm build` is green',
            '1. Numbered on purpose',
            '- dashed',
            '# hashed',
            'See [spec](https://x.com/spec)',
        ]);
    });

    it('makes each criterion one paragraph (no lists or headings)', () => {
        const editor = open('1. a\n- b\n# c', 'lines');
        expect(editor.state.doc.childCount).toBe(3);
        editor.state.doc.forEach((node) => expect(node.type.name).toBe('paragraph'));
    });

    it('writes a new criterion when Enter is pressed', () => {
        const editor = open('first', 'lines');
        editor.commands.setTextSelection(editor.state.doc.content.size - 1);
        editor.commands.enter();
        editor.commands.insertContent('second');
        expect(readEditorMarkdown(editor, 'lines')).toBe('first\nsecond');
    });

    it('an edit to one criterion leaves a < or > in the others as written', () => {
        const editor = open(
            'Latency < 200 ms\nA -> B mapping\n`a<b` stays code\nDocs updated',
            'lines',
        );
        editor.view.dispatch(editor.state.tr.insertText(' now', editor.state.doc.content.size - 1));
        const out = readEditorMarkdown(editor, 'lines');
        expect(out).toBe('Latency < 200 ms\nA -> B mapping\n`a<b` stays code\nDocs updated now');
        expect(parseDodLines(out).map((c) => c.text)).toEqual(out.split('\n'));
    });

    it('writes a typed < and > as they are, but keeps a tag-like < escaped', () => {
        const editor = open('', 'lines');
        editor.view.dispatch(editor.state.tr.insertText('p95 < 200 ms, x > y, keep <b> as text'));
        expect(readEditorMarkdown(editor, 'lines')).toBe(
            'p95 < 200 ms, x > y, keep &lt;b> as text',
        );
    });

    it('keeps a character reference typed as text as it was typed', () => {
        const editor = open('', 'lines');
        typeInto(editor, 'write &lt;br&gt; for a break');
        const out = readEditorMarkdown(editor, 'lines');
        expect(out).toBe('write &amp;lt;br&amp;gt; for a break');
        expect(blockTexts(open(out, 'lines'))).toEqual(['write &lt;br&gt; for a break']);
    });

    it('writes a criterion that starts with > as it is (a criterion is never a quote)', () => {
        const editor = open('', 'lines');
        typeInto(editor, '> 99% uptime');
        expect(readEditorMarkdown(editor, 'lines')).toBe('> 99% uptime');
    });

    it('refuses an image in a criterion (the editor has none)', () => {
        expect(loadRichContent('![x](https://x.com/x.png) shown', 'lines').ok).toBe(false);
    });
});

describe('unescapeLineStart', () => {
    it('drops the block-start escapes a one-line criterion does not need', () => {
        expect(unescapeLineStart('1\\. a')).toBe('1. a');
        expect(unescapeLineStart('\\- a')).toBe('- a');
        expect(unescapeLineStart('\\+ a')).toBe('+ a');
        expect(unescapeLineStart('\\> a')).toBe('> a');
        expect(unescapeLineStart('\\## a')).toBe('## a');
        // `*` opens emphasis inline too: its escape stays.
        expect(unescapeLineStart('\\*a\\*')).toBe('\\*a\\*');
        expect(unescapeLineStart('a \\- b')).toBe('a \\- b');
    });
});

describe('loadRichContent + readEditorMarkdown (inline)', () => {
    it('keeps a one-line brief with its inline formatting, byte for byte', () => {
        const brief = 'A **curated** list of `tools`, ~~old~~ and [links](https://ever.works)';
        expect(roundTrip(brief, 'inline')).toBe(brief);
    });

    it('stays one paragraph: Enter adds none', () => {
        const editor = open('one', 'inline');
        editor.commands.setTextSelection(editor.state.doc.content.size - 1);
        editor.commands.enter();
        editor.commands.insertContent(' two');
        expect(editor.state.doc.childCount).toBe(1);
        expect(readEditorMarkdown(editor, 'inline')).toBe('one two');
    });

    it('writes a typed < and > as they are (the description is also the repository description)', () => {
        const editor = open('', 'inline');
        editor.view.dispatch(editor.state.tr.insertText('Tools for A -> B, p95 < 200 ms'));
        expect(readEditorMarkdown(editor, 'inline')).toBe('Tools for A -> B, p95 < 200 ms');
    });

    it('keeps a character reference typed as text as it was typed', () => {
        const editor = open('', 'inline');
        typeInto(editor, 'Use &lt; and &amp; in HTML');
        const out = readEditorMarkdown(editor, 'inline');
        expect(out).toBe('Use &amp;lt; and &amp;amp; in HTML');
        expect(blockTexts(open(out, 'inline'))).toEqual(['Use &lt; and &amp; in HTML']);
    });

    it('leaves a value with a line break to the Markdown editor (it would be joined)', () => {
        expect(loadRichContent('a\nb', 'inline')).toEqual({ ok: false, reason: 'unsupported' });
    });

    it('refuses what one line of inline formatting cannot show', () => {
        expect(loadRichContent('first\n\nsecond paragraph', 'inline').ok).toBe(false);
        expect(loadRichContent('# A heading', 'inline').ok).toBe(false);
    });
});

describe('emphasis Markdown cannot write', () => {
    /** Select the text `[from, to)` of the first block and toggle a mark on it. */
    function markRange(
        editor: Editor,
        from: number,
        to: number,
        mark: 'bold' | 'italic' | 'strike',
    ) {
        editor
            .chain()
            .setTextSelection({ from: from + 1, to: to + 1 })
            .toggleMark(mark)
            .run();
    }

    it('drops bold on a lone "." glued to a word (tiptap-markdown saved `celebrate.**`)', () => {
        const editor = open('Then celebrate.');
        markRange(editor, 14, 15, 'bold');
        expect(editor.state.doc.firstChild?.textContent).toBe('Then celebrate.');
        expect(readEditorMarkdown(editor, 'document')).toBe('Then celebrate.');
    });

    it.each(['italic', 'strike'] as const)('drops %s on punctuation glued to a word', (mark) => {
        const editor = open('word!');
        markRange(editor, 4, 5, mark);
        expect(readEditorMarkdown(editor, 'document')).toBe('word!');
    });

    it('keeps emphasis with a letter in it, and punctuation set apart by spaces', () => {
        const editor = open('a word and ! here');
        markRange(editor, 2, 6, 'bold');
        markRange(editor, 11, 12, 'bold');
        const out = readEditorMarkdown(editor, 'document');
        expect(out).toBe('a **word** and **!** here');
        expect(rendersTheSame(out, 'a **word** and **!** here', 'document')).toBe(true);
    });

    it('trims a broken run at its ends instead of dropping it', () => {
        // `**Ship it. Then (**maybe)` cannot close after "(": the "(" (and the
        // space before it) lose the bold, "Ship it. Then" keeps it.
        const editor = open('Ship it. Then (maybe) celebrate!');
        markRange(editor, 0, 15, 'bold');
        expect(readEditorMarkdown(editor, 'document')).toBe('**Ship it. Then** (maybe) celebrate!');
    });

    /** The words the page shows for a Markdown text (text and code, as rendered). */
    function renderedText(markdown: string): string {
        const walk = (node: { type: string; value?: unknown; children?: unknown[] }): string =>
            node.type === 'text' || node.type === 'inlineCode'
                ? String(node.value)
                : (node.children ?? [])
                      .map((child) => walk(child as { type: string; children?: unknown[] }))
                      .join('');
        return walk(canonicalMarkdown(markdown));
    }

    // Every range for bold; for the others, every short range and every range
    // touching an end (where the delimiters meet punctuation or the text edge).
    it.each([
        ['bold', 'Ship it. Then (maybe) celebrate!', true],
        ['italic', 'Ship it. Then (maybe) celebrate!', false],
        ['strike', 'Ship it. Then (maybe) celebrate!', false],
        ['bold', 'Run `pnpm build`, then see [docs](https://ever.works).', false],
    ] as const)('never leaves a stray delimiter, whatever is marked %s (%j)', (mark, text, all) => {
        const shown = renderedText(roundTrip(text));
        const editor = open(text);
        const start = editor.getJSON();
        for (let from = 0; from < shown.length; from += 1) {
            for (let to = from + 1; to <= shown.length; to += 1) {
                if (!all && to - from > 3 && from !== 0 && to !== shown.length) continue;
                editor.commands.setContent(start, { emitUpdate: false });
                markRange(editor, from, to, mark);
                const out = readEditorMarkdown(editor, 'document');
                // The page shows the same words: no literal `*` or `~` left over.
                expect(renderedText(out), `${mark} ${from}..${to}: ${JSON.stringify(out)}`).toBe(
                    shown,
                );
            }
        }
    });
});
