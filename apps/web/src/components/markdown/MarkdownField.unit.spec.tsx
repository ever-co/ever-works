import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/react';

vi.mock('next-intl', () => ({
    useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
        vars ? `${key}:${JSON.stringify(vars)}` : key,
}));

import { MARKDOWN_FIELD_MODE_STORAGE_KEY } from '@/lib/markdown/use-markdown-field-mode';
import { MarkdownField, isOverMarkdownLimit, type MarkdownFieldProps } from './MarkdownField';

type HarnessProps = Partial<MarkdownFieldProps> & {
    initial?: string;
    onValue?: (value: string) => void;
};

function Harness({ initial = '', onValue, ...props }: HarnessProps) {
    const [value, setValue] = useState(initial);
    return (
        <MarkdownField
            id="desc"
            label="Description"
            value={value}
            onChange={(next) => {
                setValue(next);
                onValue?.(next);
            }}
            data-testid="field"
            {...props}
        />
    );
}

/** The Tiptap editor behind the rich editor's editable element. */
async function richEditor(): Promise<{ element: HTMLElement; editor: Editor }> {
    // The rich editor loads on demand: the first test of a run pays for the chunk.
    const element = await screen.findByTestId('field-editor', {}, { timeout: 5000 });
    return { element, editor: (element as HTMLElement & { editor: Editor }).editor };
}

const DOC = '## Plan\n\n* **one**\n* two\n\nSee [docs](https://x.com).';

beforeEach(() => window.localStorage.clear());
afterEach(() => window.localStorage.clear());

