import { MigrationInterface, QueryRunner, TableColumn } from 'typeorm';

const TABLE = 'work_deployments';
const COLUMN = 'platformRegistrySecrets';

/**
 * Which registry secrets the platform wrote in a Work's website repository —
 * `work_deployments.platformRegistrySecrets`.
 *
 * Entity: `packages/agent/src/entities/work-deployment.entity.ts`. Written by
 * `DeployService.deploy` on each k8s deploy row (a JSON list of names such as
 * `REGISTRY_PASSWORD`); read back by the next deploy
 * (`DeployService.syncKubernetesRegistrySecrets`).
 *
 * ## Why
 *
 * A k8s deploy writes the website repository's `REGISTRY_*` secrets for the
 * registry it uses and deleted the ones that registry does not use, whoever
 * had set them, so a value a member set by hand could be deleted. With this
 * record, a deploy deletes only a name the platform itself wrote.
 *
 * ## One nullable text column, no default, no index, no backfill
 *
 * `NULL` on every existing row means "not known": a Work deployed before the
 * record existed deletes nothing until a deploy writes the names again. It
 * holds names only, never a value. No index: it is read off the Work's newest
 * row that has one.
 *
 * Forward-only with a guard so a partially applied database (or one
 * synchronised from the entity) converges; portable `TableColumn` DDL
 * (better-sqlite3 in e2e/CI, the production database). `down()` drops exactly
 * what `up()` added.
 */
export class AddPlatformRegistrySecretsToWorkDeployments1798330000000 implements MigrationInterface {
    name = 'AddPlatformRegistrySecretsToWorkDeployments1798330000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        // Ordering safety: a database that has not created the table yet has nothing to extend.
        const table = await queryRunner.getTable(TABLE);
        if (!table || table.findColumnByName(COLUMN)) return;
        await queryRunner.addColumn(
            TABLE,
            new TableColumn({ name: COLUMN, type: 'text', isNullable: true }),
        );
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        const table = await queryRunner.getTable(TABLE);
        const existing = table?.findColumnByName(COLUMN);
        if (existing) {
            await queryRunner.dropColumn(TABLE, existing);
        }
    }
}
