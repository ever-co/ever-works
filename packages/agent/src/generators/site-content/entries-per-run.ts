import { normalizeWorkKind } from '@ever-works/contracts';
import type { SiteContentProfile } from './generation-profile';

/**
 * The most entries one generation run writes, whatever `works.yml` asks for.
 * Each entry is one model call, so this bounds the cost of a run: twice the
 * largest built-in count (a knowledge base's first six articles, rounded up).
 */
export const MAX_ENTRIES_PER_RUN = 12;

/** The fewest entries a run that writes any can be asked for. */
export const MIN_ENTRIES_PER_RUN = 1;

/**
 * The `works.yml` setting (`spec.generation.<key>`) that sets how many
 * entries every run of a content kind writes. Its spec's `kind` is the
 * profile's name. A landing page writes no entries, so it has none.
 */
export const ENTRIES_PER_RUN_SETTING = {
    blog: 'posts_per_run',
    website: 'pages_per_run',
    'knowledge-base': 'articles_per_run',
} as const satisfies Partial<Record<SiteContentProfile, string>>;

/** The content profiles a `works.yml` per-run count applies to. */
export type EntriesPerRunProfile = keyof typeof ENTRIES_PER_RUN_SETTING;

/** The parts of a `works.yml` this reads: the raw file, or the parsed import summary. */
export interface EntriesPerRunSource {
    kind?: unknown;
    spec?: unknown;
}

/**
 * How many entries every run of a content kind writes, when its
 * `.works/works.yml` says so, else `undefined` (the built-in counts apply,
 * which differ between the first run and later ones):
 *
 * | kind             | setting                            | built-in (first / later run) |
 * | ---------------- | ---------------------------------- | ---------------------------- |
 * | `blog`           | `spec.generation.posts_per_run`    | 5 / 3 posts                  |
 * | `website`        | `spec.generation.pages_per_run`    | 4 / 2 pages                  |
 * | `knowledge-base` | `spec.generation.articles_per_run` | 6 / 3 articles               |
 *
 * Read like the rest of `works.yml`, which belongs to the member: a value
 * that is not a whole number of at least {@link MIN_ENTRIES_PER_RUN} is
 * ignored (the schema reports it as an error to `works validate`, it never
 * fails a run), and a larger one than {@link MAX_ENTRIES_PER_RUN} is capped
 * (the schema reports that too).
 *
 * A kind reads only its own setting (`ENTRIES_PER_RUN_SETTING`), and a `spec`
 * written for another kind (its `kind`, or the file's when `spec` omits it)
 * is not read.
 */
export function readEntriesPerRun(
    profile: SiteContentProfile,
    source: EntriesPerRunSource | null | undefined,
): number | undefined {
    if (!isEntriesPerRunProfile(profile) || !isRecord(source) || !isRecord(source.spec)) {
        return undefined;
    }
    const spec = source.spec;
    // An empty `kind:` (YAML null) declares nothing; any other value that is
    // not this profile's kind, a non-string included, means the spec is
    // another kind's.
    const declaredKind = spec.kind ?? source.kind;
    if (
        declaredKind !== undefined &&
        declaredKind !== null &&
        (typeof declaredKind !== 'string' || normalizeWorkKind(declaredKind) !== profile)
    ) {
        return undefined;
    }
    const generation = spec.generation;
    if (!isRecord(generation)) {
        return undefined;
    }
    const value = generation[ENTRIES_PER_RUN_SETTING[profile]];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN_ENTRIES_PER_RUN) {
        return undefined;
    }
    return Math.min(value, MAX_ENTRIES_PER_RUN);
}

function isEntriesPerRunProfile(profile: SiteContentProfile): profile is EntriesPerRunProfile {
    return Object.hasOwn(ENTRIES_PER_RUN_SETTING, profile);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