describe('MarkdownField — rich text (the default)', () => {
    it('opens the value in the rich editor, labelled, without writing anything back', async () => {
        const onValue = vi.fn();
        render(<Harness initial={DOC} onValue={onValue} />);
        const { element } = await richEditor();
        expect(screen.getByRole('textbox', { name: 'Description' })).toBe(element);
        expect(element.querySelector('h2')?.textContent).toBe('Plan');
        expect(element.querySelectorAll('li')).toHaveLength(2);
        expect(element.querySelector('strong')?.textContent).toBe('one');
        expect(screen.getByRole('radio', { name: 'modeRich' }).getAttribute('aria-checked')).toBe(
            'true',
        );
        expect(screen.getByTestId('field-toolbar')).toBeTruthy();
        expect(onValue).not.toHaveBeenCalled();
    });

    it('announces required on the rich editor too (a contenteditable has no native `required`)', async () => {
        render(<Harness initial="" required />);
        const { element } = await richEditor();
        expect(element.getAttribute('aria-required')).toBe('true');
        expect(element.getAttribute('aria-labelledby')).toBeTruthy();
    });

    it.each([
        ['document', 'true'],
        ['lines', 'true'],
        ['inline', null],
    ] as const)(
        'announces a %s field as multi-line only when it has lines (%s)',
        async (variant, multiline) => {
            render(<Harness initial="" variant={variant} />);
            const { element } = await richEditor();
            expect(element.getAttribute('aria-multiline')).toBe(multiline);
        },
    );

    it('switches to Markdown and back without changing a byte', async () => {
        const onValue = vi.fn();
        render(<Harness initial={DOC} onValue={onValue} />);
        await richEditor();
        fireEvent.click(screen.getByTestId('field-mode-markdown'));
        const textarea = screen.getByTestId('field-textarea') as HTMLTextAreaElement;
        expect(textarea.value).toBe(DOC);
        expect(screen.getByLabelText('Description')).toBe(textarea);

        fireEvent.click(screen.getByTestId('field-mode-rich'));
        await richEditor();
        fireEvent.click(screen.getByTestId('field-mode-markdown'));
        expect((screen.getByTestId('field-textarea') as HTMLTextAreaElement).value).toBe(DOC);
        expect(onValue).not.toHaveBeenCalled();
    });

    it('writes an edit made in the rich editor back as Markdown, kept across switches', async () => {
        const onValue = vi.fn();
        render(<Harness initial="Intro" onValue={onValue} />);
        const { editor } = await richEditor();
        act(() => {
            editor
                .chain()
                .setTextSelection(editor.state.doc.content.size - 1)
                .insertContent(' text')
                .run();
            editor.chain().selectAll().toggleBold().run();
        });
        expect(onValue).toHaveBeenLastCalledWith('**Intro text**');

        fireEvent.click(screen.getByTestId('field-mode-markdown'));
        expect((screen.getByTestId('field-textarea') as HTMLTextAreaElement).value).toBe(
            '**Intro text**',
        );
    });

    it('takes in a Markdown edit when switching back to rich text', async () => {
        render(<Harness initial="" />);
        await richEditor();
        fireEvent.click(screen.getByTestId('field-mode-markdown'));
        fireEvent.change(screen.getByTestId('field-textarea'), {
            target: { value: '# Title\n\n- a' },
        });
        fireEvent.click(screen.getByTestId('field-mode-rich'));
        const { element } = await richEditor();
        expect(element.querySelector('h1')?.textContent).toBe('Title');
        expect(element.querySelector('li')?.textContent).toBe('a');
    });

    it('applies the toolbar to the selection', async () => {
        const onValue = vi.fn();
        render(<Harness initial="word" onValue={onValue} />);
        const { editor } = await richEditor();
        act(() => {
            editor.commands.selectAll();
        });
        fireEvent.click(screen.getByTestId('field-toolbar-italic'));
        expect(onValue).toHaveBeenLastCalledWith('*word*');
        await waitFor(() =>
            expect(screen.getByTestId('field-toolbar-italic').getAttribute('aria-pressed')).toBe(
                'true',
            ),
        );
    });

    it('opens a GFM table in the rich editor, without writing anything back', async () => {
        const table = '| a | b |\n|---|:-:|\n| 1 | 2 |';
        const onValue = vi.fn();
        render(<Harness initial={table} onValue={onValue} />);
        const { element } = await richEditor();
        expect([...element.querySelectorAll('th')].map((cell) => cell.textContent)).toEqual([
            'a',
            'b',
        ]);
        expect([...element.querySelectorAll('td')].map((cell) => cell.textContent)).toEqual([
            '1',
            '2',
        ]);
        expect(screen.queryByTestId('field-rich-unavailable')).toBeNull();
        expect(onValue).not.toHaveBeenCalled();
    });

    it('opens text the rich editor cannot keep as Markdown, with a note', async () => {
        const image = 'Look: ![diagram](https://x.com/d.png)';
        const onValue = vi.fn();
        render(<Harness initial={image} onValue={onValue} />);
        const note = await screen.findByTestId('field-rich-unavailable');
        expect(note.textContent).toBe('richUnavailable');
        const textarea = screen.getByTestId('field-textarea') as HTMLTextAreaElement;
        expect(textarea.value).toBe(image);
        expect(textarea.getAttribute('aria-describedby')).toContain(note.id);
        expect(
            screen.getByRole('radio', { name: 'modeMarkdown' }).getAttribute('aria-checked'),
        ).toBe('true');
        expect(onValue).not.toHaveBeenCalled();
    });

    it('remembers the chosen mode for the next field', async () => {
        const { unmount } = render(<Harness initial="x" />);
        await richEditor();
        fireEvent.click(screen.getByTestId('field-mode-markdown'));
        expect(window.localStorage.getItem(MARKDOWN_FIELD_MODE_STORAGE_KEY)).toBe('markdown');
        unmount();
        render(<Harness initial="y" />);
        expect(screen.getByTestId('field-textarea')).toBeTruthy();
    });

    it('moves between the two modes with the arrow keys', async () => {
        render(<Harness initial="x" />);
        await richEditor();
        fireEvent.keyDown(screen.getByTestId('field-mode-rich'), { key: 'ArrowRight' });
        expect(screen.getByTestId('field-textarea')).toBeTruthy();
        expect(document.activeElement).toBe(screen.getByTestId('field-mode-markdown'));
    });
});

describe('MarkdownField — lines', () => {
    it('shows one paragraph per criterion and keeps one criterion per line', async () => {
        const onValue = vi.fn();
        render(
            <Harness
                initial={'Ship it\n1. Numbered\n**Tests** pass'}
                variant="lines"
                onValue={onValue}
            />,
        );
        const { element, editor } = await richEditor();
        expect(element.querySelectorAll('p')).toHaveLength(3);
        expect(element.querySelector('ol')).toBeNull();
        expect(screen.queryByTestId('field-toolbar-bulletList')).toBeNull();
        act(() => {
            editor
                .chain()
                .setTextSelection(editor.state.doc.content.size - 1)
                .splitBlock()
                .insertContent('Docs')
                .run();
        });
        expect(onValue).toHaveBeenLastCalledWith('Ship it\n1. Numbered\n**Tests** pass\nDocs');
    });
});

