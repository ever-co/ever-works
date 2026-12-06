// Tiptap 3 migration (Gauzy Ever Works #363) — the editor specs mock Tiptap
// away, so this one builds a REAL editor with the workbench's extension set
// and pins the behaviour the v2 → v3 move could silently change.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Link from '@tiptap/extension-link';
import Placeholder from '@tiptap/extension-placeholder';
import Typography from '@tiptap/extension-typography';
import { Markdown } from 'tiptap-markdown';
import { WorkbenchWikilinkExtension } from './extensions/wikilink-suggestion';
import { createWorkbenchMentionExtension } from './extensions/mention-suggestion';
import { MarkdownText } from '@/components/markdown/markdown-text';
import { RepresentableEmphasis, renderedWords } from '@/components/markdown/representable-emphasis';

const noopRenderer = () => ({
    onStart: () => undefined,
    onUpdate: () => undefined,
    onKeyDown: () => false,
    onExit: () => undefined,
});

function markdownOf(editor: Editor): string {
    const storage = editor.storage as unknown as Record<string, { getMarkdown?: () => string }>;
    return storage.markdown?.getMarkdown?.() ?? '';
}

const editors: Editor[] = [];

/** The same extension list `TiptapEditor` builds (renderers stubbed). */
function makeEditor(content: string, onUpdate?: () => void): Editor {
    const editor = new Editor({
        element: document.createElement('div'),
        extensions: [
            StarterKit.configure({
                link: false,
                underline: false,
                trailingNode: false,
                listKeymap: false,
                text: false,
            }),
            MarkdownText,
            Link.configure({ openOnClick: false, HTMLAttributes: { rel: 'noopener noreferrer' } }),
            Placeholder.configure({ placeholder: 'Write…' }),
            Typography,
            Markdown.configure({ html: false, breaks: true, transformPastedText: true }),
            RepresentableEmphasis,
            WorkbenchWikilinkExtension.configure({ workId: 'w1', render: noopRenderer }),
            createWorkbenchMentionExtension({ workId: 'w1', render: noopRenderer }),
        ],
        content,
        ...(onUpdate ? { onUpdate } : {}),
    });
    editors.push(editor);
    return editor;
}

afterEach(() => {
    while (editors.length) editors.pop()?.destroy();
    vi.restoreAllMocks();
});

