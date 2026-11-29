import { normalizeWorkKind } from '@ever-works/contracts';
import type { SiteContentProfile } from './generation-profile';

/**
 * The most entries one generation run writes, whatever `works.yml` asks for.
 * Each entry is one model call, so this bounds the cost of a run: twice the
 * largest built-in count (a knowledge base's first six articles, rounded up).
 */
export const MAX_ENTRIES_PER_RUN = 12;

/** The parts of a `works.yml` this reads: the raw file, or the parsed import summary. */
export interface EntriesPerRunSource {
    kind?: unknown;
    spec?: unknown;
}

/**
 * How many posts every run of a blog writes, when its `.works/works.yml`
 * says so (`spec.generation.posts_per_run`), else `undefined` (the built-in
 * counts apply: 5 on the first run, 3 on each later one).
 *
 * Read like the rest of `works.yml`, which belongs to the member: a value
 * that is not a whole number of at least 1 is ignored (the schema reports it
 * as an error to `works validate`, it never fails a run), and a larger one is
 * capped at {@link MAX_ENTRIES_PER_RUN}.
 *
 * Only a blog has the setting (`blogSpec` in `works-config.schema.ts`). A
 * `spec` written for another kind (its `kind`, or the file's when `spec`
 * omits it) is not read.
 */
export function readEntriesPerRun(
    profile: SiteContentProfile,
    source: EntriesPerRunSource | null | undefined,
): number | undefined {
    if (profile !== 'blog' || !isRecord(source) || !isRecord(source.spec)) {
        return undefined;
    }
    const spec = source.spec;
    // An empty `kind:` (YAML null) declares nothing; any other value that is
    // not a blog's kind, a non-string included, means the spec is not a blog's.
    const declaredKind = spec.kind ?? source.kind;
    if (
        declaredKind !== undefined &&
        declaredKind !== null &&
        (typeof declaredKind !== 'string' || normalizeWorkKind(declaredKind) !== 'blog')
    ) {
        return undefined;
    }
    const generation = spec.generation;
    if (!isRecord(generation)) {
        return undefined;
    }
    const value = generation.posts_per_run;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
        return undefined;
    }
    return Math.min(value, MAX_ENTRIES_PER_RUN);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
