import * as yaml from 'yaml';
import {
    MAX_SPEC_DEPTH,
    MAX_SPEC_VALUES,
    copyWorksConfigSpec,
    hasWorksConfigSpec,
    importedSpecForWork,
    worksConfigSpecSource,
} from '../works-config-spec';

/** The `spec` block of a works.yml text, as `yaml.parse` builds it. */
const parsedSpec = (content: string): unknown => (yaml.parse(content) as { spec?: unknown }).spec;

describe('copyWorksConfigSpec', () => {
    it('copies a spec key for key, unknown keys included, into new objects', () => {
        const spec = parsedSpec(
            [
                'spec:',
                '  kind: blog',
                '  generation:',
                '    posts_per_run: 3',
                '    cadence: weekly',
                '  authors:',
                '    - name: Ada',
                '  x-added-by-a-newer-build: { keep: true }',
                '  feed: { enabled: false }',
                '  note: null',
            ].join('\n'),
        ) as Record<string, unknown>;

        const copied = copyWorksConfigSpec(spec);

        expect(copied.problem).toBeUndefined();
        expect(copied.spec).toEqual(spec);
        expect(copied.spec).not.toBe(spec);
        expect(copied.spec?.generation).not.toBe(spec.generation);
        expect(copied.spec?.authors).not.toBe(spec.authors);
    });

    it('drops __proto__, constructor and prototype keys at any depth, polluting nothing', () => {
        const spec = JSON.parse(
            '{"kind":"blog","__proto__":{"polluted":true},"generation":{"constructor":{"prototype":{"polluted":true}},' +
                '"posts_per_run":2,"list":[{"prototype":1,"ok":1}]}}',
        );

        const copied = copyWorksConfigSpec(spec);

        expect(copied.spec).toEqual({
            kind: 'blog',
            generation: { posts_per_run: 2, list: [{ ok: 1 }] },
        });
        expect(Object.prototype.hasOwnProperty.call(copied.spec, '__proto__')).toBe(false);
        // Assigned rather than skipped, a `__proto__` key would have become the
        // copy's prototype (which `toEqual` does not see).
        expect(Object.getPrototypeOf(copied.spec)).toBe(Object.prototype);
        expect(Object.getPrototypeOf(copied.spec?.generation)).toBe(Object.prototype);
    });

    it('drops a YAML __proto__ key as yaml.parse surfaces it (an own property)', () => {
        const spec = parsedSpec(
            'spec:\n  kind: blog\n  __proto__:\n    polluted: true\n  feed: { enabled: true }\n',
        );
        expect(Object.prototype.hasOwnProperty.call(spec, '__proto__')).toBe(true);

        expect(copyWorksConfigSpec(spec).spec).toEqual({ kind: 'blog', feed: { enabled: true } });
    });

    it.each([
        ['the spec itself', 'spec: &a\n  kind: blog\n  self: *a\n'],
        [
            'a mapping inside it',
            'spec:\n  kind: blog\n  generation: &g\n    posts_per_run: 3\n    again: *g\n',
        ],
        ['a list inside it', 'spec:\n  kind: blog\n  authors: &l\n    - name: Ada\n    - *l\n'],
    ])('refuses a spec whose YAML alias points into %s, without throwing', (_label, content) => {
        const spec = parsedSpec(content);

        const copied = copyWorksConfigSpec(spec);

        expect(copied.spec).toBeUndefined();
        expect(copied.problem).toMatch(/refers to itself/);
    });

    it('copies a repeated alias that is not recursive, as two separate values', () => {
        const spec = parsedSpec(
            'spec:\n  kind: website\n  nav:\n    header: &links\n      - { label: Home, href: / }\n    footer: *links\n',
        ) as { nav: { header: unknown; footer: unknown } };
        expect(spec.nav.header).toBe(spec.nav.footer);

        const copied = copyWorksConfigSpec(spec);
        const nav = copied.spec?.nav as { header: unknown; footer: unknown };

        expect(nav.header).toEqual([{ label: 'Home', href: '/' }]);
        expect(nav.footer).toEqual(nav.header);
        expect(nav.footer).not.toBe(nav.header);
    });

    it(`copies ${MAX_SPEC_DEPTH} nested mappings and refuses one more`, () => {
        const nested = (levels: number): Record<string, unknown> => {
            const root: Record<string, unknown> = { kind: 'blog' };
            let node = root;
            for (let level = 1; level < levels; level += 1) {
                const child: Record<string, unknown> = {};
                node.child = child;
                node = child;
            }
            return root;
        };

        expect(copyWorksConfigSpec(nested(MAX_SPEC_DEPTH)).spec).toEqual(nested(MAX_SPEC_DEPTH));
        expect(copyWorksConfigSpec(nested(MAX_SPEC_DEPTH + 1))).toEqual({
            problem: `spec is nested deeper than ${MAX_SPEC_DEPTH} levels`,
        });
    });

    it(`refuses a spec of more than ${MAX_SPEC_VALUES} values`, () => {
        const spec = {
            kind: 'blog',
            list: Array.from({ length: MAX_SPEC_VALUES }, (_, index) => index),
        };

        expect(copyWorksConfigSpec(spec)).toEqual({
            problem: `spec holds more than ${MAX_SPEC_VALUES} values`,
        });
        expect(copyWorksConfigSpec({ kind: 'blog', list: [1, 2, 3] }).spec).toEqual({
            kind: 'blog',
            list: [1, 2, 3],
        });
    });

    it.each([[null], [undefined], ['blog'], [42], [['kind', 'blog']]])(
        'refuses %j, which is not a mapping',
        (value) => {
            expect(copyWorksConfigSpec(value)).toEqual({ problem: 'spec is not a mapping' });
        },
    );

    it('keeps a YAML 1.1 timestamp as its ISO string', () => {
        const spec = (
            yaml.parse('%YAML 1.1\n---\nspec:\n  kind: blog\n  since: 2026-01-01\n') as {
                spec: Record<string, unknown>;
            }
        ).spec;
        expect(spec.since).toBeInstanceOf(Date);

        expect(copyWorksConfigSpec(spec).spec).toEqual({
            kind: 'blog',
            since: '2026-01-01T00:00:00.000Z',
        });
    });

    it('leaves out values that are not mappings, lists, scalars or dates', () => {
        const spec = {
            kind: 'blog',
            when: new Date(Number.NaN),
            lookup: new Map([['a', 1]]),
            run: () => 'x',
            list: [1, () => 'x', 2],
            keep: { ok: true },
        };

        expect(copyWorksConfigSpec(spec).spec).toEqual({
            kind: 'blog',
            list: [1, 2],
            keep: { ok: true },
        });
    });

    it('accepts a mapping without a prototype, as some parsers build it', () => {
        const spec = Object.assign(Object.create(null) as Record<string, unknown>, {
            kind: 'blog',
            feed: { enabled: true },
        });

        expect(copyWorksConfigSpec(spec).spec).toEqual({ kind: 'blog', feed: { enabled: true } });
    });
});

