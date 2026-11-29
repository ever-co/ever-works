import * as yaml from 'yaml';
import {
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

    it('reads an ordinary works.yml exactly as yaml.parse does', () => {
        const text = [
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
        ].join('\n');

        expect(parseWorksYaml(text)).toEqual(yaml.parse(text));
    });

    it('refuses a YAML 1.1 merge key that points into its own anchor, without overflowing the stack', () => {
        const text = '%YAML 1.1\n---\nkind: blog\nspec: &a {<<: *a}\n';
        // What every read did before: the parser itself never returns.
        expect(() => yaml.parse(text)).toThrow(RangeError);

        const error = refusal(text);

        expect(error.code).toBe('RECURSIVE_ALIAS');
        expect(error.message).toMatch(
            /^\.works\/works\.yml has a YAML alias that refers to its own anchor/,
        );
    });

    it('refuses an alias that points into its own anchor, naming the file', () => {
        const error = refusal('name: Kiln\nmetadata: &a\n  self: *a\n', 'site.yml');

        expect(error).toMatchObject({ code: 'RECURSIVE_ALIAS', file: 'site.yml' });
        expect(error.message).toMatch(/^site\.yml has a YAML alias/);
    });

    it('keeps repeated aliases that are not recursive', () => {
        const parsed = parseWorksYaml(
            'base: &b\n  cadence: weekly\nfirst: *b\nsecond:\n  inner: *b\n',
        ) as Record<string, unknown>;

        expect(parsed).toEqual({
            base: { cadence: 'weekly' },
            first: { cadence: 'weekly' },
            second: { inner: { cadence: 'weekly' } },
        });
    });

    it('reads a YAML 1.1 document with the 1.2 core schema: no merge, no 1.1 booleans or dates', () => {
        const parsed = parseWorksYaml(
            '%YAML 1.1\n---\nbase: &b {x: 1}\nspec: {<<: *b, y: 2}\non: 2001-12-14\n',
        );

        expect(parsed).toEqual({
            base: { x: 1 },
            spec: { '<<': { x: 1 }, y: 2 },
            on: '2001-12-14',
        });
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

    it('lets a caller that parses the document itself check the tree, keeping prototype keys', () => {
        const cyclic: Record<string, unknown> = { a: 1 };
        cyclic.self = cyclic;
        expect(() =>
            assertWorksYamlTree(cyclic, 'works.yml', { stripPrototypeKeys: false }),
        ).toThrow(WorksYamlRefusedError);

        const withProto = JSON.parse('{"__proto__": {"x": 1}, "a": 1}');
        assertWorksYamlTree(withProto, 'works.yml', { stripPrototypeKeys: false });
        expect(Object.keys(withProto)).toEqual(['__proto__', 'a']);
    });
});
