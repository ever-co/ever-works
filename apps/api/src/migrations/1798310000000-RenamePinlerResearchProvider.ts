import type { MigrationInterface, QueryRunner } from 'typeorm';

const previous = { id: 'ever-sift', name: 'Ever Sift' } as const;
const current = { id: 'ever-pinler', name: 'Ever Pinler' } as const;
type Identity = typeof previous | typeof current;

/** Keep UUIDs, connection names, grants, credentials and activation preferences in place. */
export class RenamePinlerResearchProvider1798310000000 implements MigrationInterface {
    readonly name = 'RenamePinlerResearchProvider1798310000000';

    up(runner: QueryRunner): Promise<void> {
        return this.rename(runner, previous, current);
    }

    down(runner: QueryRunner): Promise<void> {
        return this.rename(runner, current, previous);
    }

    private async rename(runner: QueryRunner, from: Identity, to: Identity): Promise<void> {
        if (await runner.hasTable('plugins')) {
            await runner.query(
                `UPDATE "plugins"
                    SET "pluginId" = '${to.id}',
                        "name" = '${to.name}',
                        "description" = replace("description", '${from.name}', '${to.name}'),
                        "manifest" = replace(replace("manifest", '${from.id}', '${to.id}'), '${from.name}', '${to.name}'),
                        "installPath" = replace("installPath", '${from.id}', '${to.id}')
                  WHERE "pluginId" = '${from.id}'`,
            );
        }
        for (const table of ['user_plugins', 'work_plugins']) {
            if (await runner.hasTable(table)) {
                await runner.query(
                    `UPDATE "${table}" SET "pluginId" = '${to.id}' WHERE "pluginId" = '${from.id}'`,
                );
            }
        }
        if (await runner.hasTable('mcp_server_connections')) {
            await runner.query(
                `UPDATE "mcp_server_connections" SET "source" = '${to.id}' WHERE "source" = '${from.id}'`,
            );
        }
    }
}
