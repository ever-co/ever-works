import { DataSource } from 'typeorm';
import { AddWorkPauseColumns1798340000000 } from '../1798340000000-AddWorkPauseColumns';

/** `works.pausedAt` / `pausedByUserId` / `pauseReason`: additive, nullable, no backfill, reversible. */
describe('AddWorkPauseColumns1798340000000', () => {
    let dataSource: DataSource;
    const migration = new AddWorkPauseColumns1798340000000();
    const NEW_COLUMNS = ['pausedAt', 'pausedByUserId', 'pauseReason'];

    type ColumnInfo = { name: string; type: string; notnull: number; dflt_value: string | null };
    const columns = async (): Promise<ColumnInfo[]> =>
        (await dataSource.query(`PRAGMA table_info("works")`)) as ColumnInfo[];
    const run = async (direction: 'up' | 'down') => {
        const runner = dataSource.createQueryRunner();
        await migration[direction](runner);
        await runner.release();
    };

    beforeEach(async () => {
        dataSource = new DataSource({
            type: 'better-sqlite3',
            database: ':memory:',
            entities: [],
            synchronize: false,
        });
        await dataSource.initialize();
        await dataSource.query(`
            CREATE TABLE "works" (
                "id" varchar PRIMARY KEY NOT NULL,
                "name" varchar NOT NULL,
                "status" varchar(32) NOT NULL DEFAULT ('active')
            )
        `);
        await dataSource.query(`INSERT INTO "works" ("id", "name") VALUES ('w1', 'Awesome')`);
    });

    afterEach(async () => {
        if (dataSource?.isInitialized) await dataSource.destroy();
    });

    it('adds three nullable, default-free columns and leaves existing Works running (NULL)', async () => {
        const before = await columns();

        await run('up');

        const after = await columns();
        for (const name of NEW_COLUMNS) {
            const column = after.find((candidate) => candidate.name === name);
            expect(column).toBeDefined();
            expect(column?.notnull).toBe(0);
            expect(column?.dflt_value).toBeNull();
        }
        expect(after.find((c) => c.name === 'pauseReason')?.type.toLowerCase()).toBe(
            'varchar(500)',
        );
        // No other column changed.
        expect(after.filter((candidate) => !NEW_COLUMNS.includes(candidate.name))).toEqual(before);
        expect(
            await dataSource.query(
                `SELECT "pausedAt", "pausedByUserId", "pauseReason" FROM "works"`,
            ),
        ).toEqual([{ pausedAt: null, pausedByUserId: null, pauseReason: null }]);
    });

    it('is idempotent and reversible: down() drops only the new columns', async () => {
        const before = await columns();

        await run('up');
        await expect(run('up')).resolves.toBeUndefined();
        await run('down');

        expect(await columns()).toEqual(before);
        await expect(run('down')).resolves.toBeUndefined();
        expect(await dataSource.query(`SELECT "id", "name" FROM "works"`)).toEqual([
            { id: 'w1', name: 'Awesome' },
        ]);
    });

    it('does nothing when the works table does not exist yet', async () => {
        await dataSource.query(`DROP TABLE "works"`);
        await expect(run('up')).resolves.toBeUndefined();
        await expect(run('down')).resolves.toBeUndefined();
    });
});
