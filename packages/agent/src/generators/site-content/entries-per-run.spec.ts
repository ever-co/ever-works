import { ENTRIES_PER_RUN_SETTING, MAX_ENTRIES_PER_RUN, readEntriesPerRun } from './entries-per-run';

const blogFile = (generation: unknown, extra: Record<string, unknown> = {}) => ({
    kind: 'blog',
    spec: { generation, ...extra },
});

describe('readEntriesPerRun (works.yml spec.generation.posts_per_run)', () => {
    it('reads a blog file’s posts_per_run', () => {
        expect(readEntriesPerRun('blog', blogFile({ posts_per_run: 2 }))).toBe(2);
        expect(readEntriesPerRun('blog', blogFile({ cadence: 'weekly', posts_per_run: 7 }))).toBe(
            7,
        );
    });

    it('reads it whether the kind is on the spec, the file, or both', () => {
        expect(readEntriesPerRun('blog', { spec: { generation: { posts_per_run: 4 } } })).toBe(4);
        expect(
            readEntriesPerRun('blog', {
                spec: { kind: 'blog', generation: { posts_per_run: 4 } },
            }),
        ).toBe(4);
        // The parsed import summary carries the same two keys.
        expect(
            readEntriesPerRun('blog', {
                kind: 'blog',
                spec: { kind: 'blog', generation: { posts_per_run: 4 } },
            }),
        ).toBe(4);
    });

    it('caps a large value', () => {
        expect(readEntriesPerRun('blog', blogFile({ posts_per_run: 500 }))).toBe(
            MAX_ENTRIES_PER_RUN,
        );
        expect(readEntriesPerRun('blog', blogFile({ posts_per_run: MAX_ENTRIES_PER_RUN }))).toBe(
            MAX_ENTRIES_PER_RUN,
        );
    });

    it.each([0, -3, 2.5, '3', 'three', null, true, Number.NaN, Infinity, [3], { n: 3 }])(
        'ignores posts_per_run %p (the built-in counts apply)',
        (value) => {
            expect(readEntriesPerRun('blog', blogFile({ posts_per_run: value }))).toBeUndefined();
        },
    );

    it.each([
        ['no file', null],
        ['no spec', { kind: 'blog' }],
        ['a spec without generation', { kind: 'blog', spec: { feed: { enabled: true } } }],
        ['generation that is not an object', blogFile('weekly')],
        ['a spec that is a list', { kind: 'blog', spec: [] }],
    ])('answers nothing for %s', (_label, source) => {
        expect(readEntriesPerRun('blog', source as never)).toBeUndefined();
    });

    it('reads a blog spec under an empty kind, and never throws on a misshapen one', () => {
        expect(
            readEntriesPerRun('blog', { kind: null, spec: { generation: { posts_per_run: 2 } } }),
        ).toBe(2);
        // YAML `kind: { toString: 1 }` is an object String() cannot convert.
        for (const kind of [{ toString: 1 }, ['blog'], 7, true]) {
            expect(() =>
                readEntriesPerRun('blog', { kind, spec: { generation: { posts_per_run: 2 } } }),
            ).not.toThrow();
            expect(
                readEntriesPerRun('blog', { spec: { kind, generation: { posts_per_run: 2 } } }),
            ).toBeUndefined();
        }
    });

    it('does not read a spec written for another kind', () => {
        expect(
            readEntriesPerRun('blog', {
                kind: 'blog',
                spec: { kind: 'website', generation: { posts_per_run: 2 } },
            }),
        ).toBeUndefined();
        expect(
            readEntriesPerRun('blog', {
                kind: 'directory',
                spec: { generation: { posts_per_run: 2 } },
            }),
        ).toBeUndefined();
    });
});

describe('readEntriesPerRun (each content kind reads its own setting)', () => {
    it.each([
        ['blog', 'posts_per_run'],
        ['website', 'pages_per_run'],
        ['knowledge-base', 'articles_per_run'],
    ] as const)('names %s’s setting %s', (profile, key) => {
        expect(ENTRIES_PER_RUN_SETTING[profile]).toBe(key);
    });

    it.each([
        ['website', 'pages_per_run'],
        ['knowledge-base', 'articles_per_run'],
    ] as const)('reads a %s file’s %s', (profile, key) => {
        expect(
            readEntriesPerRun(profile, { kind: profile, spec: { generation: { [key]: 3 } } }),
        ).toBe(3);
        expect(
            readEntriesPerRun(profile, { spec: { kind: profile, generation: { [key]: 1 } } }),
        ).toBe(1);
        expect(
            readEntriesPerRun(profile, { kind: profile, spec: { generation: { [key]: 99 } } }),
        ).toBe(MAX_ENTRIES_PER_RUN);
    });

    it.each(['website', 'knowledge-base'] as const)(
        'ignores a %s value that is not a whole number of at least one',
        (profile) => {
            const key = ENTRIES_PER_RUN_SETTING[profile];
            for (const value of [0, -1, 2.5, '3', null, Infinity]) {
                expect(
                    readEntriesPerRun(profile, {
                        kind: profile,
                        spec: { generation: { [key]: value } },
                    }),
                ).toBeUndefined();
            }
        },
    );

    it('reads only the kind’s own key, never another kind’s', () => {
        const generation = { posts_per_run: 2, pages_per_run: 3, articles_per_run: 4 };
        expect(readEntriesPerRun('blog', { kind: 'blog', spec: { generation } })).toBe(2);
        expect(readEntriesPerRun('website', { kind: 'website', spec: { generation } })).toBe(3);
        expect(
            readEntriesPerRun('knowledge-base', { kind: 'knowledge-base', spec: { generation } }),
        ).toBe(4);

        expect(
            readEntriesPerRun('website', {
                kind: 'website',
                spec: { generation: { posts_per_run: 2, articles_per_run: 4 } },
            }),
        ).toBeUndefined();
        expect(
            readEntriesPerRun('knowledge-base', {
                kind: 'knowledge-base',
                spec: { generation: { posts_per_run: 2, pages_per_run: 3 } },
            }),
        ).toBeUndefined();
    });

    it('does not read a website setting from a spec written for another kind', () => {
        expect(
            readEntriesPerRun('website', {
                kind: 'website',
                spec: { kind: 'knowledge-base', generation: { pages_per_run: 3 } },
            }),
        ).toBeUndefined();
        expect(
            readEntriesPerRun('knowledge-base', {
                kind: 'blog',
                spec: { generation: { articles_per_run: 3 } },
            }),
        ).toBeUndefined();
    });

    it('a landing page writes no entries, so it reads no setting', () => {
        expect(
            readEntriesPerRun('landing-page', {
                kind: 'landing-page',
                spec: { generation: { posts_per_run: 2, pages_per_run: 2, articles_per_run: 2 } },
            }),
        ).toBeUndefined();
    });
});
