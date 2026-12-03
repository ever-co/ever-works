import { MigrationInterface, QueryRunner, TableColumn } from 'typeorm';

/**
 * Work pause — a reversible "stop starting new work" switch on a Work.
 *
 * Entity: `packages/agent/src/entities/work.entity.ts` (`pausedAt`,
 * `pausedByUserId`, `pauseReason`).
 *
 * ## Why
 *
 * Agents, Missions, Goals, recurring Tasks and inbound triggers each have a
 * pause; a Work had none. Its own background work (scheduled item updates,
 * source validation, data-repository sync, an App Work's upstream sync, the
 * Task dispatch for its Tasks) kept starting with no way to hold it short of
 * deleting the schedule or the Work. Pausing a Work lets what is already
 * running finish and starts nothing new until a person resumes it.
 *
 * ## Three nullable columns
 *
 *  1. `works.pausedAt` (bigint epoch millis, like every `TimestampColumn` on
 *     the Work) — non-null = paused. Every autonomous start point keyed
 *     on a Work skips it. `NULL` reads as "not paused".
 *  2. `works.pausedByUserId` — who pressed Pause.
 *  3. `works.pauseReason` — the optional note from the pause dialog (500 max).
 *
 * **No backfill.** `NULL` on every existing row means "not paused", which is
 * exactly today's behaviour — nothing fires differently on deploy.
 *
 * Forward-only with existence guards so a partially applied database
 * converges; portable `TableColumn` DDL because CI and the e2e stack run
 * better-sqlite3 while production runs Postgres. `down()` drops exactly what
 * `up()` added, in reverse, re-reading the table between steps because sqlite
 * rebuilds the table on every column change.
 */
export class AddWorkPauseColumns1798340000000 implements MigrationInterface {
    name = 'AddWorkPauseColumns1798340000000';

    private static readonly COLUMNS: readonly TableColumn[] = [
        // `bigint` epoch millis: the Work entity's `TimestampColumn` convention.
        new TableColumn({ name: 'pausedAt', type: 'bigint', isNullable: true }),
        new TableColumn({ name: 'pausedByUserId', type: 'uuid', isNullable: true }),
        new TableColumn({ name: 'pauseReason', type: 'varchar', length: '500', isNullable: true }),
    ];

    public async up(queryRunner: QueryRunner): Promise<void> {
        for (const column of AddWorkPauseColumns1798340000000.COLUMNS) {
            // Re-read every time: on sqlite each addColumn rebuilt the table.
            const works = await queryRunner.getTable('works');
            // Ordering safety: a database without the table has nothing to pause.
            if (!works) return;
            if (!works.findColumnByName(column.name)) {
                await queryRunner.addColumn('works', new TableColumn({ ...column }));
            }
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        for (const column of [...AddWorkPauseColumns1798340000000.COLUMNS].reverse()) {
            const works = await queryRunner.getTable('works');
            if (!works) return;
            const existing = works.findColumnByName(column.name);
            if (existing) {
                await queryRunner.dropColumn('works', existing);
            }
        }
    }
}
