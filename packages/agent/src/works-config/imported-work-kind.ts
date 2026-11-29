import { normalizeWorkKind, type UserSelectableWorkKind } from '@ever-works/contracts';

/**
 * The kinds an import gives the Work it creates when the source's
 * `.works/works.yml` declares one (`kind:`): the generated kinds, whose data
 * repository an import copies (`data_repo`) or generates (`works_config`).
 *
 * Every other kind leaves the Work on the column default (`default`), as
 * every import did before:
 *
 *   - `repo` and `app` wrap code the platform did not generate. Each has a
 *     create path of its own that verifies or provisions that repository, and
 *     an import, which creates a new data repository, can do neither (the
 *     account import refuses `app` for the same reason).
 *   - `company`, `campaign` and `project` are minted only by their own flows.
 *   - `default` is the column default already.
 *
 * A new user-selectable kind is not importable until it is added here; the
 * spec next to this file fails until each selectable kind is listed either
 * here or as not importable.
 */
export const IMPORTABLE_WORK_KINDS = [
    'website',
    'landing-page',
    'blog',
    'directory',
    'awesome-repo',
    'knowledge-base',
    'store',
] as const satisfies readonly UserSelectableWorkKind[];

export type ImportableWorkKind = (typeof IMPORTABLE_WORK_KINDS)[number];

const IMPORTABLE_WORK_KIND_SET: ReadonlySet<string> = new Set<string>(IMPORTABLE_WORK_KINDS);

/**
 * The kind an imported Work takes from the `kind:` its source's
 * `.works/works.yml` declares, or `undefined` to keep the column default.
 *
 * Accepts anything (the value comes from a file in someone's repository) and
 * never throws: casing and the `landing` alias are normalized like everywhere
 * else (`normalizeWorkKind`), and an unknown, blank or non-string value, or a
 * kind an import may not create, gives `undefined` rather than failing the
 * import.
 */
export function resolveImportedWorkKind(value: unknown): ImportableWorkKind | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const kind = normalizeWorkKind(value);
    return IMPORTABLE_WORK_KIND_SET.has(kind) ? (kind as ImportableWorkKind) : undefined;
}
