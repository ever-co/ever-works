import { DataSource } from 'typeorm';
import { AddDeployTargetToWorkDeployments1798320000000 } from '../1798320000000-AddDeployTargetToWorkDeployments';

/** `work_deployments.deployTarget`: additive, nullable, no backfill, reversible. */
describe('AddDeployTargetToWorkDeployments1798320000000', () => {
    let dataSource: DataSource;
    const migration = new AddDeployTargetToWorkDeployments1798320000000();

    type ColumnInfo = { name: string; type: string; notnull: number; dflt_value: string | null };
    const columns = async (): Promise<ColumnInfo[]> =>
        (await dataSource.query(`PRAGMA table_info("work_deployments")`)) as ColumnInfo[];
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
            CREATE TABLE "work_deployments" (
                "id" varchar PRIMARY KEY NOT NULL,
                "workId" varchar NOT NULL,
                "provider" varchar NOT NULL,
                "state" varchar NOT NULL DEFAULT ('INITIALIZING'),
                "appTarget" varchar(24)
            )
        `);
        await dataSource.query(
            `INSERT INTO "work_deployments" ("id", "workId", "provider", "state") VALUES ('d1', 'w1', 'k8s', 'READY')`,
        );
    });

    afterEach(async () => {
        if (dataSource?.isInitialized) await dataSource.destroy();
    });

    it('adds a nullable, default-free varchar(64) and leaves existing rows unknown (NULL)', async () => {
        const before = await columns();

        await run('up');

        const after = await columns();
        const column = after.find((candidate) => candidate.name === 'deployTarget');
        expect(column).toBeDefined();
        expect(column?.notnull).toBe(0);
        expect(column?.dflt_value).toBeNull();
        expect(column?.type.toLowerCase()).toBe('varchar(64)');
        // No other column changed.
        expect(after.filter((candidate) => candidate.name !== 'deployTarget')).toEqual(before);
        expect(
            await dataSource.query(`SELECT "deployTarget", "provider" FROM "work_deployments"`),
        ).toEqual([{ deployTarget: null, provider: 'k8s' }]);
    });

    it('stores a target on a new row', async () => {
        await run('up');

        await dataSource.query(
            `INSERT INTO "work_deployments" ("id", "workId", "provider", "state", "deployTarget") VALUES ('d2', 'w1', 'k8s', 'INITIALIZING', 'k8s:custom-kubeconfig')`,
        );

        expect(
            await dataSource.query(
                `SELECT "deployTarget" FROM "work_deployments" WHERE "id" = 'd2'`,
            ),
        ).toEqual([{ deployTarget: 'k8s:custom-kubeconfig' }]);
    });

    it('is idempotent and reversible: down() drops only the new column', async () => {
        const before = await columns();

        await run('up');
        await expect(run('up')).resolves.toBeUndefined();
        await run('down');

        expect(await columns()).toEqual(before);
        await expect(run('down')).resolves.toBeUndefined();
    });

    it('does nothing on a database without the table yet', async () => {
        await dataSource.query(`DROP TABLE "work_deployments"`);

        await expect(run('up')).resolves.toBeUndefined();
        await expect(run('down')).resolves.toBeUndefined();
    });
});
