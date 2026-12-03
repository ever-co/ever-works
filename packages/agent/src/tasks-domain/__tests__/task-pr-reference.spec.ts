import { extractTaskPrReferences } from '../task-pr-reference';

const slugs = (input: { title?: string | null; body?: string | null }) =>
    extractTaskPrReferences(input).map((r) => `${r.source}:${r.slug}`);

describe('extractTaskPrReferences', () => {
    describe('the title', () => {
        it('reads a bracketed slug', () => {
            expect(slugs({ title: 'fix: guard the empty list [T-2569]' })).toEqual([
                'title:T-2569',
            ]);
        });

        it('reads the slug anywhere in the title and in any case', () => {
            expect(slugs({ title: '[t-7] fix: x' })).toEqual(['title:T-7']);
        });

        it('lists each distinct slug once, in reading order', () => {
            expect(slugs({ title: '[T-3] and [T-1] and [T-3]' })).toEqual([
                'title:T-3',
                'title:T-1',
            ]);
        });

        it.each([
            ['an unbracketed slug', 'fix: T-2569'],
            ['a bare number', 'fix: [2569]'],
            ['a zero slug', 'fix [T-0]'],
            ['a leading-zero slug', 'fix [T-007]'],
            ['a slug too long for the column', 'fix [T-1234567890]'],
            ['another prefix', 'fix [EW-12]'],
            ['an empty title', ''],
        ])('does not read %s', (_label, title) => {
            expect(slugs({ title })).toEqual([]);
        });
    });

    describe('the body', () => {
        it.each(['Closes T-12', 'fixes T-12', 'RESOLVES T-12', 'Closes: T-12', '- Closes T-12'])(
            'reads the line %j',
            (line) => {
                expect(slugs({ body: `Some prose.\n\n${line}\n` })).toEqual(['body:T-12']);
            },
        );

        it('reads a keyword on the first line', () => {
            expect(slugs({ body: 'Fixes T-5' })).toEqual(['body:T-5']);
        });

        it('puts the title first and does not repeat a slug the title named', () => {
            expect(slugs({ title: 'x [T-9]', body: 'Closes T-4\nCloses T-9' })).toEqual([
                'title:T-9',
                'body:T-4',
            ]);
        });

        it.each([
            ['a slug mentioned in passing', 'This is like T-12 but better.'],
            ['a keyword in the middle of a sentence', 'We think this closes T-12 for good.'],
            ['a keyword that is not a closing one', 'Relates to T-12'],
            ['a slug with a longer tail', 'Closes T-12345678901'],
            ['a hyphenated continuation', 'Closes T-12-beta'],
            ['a template placeholder in an HTML comment', '<!-- Closes T-12 -->'],
            ['a multi-line HTML comment', '<!--\nCloses T-12\n-->'],
            ['a fenced code block', '```\nCloses T-12\n```'],
            ['a null body', null],
        ])('does not read %s', (_label, body) => {
            expect(slugs({ body })).toEqual([]);
        });

        it('still reads a reference after a closed fence and a closed comment', () => {
            expect(slugs({ body: '```\nCloses T-1\n```\n<!-- x -->\nCloses T-2' })).toEqual([
                'body:T-2',
            ]);
        });

        it.each(['Closes:T-12', 'fixes:T-12', 'Resolves:T-12', 'Closes :T-12', '- Fixes:T-12'])(
            'reads the line %j (a colon with no space after it)',
            (line) => {
                expect(slugs({ body: `${line}\n` })).toEqual(['body:T-12']);
            },
        );

        it.each([
            'Closes T-12',
            'Closes: T-12',
            '  Closes T-12',
            '   - Closes T-12',
            '* Fixes T-12',
        ])('still reads the line %j', (line) => {
            expect(slugs({ body: line })).toEqual(['body:T-12']);
        });

        it.each([
            ['a four-backtick fence', '````\nCloses T-12\n````'],
            ['a five-backtick fence', '`````md\nCloses T-12\n`````'],
            ['a tilde fence', '~~~\nCloses T-12\n~~~'],
            ['a long tilde fence', '~~~~~~\nCloses T-12\n~~~~~~'],
            ['a fence that is never closed', '```\nCloses T-12'],
            [
                'a four-backtick fence holding a three-backtick fence',
                '````\n```\n```\nCloses T-12\n````',
            ],
        ])('does not read a reference inside %s', (_label, body) => {
            expect(slugs({ body })).toEqual([]);
        });

        it('reads a reference after a long fence closes, and not one a shorter fence line would close', () => {
            // The inner ``` is shorter than the opening ````, so it does not close it.
            expect(slugs({ body: '````\n```\nCloses T-1\n````\nCloses T-2' })).toEqual([
                'body:T-2',
            ]);
            expect(slugs({ body: '~~~~\nCloses T-1\n~~~~\nCloses T-3' })).toEqual(['body:T-3']);
        });

        it('does not let a tilde line close a backtick fence', () => {
            expect(slugs({ body: '```\n~~~\nCloses T-1\n```\nCloses T-2' })).toEqual(['body:T-2']);
        });

        describe('a fence opened inside a list item', () => {
            it.each([
                ['a dash item', '- ```\n  Closes T-1\n  ```\nCloses T-2'],
                ['a star item with an info string', '* ```md\n  Closes T-1\n  ```\nCloses T-2'],
                ['a plus item with tildes', '+ ~~~\n  Closes T-1\n  ~~~\nCloses T-2'],
                ['a numbered item', '1. ```\n   Closes T-1\n   ```\nCloses T-2'],
                ['a parenthesis-numbered item', '2) ```\n   Closes T-1\n   ```\nCloses T-2'],
                ['an indented item', '  - ```\n    Closes T-1\n    ```\nCloses T-2'],
                ['a nested item', '- - ```\n    Closes T-1\n    ```\nCloses T-2'],
                ['a closing fence not indented at all', '- ```\n  Closes T-1\n```\nCloses T-2'],
            ])('hides what is inside it and reads after it closes: %s', (_label, body) => {
                expect(slugs({ body })).toEqual(['body:T-2']);
            });

            it('keeps a list-item fence open until its own closing fence', () => {
                expect(slugs({ body: '- ```\n  Closes T-1\n  Closes T-2' })).toEqual([]);
            });

            it('still reads an ordinary list item that merely mentions backticks', () => {
                expect(slugs({ body: '- use `code`\n- Closes T-5' })).toEqual(['body:T-5']);
            });
        });

        describe('the indentation of a closing fence', () => {
            it.each([
                ['no indentation', '```\nCloses T-1\n```\nCloses T-2'],
                ['one space', '```\nCloses T-1\n ```\nCloses T-2'],
                ['three spaces', '```\nCloses T-1\n   ```\nCloses T-2'],
            ])('closes the fence with %s', (_label, body) => {
                expect(slugs({ body })).toEqual(['body:T-2']);
            });

            it.each([
                ['four spaces', '```\nCloses T-1\n    ```\nCloses T-2'],
                ['five spaces', '```\nCloses T-1\n     ```\nCloses T-2'],
                ['a tab', '```\nCloses T-1\n\t```\nCloses T-2'],
            ])('does not close the fence with %s', (_label, body) => {
                expect(slugs({ body })).toEqual([]);
            });

            it('closes a list-item fence up to three spaces past its content, not four', () => {
                // `- ` puts the content at column 2: a closer at column 5 closes, at 6 does not.
                expect(slugs({ body: '- ```\n  Closes T-1\n     ```\nCloses T-2' })).toEqual([
                    'body:T-2',
                ]);
                expect(slugs({ body: '- ```\n  Closes T-1\n      ```\nCloses T-2' })).toEqual([]);
            });
        });

        it('stays fast on a body of long list-marker runs', () => {
            const started = Date.now();
            extractTaskPrReferences({ body: `${'-  '.repeat(6000)}x\n${'1.   '.repeat(3000)}` });
            extractTaskPrReferences({ body: `${'- '.repeat(6000)}\`\`\`\n`.repeat(3) });
            expect(Date.now() - started).toBeLessThan(1000);
        });

        it.each([
            ['a quoted line', '> Closes T-12'],
            ['a quoted line without a space', '>Closes T-12'],
            ['a nested quote', '> > Closes T-12'],
            ['a quoted list item', '> - Closes T-12'],
            ['a four-space indented line', '    Closes T-12'],
            ['a tab indented line', '\tCloses T-12'],
            ['an indented list item deeper than a code block', '     - Closes T-12'],
        ])('does not read %s', (_label, line) => {
            expect(slugs({ body: `Prose.\n\n${line}\n` })).toEqual([]);
        });

        it('handles windows line endings', () => {
            expect(slugs({ body: '```\r\nCloses T-1\r\n```\r\nCloses T-2\r\n' })).toEqual([
                'body:T-2',
            ]);
        });

        it('stays fast on a body of many fence-like and keyword-like lines', () => {
            const body = `${'`'.repeat(3000)}\n${'Closes '.repeat(1500)}`;
            const started = Date.now();
            extractTaskPrReferences({ body });
            extractTaskPrReferences({ body: '```\n'.repeat(4000) });
            expect(Date.now() - started).toBeLessThan(1000);
        });

        it('bounds the text it scans', () => {
            expect(slugs({ body: `${'x'.repeat(30_000)}\nCloses T-12` })).toEqual([]);
        });
    });

    it('caps how many references it returns', () => {
        const title = Array.from({ length: 30 }, (_, i) => `[T-${i + 1}]`).join(' ');
        expect(extractTaskPrReferences({ title })).toHaveLength(10);
    });
});
