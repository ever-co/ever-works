/** Upper bound for an `offset` query so it always fits what the database accepts. */
export const MAX_QUERY_OFFSET = 1_000_000;

/**
 * Parse an integer query value, falling back to `fallback` when it is not a
 * number (`abc`, empty) and clamping to `[min, max]`. A raw `parseInt` yields
 * `NaN` or a negative number, which the query builder rejects with a 500.
 */
export function clampQueryInt(
    raw: string | undefined,
    fallback: number,
    min: number,
    max: number,
): number {
    const parsed = Number.parseInt(String(raw ?? ''), 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
}
