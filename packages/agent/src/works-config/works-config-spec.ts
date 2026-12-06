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

import { resolveImportedWorkKind } from './imported-work-kind';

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

/** The parts of a `works.yml` (raw file or parsed summary) the `spec` rule reads. */
export interface WorksConfigSpecHolder {
    kind?: unknown;
    spec?: unknown;
}

export type ImportedSpecCarry =
    | { spec: Record<string, unknown>; problem?: undefined }
    | { spec?: undefined; problem?: string };

/**
 * The `spec` an imported `works.yml` carries into the data repository of a
 * Work of `workKind`, or none (`problem` says why a `spec` that is there is
 * not carried).
 *
 * Carried only for the kind it was written for, and only when that is the
 * Work's kind: its own `kind:`, else the imported file's root `kind:` (a
 * `spec` need not repeat it). A `spec` that names another kind, or none, is
 * dropped rather than relabelled, since its keys mean something only for its
 * own kind (a Repository Work's `tasks.checks` must never become a blog's
 * settings). It is carried with its `kind:` set to the Work's, so the file
 * says which kind it is for even when the source left it to the root. A Work
 * of a kind an import does not create (`default`, `repo`, …) gets none.
 *
 * The copy is a plain tree (see `copyWorksConfigSpec`): no prototype keys,
 * never a `spec` that refers to itself or is larger than a real one.
 */
export function importedSpecForWork(
    imported: WorksConfigSpecHolder | null | undefined,
    workKind: string | null | undefined,
): ImportedSpecCarry {
    if (!hasWorksConfigSpec(imported)) {
        return {};
    }
    const kind = resolveImportedWorkKind(workKind);
    if (!kind) {
        return {};
    }
    const copied = copyWorksConfigSpec(imported!.spec);
    if (!copied.spec) {
        return { problem: copied.problem };
    }
    const { kind: ownKind, ...settings } = copied.spec;
    const declaredKind = ownKind === undefined || ownKind === null ? imported!.kind : ownKind;
    if (resolveImportedWorkKind(declaredKind) !== kind) {
        return {
            problem:
                `it is written for kind ${String(JSON.stringify(declaredKind ?? null)).slice(0, 64)}, ` +
                `and the Work is a ${kind}`,
        };
    }
    return { spec: { kind, ...settings } };
}

/**
 * The `works.yml` whose `spec` a run of a Work of `workKind` follows, one
 * rule for every run: the data repository's own once it has a `spec`; an
 * imported file's only while the data repository has none, and only the
 * `spec` the writer carries into it ({@link importedSpecForWork}), so every
 * later run reads that same one. A run never follows one `spec` and writes
 * another.
 */
export function worksConfigSpecSource(
    stored: WorksConfigSpecHolder | null | undefined,
    imported: WorksConfigSpecHolder | null | undefined,
    workKind: string | null | undefined,
): WorksConfigSpecHolder | null {
    if (hasWorksConfigSpec(stored)) {
        return stored ?? null;
    }
    const carried = importedSpecForWork(imported, workKind).spec;
    if (carried) {
        return { kind: carried.kind, spec: carried };
    }
    return stored ?? null;
}