describe('MarkdownField — Markdown mode', () => {
    beforeEach(() => window.localStorage.setItem(MARKDOWN_FIELD_MODE_STORAGE_KEY, 'markdown'));

    it('is a labelled monospace textarea wired to the hint, counter and error', () => {
        render(<Harness initial="abc" maxLength={10} error="Bad" />);
        const textarea = screen.getByLabelText('Description');
        expect(textarea.tagName).toBe('TEXTAREA');
        const describedBy = textarea.getAttribute('aria-describedby') ?? '';
        expect(describedBy.split(' ')).toHaveLength(3);
        expect(screen.getByTestId('field-counter').textContent).toBe(
            'counter:{"count":3,"max":10}',
        );
        expect(screen.getByRole('alert').textContent).toBe('Bad');
        expect(textarea.getAttribute('aria-invalid')).toBe('true');
    });

    it('says so itself when the value is over its limit, without cutting it', () => {
        render(<Harness initial="" maxLength={5} />);
        fireEvent.change(screen.getByTestId('field-textarea'), { target: { value: 'abcdefgh' } });
        expect((screen.getByTestId('field-textarea') as HTMLTextAreaElement).value).toBe(
            'abcdefgh',
        );
        expect(screen.getByTestId('field-error').textContent).toBe('tooLong:{"count":8,"max":5}');
        expect(screen.getByTestId('field-textarea').getAttribute('aria-invalid')).toBe('true');
    });

    it('counts the trimmed text, as the forms save it', () => {
        render(<Harness initial={'abcde\n\n  '} maxLength={5} />);
        expect(screen.getByTestId('field-counter').textContent).toBe('counter:{"count":5,"max":5}');
        expect(screen.queryByTestId('field-error')).toBeNull();
        expect(isOverMarkdownLimit('abcde \n', 5)).toBe(false);
    });

    it('submits the value under `name` with a surrounding form', () => {
        render(<Harness initial="**x**" name="description" />);
        const hidden = document.querySelector(
            'input[type="hidden"][name="description"]',
        ) as HTMLInputElement;
        expect(hidden.value).toBe('**x**');
    });

    it('marks the label required', () => {
        render(<Harness required />);
        expect(screen.getByText('*').getAttribute('aria-hidden')).toBe('true');
        expect((screen.getByTestId('field-textarea') as HTMLTextAreaElement).required).toBe(true);
    });
});

describe('MarkdownField — resizing', () => {
    beforeEach(() => {
        window.localStorage.setItem(MARKDOWN_FIELD_MODE_STORAGE_KEY, 'markdown');
        // jsdom has no layout: report the height the field set on the element.
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
            this: HTMLElement,
        ) {
            const height = parseFloat(this.style.height) || 0;
            return {
                height,
                width: 100,
                top: 0,
                left: 0,
                bottom: height,
                right: 100,
                x: 0,
                y: 0,
                toJSON: () => ({}),
            };
        });
    });
    afterEach(() => vi.restoreAllMocks());

    const heightOf = () =>
        parseFloat((screen.getByTestId('field-textarea') as HTMLTextAreaElement).style.height);

    it('starts at its minimum height and resizes from the keyboard', () => {
        render(<Harness rows={4} />);
        const handle = screen.getByRole('separator', {
            name: 'resizeLabel:{"field":"Description"}',
        });
        expect(handle.getAttribute('aria-controls')).toBe('desc');
        const min = 4 * 22 + 16;
        expect(heightOf()).toBe(min);

        fireEvent.keyDown(handle, { key: 'ArrowDown' });
        expect(heightOf()).toBe(min + 24);
        fireEvent.keyDown(handle, { key: 'ArrowDown', shiftKey: true });
        expect(heightOf()).toBe(min + 24 + 96);
        fireEvent.keyDown(handle, { key: 'ArrowUp' });
        expect(heightOf()).toBe(min + 96);
        fireEvent.keyDown(handle, { key: 'Home' });
        expect(heightOf()).toBe(min);
        fireEvent.keyDown(handle, { key: 'End' });
        expect(heightOf()).toBe(Math.round(window.innerHeight * 0.8));
        fireEvent.keyDown(handle, { key: 'Escape' });
        expect(heightOf()).toBe(min);
    });

    it('resizes by dragging the handle, never below its minimum', () => {
        render(<Harness rows={4} />);
        const handle = screen.getByTestId('field-resize');
        const min = 4 * 22 + 16;
        fireEvent.pointerDown(handle, { button: 0, clientY: 100, pointerId: 1 });
        fireEvent.pointerMove(handle, { clientY: 160, pointerId: 1 });
        expect(heightOf()).toBe(min + 60);
        fireEvent.pointerMove(handle, { clientY: -500, pointerId: 1 });
        expect(heightOf()).toBe(min);
        fireEvent.pointerUp(handle, { pointerId: 1 });
        fireEvent.pointerMove(handle, { clientY: 400, pointerId: 1 });
        expect(heightOf()).toBe(min);
        fireEvent.doubleClick(handle);
        expect(heightOf()).toBe(min);
    });
});

describe('isOverMarkdownLimit', () => {
    it('counts like the API (an emoji is one character)', () => {
        expect(isOverMarkdownLimit('🚀🚀', 2)).toBe(false);
        expect(isOverMarkdownLimit('abc', 2)).toBe(true);
    });
});
