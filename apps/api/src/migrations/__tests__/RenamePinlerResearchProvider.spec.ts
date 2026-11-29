import { DatabaseSync } from 'node:sqlite';
import type { QueryRunner } from 'typeorm';
import { RenamePinlerResearchProvider1798310000000 } from '../1798310000000-RenamePinlerResearchProvider';

describe('rename the research provider on existing installations', () => {
    let db: DatabaseSync;
    let runner: QueryRunner;
    const migration = new RenamePinlerResearchProvider1798310000000();

    beforeEach(() => {
        db = new DatabaseSync(':memory:');
        runner = {
            hasTable: async (name: string) =>
                Boolean(
                    db
                        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
                        .get(name),
                ),
            query: async (sql: string) => db.exec(sql),
        } as QueryRunner;
    });
    afterEach(() => db.close());

    it('preserves the plugin UUID, disabled activations, credentials, custom tool namespace and external provider', async () => {
        db.exec(`
            CREATE TABLE plugins (id TEXT PRIMARY KEY, pluginId TEXT UNIQUE, name TEXT, description TEXT, manifest TEXT, installPath TEXT, settings TEXT);
            CREATE TABLE user_plugins (pluginEntityId TEXT REFERENCES plugins(id), pluginId TEXT, enabled INTEGER, secretSettings TEXT);
            CREATE TABLE work_plugins (pluginEntityId TEXT REFERENCES plugins(id), pluginId TEXT, enabled INTEGER, activeCapabilities TEXT);
            CREATE TABLE mcp_server_connections (id TEXT, source TEXT, name TEXT, authHeaders TEXT);
            INSERT INTO plugins VALUES ('uuid1', 'ever-sift', 'Ever Sift', 'Use Ever Sift.', '{"id":"ever-sift","name":"Ever Sift"}', '/plugins/ever-sift', 'custom');
            INSERT INTO user_plugins VALUES ('uuid1', 'ever-sift', 0, 'opaque');
            INSERT INTO work_plugins VALUES ('uuid1', 'ever-sift', 1, '["search-research"]');
            INSERT INTO mcp_server_connections VALUES ('own', 'ever-sift', 'research-prod', 'sealed'), ('other', 'external-seo', 'external', NULL);
        `);
        await migration.up(runner);
        await migration.up(runner);
        expect(db.prepare('SELECT * FROM plugins').get()).toEqual({
            id: 'uuid1',
            pluginId: 'ever-pinler',
            name: 'Ever Pinler',
            description: 'Use Ever Pinler.',
            manifest: '{"id":"ever-pinler","name":"Ever Pinler"}',
            installPath: '/plugins/ever-pinler',
            settings: 'custom',
        });
        expect(db.prepare('SELECT * FROM user_plugins').get()).toEqual({
            pluginEntityId: 'uuid1',
            pluginId: 'ever-pinler',
            enabled: 0,
            secretSettings: 'opaque',
        });
        expect(db.prepare('SELECT * FROM work_plugins').get()).toEqual({
            pluginEntityId: 'uuid1',
            pluginId: 'ever-pinler',
            enabled: 1,
            activeCapabilities: '["search-research"]',
        });
        expect(db.prepare('SELECT * FROM mcp_server_connections ORDER BY id').all()).toEqual([
            { id: 'other', source: 'external-seo', name: 'external', authHeaders: null },
            { id: 'own', source: 'ever-pinler', name: 'research-prod', authHeaders: 'sealed' },
        ]);
        await migration.down(runner);
        expect(db.prepare('SELECT id, pluginId, settings FROM plugins').get()).toEqual({
            id: 'uuid1',
            pluginId: 'ever-sift',
            settings: 'custom',
        });
        expect(
            db
                .prepare("SELECT source, authHeaders FROM mcp_server_connections WHERE id = 'own'")
                .get(),
        ).toEqual({
            source: 'ever-sift',
            authHeaders: 'sealed',
        });
    });

    it('supports partial or fresh installations', async () => {
        await expect(migration.up(runner)).resolves.toBeUndefined();
        db.exec(
            "CREATE TABLE mcp_server_connections (source TEXT); INSERT INTO mcp_server_connections VALUES ('ever-sift')",
        );
        await migration.up(runner);
        expect(db.prepare('SELECT source FROM mcp_server_connections').get()).toEqual({
            source: 'ever-pinler',
        });
    });
});