describe('Tiptap 3 workbench editor (real, unmocked)', () => {
    it('loads the extension set without a duplicate-extension warning', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const editor = makeEditor('# Title');
        const names = editor.extensionManager.extensions.map((extension) => extension.name);
        expect(names.filter((name) => name === 'link')).toHaveLength(1);
        // Kept off for v2 parity (see TiptapEditor).
        expect(names).not.toContain('underline');
        expect(names).not.toContain('trailingNode');
        expect(names).toContain('kbWorkbenchMention');
        expect(names).toContain('kbWorkbenchWikilink');
        const tiptapWarnings = warn.mock.calls.filter((call) => String(call[0]).includes('tiptap'));
        expect(tiptapWarnings).toEqual([]);
    });

    it('round-trips markdown through tiptap-markdown 0.9', () => {
        const body = '# Title\n\nSome **bold** and [a link](https://ever.works).\n\n- one\n- two';
        const editor = makeEditor(body);
        expect(markdownOf(editor)).toBe(body);
    });

    it('does not emit an update on load', () => {
        const onUpdate = vi.fn();
        makeEditor('Intro\n\n## Ends with a heading', onUpdate);
        expect(onUpdate).not.toHaveBeenCalled();
    });

    it('swaps the document silently with setContent(…, { emitUpdate: false })', () => {
        const onUpdate = vi.fn();
        const editor = makeEditor('first', onUpdate);
        editor.commands.setContent('second doc', { emitUpdate: false });
        expect(onUpdate).not.toHaveBeenCalled();
        expect(markdownOf(editor)).toBe('second doc');
        editor.commands.setContent('third doc');
        expect(onUpdate).toHaveBeenCalledTimes(1);
    });

    /** Select `[from, to)` of the first paragraph's text and toggle a mark on it. */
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

    // tiptap-markdown 0.9 wrote a stray delimiter for emphasis Markdown cannot
    // express as shown; `RepresentableEmphasis` trims or drops it instead.
    it('bolding the final "." of a sentence saves no stray `**`', () => {
        const editor = makeEditor('Then celebrate.');
        markRange(editor, 14, 15, 'bold');
        expect(markdownOf(editor)).toBe('Then celebrate.');
    });

    it('trims emphasis at the start of the text instead of skipping the fix', () => {
        const editor = makeEditor('Ship it. Then (maybe) celebrate!');
        markRange(editor, 0, 15, 'bold');
        expect(markdownOf(editor)).toBe('**Ship it. Then** (maybe) celebrate!');
    });

    it.each(['bold', 'italic', 'strike'] as const)(
        'never saves a stray delimiter, whatever is marked %s',
        (mark) => {
            const text = 'Ship it. Then (maybe) celebrate!';
            const editor = makeEditor(text);
            const start = editor.getJSON();
            for (let from = 0; from < text.length; from += 1) {
                for (let to = from + 1; to <= text.length; to += 1) {
                    if (mark !== 'bold' && to - from > 3 && from !== 0 && to !== text.length)
                        continue;
                    editor.commands.setContent(start, { emitUpdate: false });
                    markRange(editor, from, to, mark);
                    const out = markdownOf(editor);
                    expect(
                        renderedWords(out),
                        `${mark} ${from}..${to}: ${JSON.stringify(out)}`,
                    ).toBe(text);
                }
            }
        },
    );

    it('keeps emphasis next to a mention (the mention writes its own token)', () => {
        const editor = makeEditor('Ask now');
        editor
            .chain()
            .setTextSelection(editor.state.doc.content.size - 1)
            .insertContent([
                { type: 'text', text: ' ' },
                { type: 'kbWorkbenchMention', attrs: { id: 'a1', label: 'Ana', kind: 'agent' } },
                { type: 'text', text: ' ' },
            ])
            .run();
        markRange(editor, 0, 3, 'bold');
        expect(markdownOf(editor).startsWith('**Ask** now')).toBe(true);
    });

    it('keeps a bold range that has a mention inside it (the mention writes its own token)', () => {
        const editor = makeEditor('Ask now');
        editor
            .chain()
            .setTextSelection(4)
            .insertContent([
                { type: 'kbWorkbenchMention', attrs: { id: 'a1', label: 'Ana', kind: 'agent' } },
                { type: 'text', text: ' ' },
            ])
            .run();
        const end = editor.state.doc.content.size - 1;
        editor.chain().setTextSelection({ from: 1, to: end }).toggleMark('bold').run();
        const out = markdownOf(editor);
        // Emphasis kept on the words around the mention, and no `*` left as text.
        expect(out).toContain('**Ask');
        expect(renderedWords(out)).not.toContain('*');
    });

    it('a document swap (`emitUpdate: false`) is not repaired: loading is not an edit', () => {
        const editor = makeEditor('first');
        const before = editor.state.doc;
        editor.commands.setContent('**Bold** start and _it_.', { emitUpdate: false });
        expect(editor.state.doc.eq(before)).toBe(false);
        expect(markdownOf(editor)).toBe('**Bold** start and *it*.');
    });

    it('loading a document is still not an edit', () => {
        const onUpdate = vi.fn();
        makeEditor('**Bold** start, _it_ and ~~gone~~.', onUpdate);
        expect(onUpdate).not.toHaveBeenCalled();
    });

    // The rich fields' text writer (`markdown-text.ts`): tiptap-markdown wrote
    // every `<` and `>` as an entity and every `&` as it is.
    it('saves a typed <, > and & as typed, escaped only where Markdown would read them otherwise', () => {
        const typed = 'Latency < 200 ms, A -> B, AT&T, keep <b> and &lt; as text';
        const editor = makeEditor('');
        editor.view.dispatch(editor.state.tr.insertText(typed, 1));
        const out = markdownOf(editor);
        expect(out).toBe('Latency < 200 ms, A -> B, AT&T, keep &lt;b> and &amp;lt; as text');
        expect(makeEditor(out).state.doc.textContent).toBe(typed);
    });

    it("leaves another paragraph's < and > as written when one is edited", () => {
        const editor = makeEditor('p95 < 200 ms\n\nx > y');
        editor.view.dispatch(editor.state.tr.insertText('!', editor.state.doc.content.size - 1));
        expect(markdownOf(editor)).toBe('p95 < 200 ms\n\nx > y!');
    });

    it('escapes a > that starts a line, after a line break too', () => {
        const editor = makeEditor('one');
        editor
            .chain()
            .setTextSelection(editor.state.doc.content.size - 1)
            .setHardBreak()
            .run();
        editor.view.dispatch(editor.state.tr.insertText('> two'));
        expect(markdownOf(editor)).toBe('one\\\n&gt; two');
    });
});
