import { isAlias, isPair, isScalar, parseDocument, visit, type Document } from 'yaml';

/**
 * Reading `.works/works.yml` and `site.yml` safely.
 *
 * Both files come from a Git repository someone else may control (an import
 * reads the source repository's), and `yaml.parse` trusts the document more
 * than these files deserve:
 *
 *   - an alias that points into its own anchor (`spec: &a { self: *a }`)
 *     builds an object that contains itself, so every walk over it that does
 *     not track where it has been never ends, and a JSON copy of it throws;
 *   - as the value of a merge key (`spec: &a {<<: *a}`, with `%YAML 1.1` or
 *     an explicit `!!merge` tag) the same alias is expanded forever while the
 *     document is read, and the parser itself overflows the stack;
 *   - a `__proto__:` / `constructor:` / `prototype:` key surfaces as an own
 *     property, the classic recursive-merge prototype-pollution vector.
 *
 * {@link parseWorksYaml} reads a document exactly as `yaml.parse` does (same
 * schema, the `%YAML` directive honoured), except that an alias pointing into
 * its own anchor is found before the document is turned into values: it is
 * refused, or, for a caller that must keep going, left out and reported. A
 * document that still nests or expands beyond any real file is refused, and
 * the prototype keys are dropped at any depth. Repeated (non-recursive)
 * aliases and ordinary merge keys stay allowed.
 */

/** Deepest nesting a `works.yml` or `site.yml` may have; a real one is a few levels deep. */
export const MAX_WORKS_YAML_DEPTH = 64;

const DANGEROUS_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export type WorksYamlRefusal = 'RECURSIVE_ALIAS' | 'TOO_DEEP' | 'TOO_LARGE';

/**
 * A `works.yml` or `site.yml` that is valid YAML but is refused: it refers to
 * itself, or nests or expands beyond any real file. Its message names the
 * file and the reason.
 */
export class WorksYamlRefusedError extends Error {
    constructor(
        readonly file: string,
        readonly code: WorksYamlRefusal,
        readonly reason: string,
    ) {
        super(`${file} ${reason}`);
        this.name = 'WorksYamlRefusedError';
    }
}

const recursiveAliasError = (file: string, at: string) =>
    new WorksYamlRefusedError(
        file,
        'RECURSIVE_ALIAS',
        `has a YAML alias that refers to its own anchor (a recursive alias, at ${at}), which no real file needs`,
    );

export interface ParseWorksYamlOptions {
    /**
     * `refuse` (the default) throws a {@link WorksYamlRefusedError} for an
     * alias that points into its own anchor. `drop` leaves each such alias out
     * (with its key, or its list entry) and reads the rest of the file: for a
     * reader that must keep going on the member's own file, which then calls
     * `onDropped` with where each one was.
     */
    recursiveAliases?: 'refuse' | 'drop';
    onDropped?: (paths: string[]) => void;
}

/**
 * Parse a `.works/works.yml` or `site.yml` (see the module comment). Throws
 * the parser's own error for text that is not valid YAML, and a
 * {@link WorksYamlRefusedError} for a document that is refused.
 *
 * @param file - the file's name, for the error message.
 */
export function parseWorksYaml(
    text: string,
    file = '.works/works.yml',
    options: ParseWorksYamlOptions = {},
): unknown {
    let document: Document.Parsed;
    try {
        document = parseDocument(text);
    } catch (error) {
        throw asRefusal(error, file);
    }
    if (document.errors.length > 0) {
        throw document.errors[0];
    }

    if (options.recursiveAliases === 'drop') {
        const dropped = dropRecursiveAliases(document);
        if (dropped.length > 0) options.onDropped?.(dropped);
    } else {
        assertNoRecursiveAlias(document, file);
    }

    let value: unknown;
    try {
        value = document.toJS();
    } catch (error) {
        throw asRefusal(error, file);
    }
    assertWorksYamlTree(value, file);
    return value;
}

/**
 * Refuse a parsed document with an alias that points into its own anchor,
 * before it is turned into values (where a merge of it never ends). For a
 * caller that parses the document itself, to keep positions or comments.
 */
export function assertNoRecursiveAlias(document: Document, file: string): void {
    visit(document, {
        Alias(_key, alias, path) {
            if (isRecursive(document, alias, path)) {
                throw recursiveAliasError(file, describePath(path));
            }
        },
    });
}

/** Leave out every alias that points into its own anchor; answers where each one was. */
function dropRecursiveAliases(document: Document): string[] {
    const dropped: string[] = [];
    visit(document, {
        // An alias that is a key or value of a mapping entry: the whole entry
        // goes (a merge key with no source left would not read at all).
        Pair(_key, pair, path) {
            const parts = [pair.key, pair.value];
            if (
                parts.some((part) => isAlias(part) && isRecursive(document, part, [...path, pair]))
            ) {
                dropped.push(describePath([...path, pair]));
                return visit.REMOVE;
            }
            return undefined;
        },
        // An alias that is a list entry.
        Alias(_key, alias, path) {
            if (isRecursive(document, alias, path)) {
                dropped.push(describePath(path));
                return visit.REMOVE;
            }
            return undefined;
        },
    });
    return dropped;
}

function isRecursive(document: Document, alias: unknown, path: readonly unknown[]): boolean {
    if (!isAlias(alias)) return false;
    const target = alias.resolve(document);
    return target !== undefined && path.includes(target);
}

/** `spec.generation.<<` for the mapping entries on the way to a node, `(root)` for none. */
function describePath(path: readonly unknown[]): string {
    const keys = path
        .filter(isPair)
        .map((pair) => (isScalar(pair.key) ? keyName(pair.key.value) : '?'));
    return keys.length > 0 ? keys.join('.') : '(root)';
}

/** A merge key's value is the symbol `<<`. */
const keyName = (value: unknown): string =>
    typeof value === 'symbol' ? (value.description ?? '?') : String(value);

function asRefusal(error: unknown, file: string): unknown {
    // The parser's own recursion (a document nested thousands of levels deep).
    if (error instanceof RangeError) {
        return new WorksYamlRefusedError(file, 'TOO_DEEP', 'is nested too deeply to read');
    }
    // `toJS`'s alias limit (a document whose aliases expand exponentially).
    if (error instanceof ReferenceError && /alias count/i.test(error.message)) {
        return new WorksYamlRefusedError(
            file,
            'TOO_LARGE',
            'expands its aliases beyond any real file',
        );
    }
    return error;
}

/**
 * Walk the values of a parsed `works.yml` / `site.yml` once, depth first:
 * refuse a mapping or list met again on the path that leads to it (a
 * recursive alias, already refused or left out above; this is the safety
 * net) or nested deeper than `maxDepth`, and delete the prototype keys
 * unless told not to. A value reached again by another path (a repeated
 * alias) has been checked already.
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

    const visitValue = (node: unknown, depth: number): void => {
        if (!node || typeof node !== 'object' || checked.has(node)) {
            return;
        }
        if (onPath.has(node)) {
            throw recursiveAliasError(file, 'a value that contains itself');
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
            for (const entry of node) visitValue(entry, depth + 1);
        } else if (!(node instanceof Date)) {
            const record = node as Record<string, unknown>;
            for (const key of Object.keys(record)) {
                if (strip && DANGEROUS_KEYS.has(key)) {
                    delete record[key];
                    continue;
                }
                visitValue(record[key], depth + 1);
            }
        }
        onPath.delete(node);
        checked.add(node);
    };

    visitValue(root, 0);
}
