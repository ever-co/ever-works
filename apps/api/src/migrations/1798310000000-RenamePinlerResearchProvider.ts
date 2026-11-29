import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Keep UUIDs, connection names, grants, credentials and activation preferences in place. */
export class RenamePinlerResearchProvider1798310000000 implements MigrationInterface {
    readonly name = 'RenamePinlerResearchProvider1798310000000';

    async up(runner: QueryRunner): Promise<void> {
        if (await runner.hasTable('plugins')) {
            await runner.query(
                `UPDATE "plugins"
                    SET "pluginId" = 'ever-pinler',
                        "name" = 'Ever Pinler',
                        "description" = replace("description", 'Ever Sift', 'Ever Pinler'),
                        "manifest" = replace(replace("manifest", 'ever-sift', 'ever-pinler'), 'Ever Sift', 'Ever Pinler'),
                        "installPath" = replace("installPath", 'ever-sift', 'ever-pinler')
                  WHERE "pluginId" = 'ever-sift'`,
            );
        }
        for (const table of ['user_plugins', 'work_plugins']) {
            if (await runner.hasTable(table)) {
                await runner.query(
                    `UPDATE "${table}" SET "pluginId" = 'ever-pinler' WHERE "pluginId" = 'ever-sift'`,
                );
            }
        }
        if (await runner.hasTable('mcp_server_connections')) {
            await runner.query(
                `UPDATE "mcp_server_connections" SET "source" = 'ever-pinler' WHERE "source" = 'ever-sift'`,
            );
        }
    }

    async down(): Promise<void> {
        // Newly created connections and migrated connections share one identifier.
    }
}
