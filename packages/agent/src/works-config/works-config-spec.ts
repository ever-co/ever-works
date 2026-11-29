/**
 * A safe, plain copy of a `.works/works.yml` `spec` block.
 *
 * `spec` comes from a file in someone's repository (an import reads it from
 * the source repository), and `yaml.parse` hands it over as built from the
 * document, which is not always a plain tree:
 *
 *   - a YAML alias that points into its own anchor (`spec: &a { self: *a }`)
 *     makes the object refer to itself, so any walk over it that does not
 *     track where it has been never ends (a stack overflow), and a JSON copy
 *     of it (a background-job payload, an API answer) throws;
 *   - a `__proto__:` / `constructor:` / `prototype:` mapping key surfaces as
 *     an own property, the classic recursive-merge prototype-pollution
 *     vector once the object is merged into another.
 *
 * The copy keeps every other key (the platform preserves keys it does not
 * understand, so a file written by a newer build survives an older one),
 * drops those three keys at any depth, and refuses a `spec` that refers to
 * itself or is larger than any real one, so that nothing downstream has to
 * guard against either. Repeated (non-recursive) aliases are copied out in
 * full, within the same size limit.
 */

/** Deepest nesting a copied `spec` may have; a real one is a few levels deep. */
export const MAX_SPEC_DEPTH = 32;

/** Most values (mappings, lists and scalars) a copied `spec` may hold; a real one holds tens. */
export const MAX_SPEC_VALUES = 10_000;

const DANGEROUS_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export type WorksConfigSpecCopy =
    | { spec: Record<string, unknown>; problem?: undefined }
    | { spec?: undefined; problem: string };

class SpecCopyRefused extends Error {}

/**
 * Copy `value`, a `spec` block, into a plain tree of mappings, lists and
 * scalars. Never throws: a value that is not a mapping, refers to itself, or
 * is too deep or too large gives `{ problem }` (a sentence for a warning)
 * instead of a copy. A date (a YAML 1.1 timestamp) becomes its ISO string;
 * any other value that is not a mapping, list or scalar (a YAML 1.1 `!!set`
 * or `!!omap`, a function) is left out.
 */
export function copyWorksConfigSpec(value: unknown): WorksConfigSpecCopy {
    if (!isPlainMapping(value)) {
        return { problem: 'spec is not a mapping' };
    }

    let values = 0;
    // The mappings and lists on the path from the root to the value being
    // copied: meeting one of them again is a cycle. A value reached twice by
    // two different paths (a repeated alias) is not on the path, so it is
    // simply copied twice.
    const path = new Set<object>();

    const copy = (node: unknown, depth: number): unknown => {
        values += 1;
        if (values > MAX_SPEC_VALUES) {
            throw new SpecCopyRefused(`spec holds more than ${MAX_SPEC_VALUES} values`);
        }
        if (
            node === null ||
            typeof node === 'string' ||
            typeof node === 'number' ||
            typeof node === 'boolean'
        ) {
            return node;
        }
        if (typeof node !== 'object') {
            return undefined;
        }
        if (node instanceof Date) {
            return Number.isNaN(node.getTime()) ? undefined : node.toISOString();
        }
        if (depth >= MAX_SPEC_DEPTH) {
            throw new SpecCopyRefused(`spec is nested deeper than ${MAX_SPEC_DEPTH} levels`);
        }
        if (path.has(node)) {
            throw new SpecCopyRefused('spec refers to itself (a recursive YAML alias)');
        }
        path.add(node);
        try {
            if (Array.isArray(node)) {
                const list: unknown[] = [];
                for (const entry of node) {
                    const copied = copy(entry, depth + 1);
                    if (copied !== undefined) {
                        list.push(copied);
                    }
                }
                return list;
            }
            if (!isPlainMapping(node)) {
                return undefined;
            }
            const mapping: Record<string, unknown> = {};
            for (const key of Object.keys(node)) {
                if (DANGEROUS_KEYS.has(key)) {
                    continue;
                }
                const copied = copy(node[key], depth + 1);
                if (copied !== undefined) {
                    mapping[key] = copied;
                }
            }
            return mapping;
        } finally {
            path.delete(node);
        }
    };

    try {
        return { spec: copy(value, 0) as Record<string, unknown> };
    } catch (error) {
        return {
            problem: error instanceof SpecCopyRefused ? error.message : 'spec could not be copied',
        };
    }
}

function isPlainMapping(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

/**
 * Whether a `works.yml` (the raw file or a parsed summary) has a `spec` block
 * of its own. An empty `spec:` (YAML null) has none.
 */
export function hasWorksConfigSpec(config: { spec?: unknown } | null | undefined): boolean {
    return config?.spec !== undefined && config?.spec !== null;
}

/**
 * The `works.yml` whose `spec` a run follows, one rule for every run: the
 * data repository's own once it has a `spec`; an imported file's only while
 * the data repository has none (the writer then writes the imported `spec`
 * in, so every later run reads that same one). The writer keeps a stored
 * `spec` by the same rule (`hasWorksConfigSpec`), so a run never follows one
 * `spec` and writes another.
 */
export function worksConfigSpecSource<T extends { spec?: unknown }>(
    stored: T | null | undefined,
    imported: T | null | undefined,
): T | null {
    if (hasWorksConfigSpec(stored)) {
        return stored ?? null;
    }
    return imported ?? stored ?? null;
}
