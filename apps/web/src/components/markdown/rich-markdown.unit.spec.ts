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
        ['a table', '| a | b |\n|---|:-:|\n| 1 | 2 |'],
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

    it('joins a soft line break onto the line (the page shows a space there)', () => {
        expect(roundTrip('a\nb', 'inline')).toBe('a b');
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