describe('worksConfigSpecSource (whose spec a run follows)', () => {
    type Config = { kind?: string; spec?: unknown };
    const stored: Config = { kind: 'blog', spec: { generation: { posts_per_run: 2 } } };
    const imported: Config = { kind: 'blog', spec: { generation: { posts_per_run: 6 } } };

    it('follows the stored spec once there is one, whatever the import says', () => {
        expect(worksConfigSpecSource(stored, imported, 'blog')).toBe(stored);
        expect(worksConfigSpecSource(stored, null, 'blog')).toBe(stored);
    });

    it.each<[string, Config | null]>([
        ['no stored file', null],
        ['a stored file without a spec', { kind: 'blog' }],
        ['an empty stored spec', { kind: 'blog', spec: null }],
    ])('lets an import seed %s, with the spec the writer carries', (_label, without) => {
        expect(worksConfigSpecSource(without, imported, 'blog')).toEqual({
            kind: 'blog',
            spec: { kind: 'blog', generation: { posts_per_run: 6 } },
        });
        expect(hasWorksConfigSpec(without)).toBe(false);
    });

    it.each<[string, Config, string]>([
        // Neither the spec nor the file says which kind it is for.
        ['a spec for no kind', { spec: { generation: { posts_per_run: 6 } } }, 'blog'],
        [
            'a spec for another kind',
            { kind: 'website', spec: { generation: { posts_per_run: 6 } } },
            'blog',
        ],
        ['a Work kind an import does not create', imported, 'repo'],
    ])('does not follow %s, which the writer does not carry either', (_label, source, workKind) => {
        const withoutSpec: Config = { kind: 'blog' };
        expect(worksConfigSpecSource(withoutSpec, source, workKind)).toBe(withoutSpec);
        expect(importedSpecForWork(source, workKind).spec).toBeUndefined();
    });

    it('falls back to the stored file when nothing is imported', () => {
        const withoutSpec: Config = { kind: 'blog' };
        expect(worksConfigSpecSource(withoutSpec, undefined, 'blog')).toBe(withoutSpec);
        expect(worksConfigSpecSource(null, null, 'blog')).toBeNull();
    });
});
