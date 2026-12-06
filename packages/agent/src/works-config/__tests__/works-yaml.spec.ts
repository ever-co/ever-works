import * as yaml from 'yaml';
import {
    assertNoRecursiveAlias,
    assertWorksYamlTree,
    MAX_WORKS_YAML_DEPTH,
    parseWorksYaml,
    WorksYamlRefusedError,
} from '../works-yaml';

describe('parseWorksYaml', () => {
    const refusal = (text: string, file?: string): WorksYamlRefusedError => {
        try {
            parseWorksYaml(text, file);
        } catch (error) {
            if (error instanceof WorksYamlRefusedError) return error;
            throw error;
        }
        throw new Error('the file was not refused');
    };

    const SELF_MERGE_1_1 = '%YAML 1.1\n---\nkind: blog\nspec: &a {<<: *a}\n';
    const SELF_MERGE_TAGGED = 'kind: blog\nspec: &a {!!merge <<: *a}\n';

    it.each([
        [
            'an ordinary works.yml',
            [
                'name: Kiln',
                'kind: blog',
                'schedule:',
                '  cadence: weekly',
                'spec:',
                '  kind: blog',
                '  generation:',
                '    posts_per_run: 3',
                'tags: [a, b]',
                '',
            ].join('\n'),
        ],
        // The directive is honoured: merge keys merge, `y` is a 1.1 boolean.
        [
            'a YAML 1.1 document with a merge key',
            '%YAML 1.1\n---\nbase: &b {x: 1}\nspec: {<<: *b, y: 2}\n',
        ],
        ['repeated aliases', 'base: &b\n  cadence: weekly\nfirst: *b\nsecond:\n  inner: *b\n'],
    ])('reads %s exactly as yaml.parse does', (_label, text) => {
        expect(parseWorksYaml(text)).toEqual(yaml.parse(text));
    });

    it.each([
        ['a YAML 1.1 merge key', SELF_MERGE_1_1],
        ['an explicit !!merge key', SELF_MERGE_TAGGED],
    ])(
        'refuses %s that points into its own anchor, without overflowing the stack',
        (_label, text) => {
            // What every read did before: the parser itself never returns a
            // value. yaml < 2.9 overflowed the stack (RangeError); 2.9 stops at
            // its alias limit first (ReferenceError "Excessive alias count").
            expect(() => yaml.parse(text)).toThrow(/Maximum call stack|Excessive alias count/);

            const error = refusal(text);

            expect(error.code).toBe('RECURSIVE_ALIAS');
            expect(error.message).toMatch(
                /^\.works\/works\.yml has a YAML alias that refers to its own anchor \(a recursive alias, at spec\.<<\)/,
            );
        },
    );

    it('refuses an alias that points into its own anchor, naming the file and where', () => {
        const error = refusal('name: Kiln\nmetadata: &a\n  list:\n    - *a\n', 'site.yml');

        expect(error).toMatchObject({ code: 'RECURSIVE_ALIAS', file: 'site.yml' });
        expect(error.message).toMatch(/^site\.yml has a YAML alias .*at metadata\.list\)/);
    });

    it('can leave each recursive alias out instead, keeping the rest of the file', () => {
        const onDropped = jest.fn();
        const read = (text: string) =>
            parseWorksYaml(text, undefined, { recursiveAliases: 'drop', onDropped });

        expect(read(`${SELF_MERGE_1_1}name: Kiln\n`)).toEqual({
            kind: 'blog',
            spec: {},
            name: 'Kiln',
        });
        expect(onDropped).toHaveBeenLastCalledWith(['spec.<<']);
        expect(read('name: Kiln\nmetadata: &a\n  note: hi\n  self: *a\n  list: [1, *a]\n')).toEqual(
            { name: 'Kiln', metadata: { note: 'hi', list: [1] } },
        );
        expect(onDropped).toHaveBeenLastCalledWith(['metadata.self', 'metadata.list']);

        onDropped.mockClear();
        expect(read('name: Kiln\n')).toEqual({ name: 'Kiln' });
        expect(onDropped).not.toHaveBeenCalled();
    });

    it('refuses a document whose aliases expand beyond any real file', () => {
        const laughs = [
            'a: &a [x, x, x, x, x, x, x, x, x, x]',
            'b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]',
            'c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]',
            'd: &d [*c, *c, *c, *c, *c, *c, *c, *c, *c, *c]',
            '',
        ].join('\n');

        expect(refusal(laughs)).toMatchObject({ code: 'TOO_LARGE' });
    });

    it('drops __proto__, constructor and prototype keys at any depth', () => {
        const parsed = parseWorksYaml(
            [
                'name: Kiln',
                '__proto__:',
                '  polluted: true',
                'spec:',
                '  constructor: x',
                '  generation:',
                '    prototype: y',
                '    posts_per_run: 2',
                '',
            ].join('\n'),
        ) as Record<string, unknown>;

        expect(parsed).toEqual({ name: 'Kiln', spec: { generation: { posts_per_run: 2 } } });
        expect(Object.prototype.hasOwnProperty.call(parsed, '__proto__')).toBe(false);
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    it(`refuses a file nested deeper than ${MAX_WORKS_YAML_DEPTH} levels`, () => {
        const deep =
            'a:\n' +
            Array.from(
                { length: MAX_WORKS_YAML_DEPTH + 4 },
                (_, i) => `${' '.repeat((i + 1) * 2)}b:`,
            ).join('\n') +
            ' 1\n';

        expect(refusal(deep)).toMatchObject({ code: 'TOO_DEEP' });
    });

    it('throws the parser error for text that is not YAML', () => {
        expect(() => parseWorksYaml('name: [unclosed\n')).toThrow(yaml.YAMLParseError);
    });

    it('lets a caller that parses the document itself refuse a recursive alias before expanding it', () => {
        expect(() =>
            assertNoRecursiveAlias(yaml.parseDocument(SELF_MERGE_1_1), 'works.yml'),
        ).toThrow(WorksYamlRefusedError);
        expect(() =>
            assertNoRecursiveAlias(yaml.parseDocument('base: &b {x: 1}\nother: *b\n'), 'works.yml'),
        ).not.toThrow();
    });

    it('checks a value tree for cycles, and can keep prototype keys', () => {
        const cyclic: Record<string, unknown> = { a: 1 };
        cyclic.self = cyclic;
        expect(() => assertWorksYamlTree(cyclic, 'works.yml')).toThrow(WorksYamlRefusedError);

        const withProto = JSON.parse('{"__proto__": {"x": 1}, "a": 1}');
        assertWorksYamlTree(withProto, 'works.yml', { stripPrototypeKeys: false });
        expect(Object.keys(withProto)).toEqual(['__proto__', 'a']);
    });
});
