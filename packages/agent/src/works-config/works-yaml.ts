import { parse } from 'yaml';

/**
 * Reading `.works/works.yml` and `site.yml` safely.
 *
 * Both files come from a Git repository someone else may control (an import
 * reads the source repository's), and `yaml.parse` with its defaults trusts
 * the document more than these files deserve:
 *
 *   - a `%YAML 1.1` directive switches the document to the YAML 1.1 schema,
 *     whose `<<` merge key is expanded while the document is read; a merge
 *     key that points into its own anchor (`spec: &a {<<: *a}`) expands
 *     forever and overflows the stack inside the parser. The 1.1 schema also
 *     reads `y` / `no` / `on` as booleans and dates as `Date` objects;
 *   - an alias that points into its own anchor (`spec: &a { self: *a }`)
 *     builds an object that contains itself, so every walk over it that does
 *     not track where it has been never ends, and a JSON copy of it throws;
 *   - a `__proto__:` / `constructor:` / `prototype:` key surfaces as an own
 *     property, the classic recursive-merge prototype-pollution vector.
 *
 * {@link parseWorksYaml} reads every document with the YAML 1.2 core schema
 * and no merge keys (what a document without a `%YAML` directive already
 * gets, so an ordinary file reads exactly as before), refuses a document
 * that refers to itself or nests deeper than any real one, and drops those
 * three keys at any depth. Repeated (non-recursive) aliases stay allowed.
 */

/** The options every read of a `works.yml` or `site.yml` uses, `parseDocument` included. */
export const WORKS_YAML_OPTIONS = { schema: 'core', merge: false } as const;

/** Deepest nesting a `works.yml` or `site.yml` may have; a real one is a few levels deep. */
export const MAX_WORKS_YAML_DEPTH = 64;

const DANGEROUS_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * A `works.yml` or `site.yml` that parses as YAML but is refused: it refers
 * to itself, or nests or expands beyond any real file. Its message names the
 * file and the reason.
 */
export class WorksYamlRefusedError extends Error {
    constructor(
        readonly file: string,
        /** `RECURSIVE_ALIAS` or `TOO_DEEP`. */
        readonly code: 'RECURSIVE_ALIAS' | 'TOO_DEEP',
        readonly reason: string,
    ) {
        super(`${file} ${reason}`);
        this.name = 'WorksYamlRefusedError';
    }
}

/**
 * Parse a `.works/works.yml` or `site.yml` (see the module comment). Throws
 * the parser's own error for text that is not valid YAML, and a
 * {@link WorksYamlRefusedError} for a document that is refused.
 *
 * @param file - the file's name, for the error message.
 */
export function parseWorksYaml(text: string, file = '.works/works.yml'): unknown {
    let value: unknown;
    try {
        value = parse(text, WORKS_YAML_OPTIONS);
    } catch (error) {
        // The parser's own recursion (a document nested thousands of levels deep).
        if (error instanceof RangeError) {
            throw new WorksYamlRefusedError(file, 'TOO_DEEP', 'is nested too deeply to read');
        }
        throw error;
    }
    assertWorksYamlTree(value, file);
    return value;
}

/**
 * Walk a parsed `works.yml` / `site.yml` once, depth first: refuse a mapping
 * or list met again on the path that leads to it (a recursive alias) or
 * nested deeper than `maxDepth`, and delete the prototype keys unless told
 * not to. A value reached again by another path (a repeated alias) has been
 * checked already. For a caller that parses the document itself (to keep
 * positions or comments) with {@link WORKS_YAML_OPTIONS}.
 */
export function assertWorksYamlTree(
    root: unknown,
    file: string,
    options: { maxDepth?: number; stripPrototypeKeys?: boolean } = {},
): void {
    const maxDepth = options.maxDepth ?? MAX_WORKS_YAML_DEPTH;
    const strip = options.stripPrototypeKeys ?? true;
    const onPath = new Set<object>();
    const checked = new WeakSet<object>();

    const visit = (node: unknown, depth: number): void => {
        if (!node || typeof node !== 'object' || checked.has(node)) {
            return;
        }
        if (onPath.has(node)) {
            throw new WorksYamlRefusedError(
                file,
                'RECURSIVE_ALIAS',
                'has a YAML alias that refers to its own anchor (a recursive alias), which no real file needs',
            );
        }
        if (depth >= maxDepth) {
            throw new WorksYamlRefusedError(
                file,
                'TOO_DEEP',
                `is nested deeper than ${maxDepth} levels`,
            );
        }
        onPath.add(node);
        if (Array.isArray(node)) {
            for (const entry of node) visit(entry, depth + 1);
        } else if (!(node instanceof Date)) {
            const record = node as Record<string, unknown>;
            for (const key of Object.keys(record)) {
                if (strip && DANGEROUS_KEYS.has(key)) {
                    delete record[key];
                    continue;
                }
                visit(record[key], depth + 1);
            }
        }
        onPath.delete(node);
        checked.add(node);
    };

    visit(root, 0);
}
