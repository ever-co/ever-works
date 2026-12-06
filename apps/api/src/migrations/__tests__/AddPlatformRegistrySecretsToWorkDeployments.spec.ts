import { DataSource } from 'typeorm';
import { AddPlatformRegistrySecretsToWorkDeployments1798330000000 } from '../1798330000000-AddPlatformRegistrySecretsToWorkDeployments';

/** `work_deployments.platformRegistrySecrets`: additive, nullable, no backfill, reversible. */
describe('AddPlatformRegistrySecretsToWorkDeployments1798330000000', () => {
    let dataSource: DataSource;
    const migration = new AddPlatformRegistrySecretsToWorkDeployments1798330000000();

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
                "deployTarget" varchar(64)
            )
        `);
        await dataSource.query(
            `INSERT INTO "work_deployments" ("id", "workId", "provider", "state") VALUES ('d1', 'w1', 'k8s', 'READY')`,
        );
    });

    afterEach(async () => {
        if (dataSource?.isInitialized) await dataSource.destroy();
    });

    it('adds a nullable, default-free text column and leaves existing rows unknown (NULL)', async () => {
        const before = await columns();

        await run('up');

        const after = await columns();
        const column = after.find((candidate) => candidate.name === 'platformRegistrySecrets');
        expect(column).toBeDefined();
        expect(column?.notnull).toBe(0);
        expect(column?.dflt_value).toBeNull();
        expect(column?.type.toLowerCase()).toBe('text');
        // No other column changed.
        expect(after.filter((candidate) => candidate.name !== 'platformRegistrySecrets')).toEqual(
            before,
        );
        expect(
            await dataSource.query(
                `SELECT "platformRegistrySecrets", "provider" FROM "work_deployments"`,
            ),
        ).toEqual([{ platformRegistrySecrets: null, provider: 'k8s' }]);
    });

    it('stores a list of names on a new row', async () => {
        await run('up');

        await dataSource.query(
            `INSERT INTO "work_deployments" ("id", "workId", "provider", "state", "platformRegistrySecrets") VALUES ('d2', 'w1', 'k8s', 'INITIALIZING', '["REGISTRY_PASSWORD","REGISTRY_USERNAME"]')`,
        );

        const [row] = await dataSource.query(
            `SELECT "platformRegistrySecrets" FROM "work_deployments" WHERE "id" = 'd2'`,
        );
        expect(JSON.parse(row.platformRegistrySecrets)).toEqual([
            'REGISTRY_PASSWORD',
            'REGISTRY_USERNAME',
        ]);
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
