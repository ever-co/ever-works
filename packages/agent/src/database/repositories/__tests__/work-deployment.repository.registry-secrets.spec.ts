import { randomUUID } from 'node:crypto';
import { DataSource, type Repository } from 'typeorm';
import { ENTITIES } from '../../_entities-inventory';
import { DeploymentEnvironment, WorkDeployment } from '../../../entities/work-deployment.entity';
import { WorkDeploymentRepository } from '../work-deployment.repository';

/**
 * `findLatestPlatformRegistrySecrets` against a REAL in-memory better-sqlite3
 * table: the `simple-json` column is `select: false`, so the explicit
 * `select`, the `Not(IsNull())` filter and the `createdAt DESC, id DESC`
 * order only prove themselves on a real driver, not on a mocked repository.
 */
describe('WorkDeploymentRepository.findLatestPlatformRegistrySecrets (SQLite)', () => {
    let dataSource: DataSource;
    let rows: Repository<WorkDeployment>;
    let repository: WorkDeploymentRepository;

    beforeAll(async () => {
        dataSource = new DataSource({
            type: 'better-sqlite3',
            database: ':memory:',
            entities: ENTITIES,
            synchronize: true,
            logging: false,
        });
        await dataSource.initialize();
        // The owning Work row is not under test.
        await dataSource.query('PRAGMA foreign_keys = OFF');
        rows = dataSource.getRepository(WorkDeployment);
        repository = new WorkDeploymentRepository(rows);
    });

    afterAll(async () => {
        await dataSource.destroy();
    });

    beforeEach(async () => {
        await rows.clear();
    });

    /** One deploy row, `createdAt` set exactly (a create-date column ignores a given value). */
    async function deployRow(fields: {
        workId: string;
        createdAt: string;
        secrets?: unknown;
        environment?: DeploymentEnvironment;
        id?: string;
    }): Promise<string> {
        const id = fields.id ?? randomUUID();
        await rows.insert({
            id,
            workId: fields.workId,
            provider: 'k8s',
            environment: fields.environment ?? DeploymentEnvironment.PRODUCTION,
            platformRegistrySecrets: (fields.secrets ?? null) as Record<string, string> | null,
        });
        await dataSource.query(`UPDATE work_deployments SET createdAt = ? WHERE id = ?`, [
            fields.createdAt,
            id,
        ]);
        return id;
    }

    it('answers null when the Work has no deploy row', async () => {
        await deployRow({
            workId: 'other-work',
            createdAt: '2026-12-01 10:00:00',
            secrets: { REGISTRY_PASSWORD: '2026-12-01T10:00:00Z' },
        });
        await expect(repository.findLatestPlatformRegistrySecrets('work-1')).resolves.toBeNull();
    });

    it('answers null when no row of the Work recorded registry secrets', async () => {
        await deployRow({ workId: 'work-1', createdAt: '2026-12-01 10:00:00' });
        await deployRow({ workId: 'work-1', createdAt: '2026-12-02 10:00:00' });
        await expect(repository.findLatestPlatformRegistrySecrets('work-1')).resolves.toBeNull();
    });

    it('reads the newest row that has a record, skipping newer rows without one', async () => {
        await deployRow({
            workId: 'work-1',
            createdAt: '2026-12-01 10:00:00',
            secrets: { REGISTRY_USERNAME: '2026-12-01T10:00:00Z' },
        });
        await deployRow({
            workId: 'work-1',
            createdAt: '2026-12-03 10:00:00',
            secrets: {
                REGISTRY_USERNAME: '2026-12-03T10:00:00Z',
                REGISTRY_PASSWORD: '2026-12-03T10:00:00Z',
            },
        });
        // Newer, but another provider's row (or a failed read): no record.
        await deployRow({ workId: 'work-1', createdAt: '2026-12-05 10:00:00' });
        // Another Work's newer record never leaks in.
        await deployRow({
            workId: 'work-2',
            createdAt: '2026-12-06 10:00:00',
            secrets: { REGISTRY_GHCR_READ_TOKEN: '2026-12-06T10:00:00Z' },
        });

        await expect(repository.findLatestPlatformRegistrySecrets('work-1')).resolves.toEqual({
            REGISTRY_USERNAME: '2026-12-03T10:00:00Z',
            REGISTRY_PASSWORD: '2026-12-03T10:00:00Z',
        });
    });

    it('looks across environments (the secrets belong to the website repository)', async () => {
        await deployRow({
            workId: 'work-1',
            createdAt: '2026-12-01 10:00:00',
            secrets: { REGISTRY_PASSWORD: 'production' },
        });
        await deployRow({
            workId: 'work-1',
            environment: DeploymentEnvironment.PREVIEW,
            createdAt: '2026-12-02 10:00:00',
            secrets: { REGISTRY_PASSWORD: 'preview' },
        });
        await expect(repository.findLatestPlatformRegistrySecrets('work-1')).resolves.toEqual({
            REGISTRY_PASSWORD: 'preview',
        });
    });

    it('breaks a createdAt tie by the higher id', async () => {
        const createdAt = '2026-12-01 10:00:00';
        await deployRow({
            workId: 'work-1',
            createdAt,
            id: '00000000-0000-4000-8000-000000000001',
            secrets: { REGISTRY_PASSWORD: 'lower id' },
        });
        await deployRow({
            workId: 'work-1',
            createdAt,
            id: 'ffffffff-ffff-4fff-bfff-ffffffffffff',
            secrets: { REGISTRY_PASSWORD: 'higher id' },
        });
        await expect(repository.findLatestPlatformRegistrySecrets('work-1')).resolves.toEqual({
            REGISTRY_PASSWORD: 'higher id',
        });
    });

    it('drops entries that are not name -> time strings', async () => {
        await deployRow({
            workId: 'work-1',
            createdAt: '2026-12-01 10:00:00',
            secrets: {
                REGISTRY_PASSWORD: '2026-12-01T10:00:00Z',
                REGISTRY_USERNAME: 42,
                OTHER: null,
            },
        });
        await expect(repository.findLatestPlatformRegistrySecrets('work-1')).resolves.toEqual({
            REGISTRY_PASSWORD: '2026-12-01T10:00:00Z',
        });
    });

    it('answers null for a record that is not an object', async () => {
        await deployRow({
            workId: 'work-1',
            createdAt: '2026-12-01 10:00:00',
            secrets: ['REGISTRY_PASSWORD'],
        });
        await expect(repository.findLatestPlatformRegistrySecrets('work-1')).resolves.toBeNull();
    });

    it('keeps the column out of ordinary reads (select: false)', async () => {
        const id = await deployRow({
            workId: 'work-1',
            createdAt: '2026-12-01 10:00:00',
            secrets: { REGISTRY_PASSWORD: '2026-12-01T10:00:00Z' },
        });
        const plain = await rows.findOneByOrFail({ id });
        expect(plain.platformRegistrySecrets).toBeUndefined();
    });
});
