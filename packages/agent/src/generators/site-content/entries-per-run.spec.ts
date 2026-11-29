import { MAX_ENTRIES_PER_RUN, readEntriesPerRun } from './entries-per-run';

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

    it.each(['website', 'knowledge-base', 'landing-page'] as const)(
        'is a blog setting: a %s run never reads it',
        (profile) => {
            expect(
                readEntriesPerRun(profile, {
                    kind: profile,
                    spec: { generation: { posts_per_run: 2 } },
                }),
            ).toBeUndefined();
        },
    );
});
