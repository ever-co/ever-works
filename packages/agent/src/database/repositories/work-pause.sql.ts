/**
 * Work pause — the SQL a due scan adds so a paused Work's rows are never
 * claimed. Filtering in SQL (rather than skipping after the read) is what keeps
 * a paused row from holding a slot in every `ORDER BY … LIMIT n` batch; once
 * the Work is resumed its rows are simply overdue and claimed on the next tick.
 *
 * `workIdExpr` is the scanned row's Work id as the query builder writes it
 * (`task.workId`, `state.workId`); a row with no Work passes. The identifiers
 * are quoted because Postgres folds an unquoted camelCase name to lower case.
 */
export function notInPausedWorkSql(workIdExpr: string): string {
    return `NOT EXISTS (SELECT 1 FROM "works" "pw" WHERE "pw"."id" = ${workIdExpr} AND "pw"."pausedAt" IS NOT NULL)`;
}
