import { MigrationInterface, QueryRunner, TableColumn } from 'typeorm';

const TABLE = 'work_deployments';
const COLUMN = 'deployTarget';

/**
 * Where a website deploy went — `work_deployments.deployTarget`.
 *
 * Entity: `packages/agent/src/entities/work-deployment.entity.ts`. Written by
 * `DeployService.deploy` when it creates the row; the value's shape is
 * documented at `deployTargetOf`
 * (`apps/api/src/plugins-capabilities/deploy/deploy-target.ts`).
 *
 * ## Why
 *
 * A row's `provider` is the deployment plugin's id, which is `k8s` for every
 * Kubernetes deploy: the managed tier, the shared customer cluster and the
 * member's own cluster all read the same. So nothing durable said where the
 * last live deploy went, and `SiteRebuildService` could not tell that a member
 * moved a site from the managed tier to their own cluster (it compares the
 * last live row with where the next deploy would go, and must not redeploy to
 * a place the member never deployed to).
 *
 * ## One nullable `varchar(64)` column, no default, no index, no backfill
 *
 * `NULL` on every existing row means "not known", which is the truth for each
 * of them: a target is never guessed. App Work rows keep `NULL` too (they
 * record theirs in `appTarget`). No index: the column is only read off a row
 * already loaded.
 *
 * Forward-only with a guard so a partially applied database (or one
 * synchronised from the entity) converges; portable `TableColumn` DDL
 * (better-sqlite3 in e2e/CI, the production database). `down()` drops exactly
 * what `up()` added.
 */
export class AddDeployTargetToWorkDeployments1798320000000 implements MigrationInterface {
    name = 'AddDeployTargetToWorkDeployments1798320000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        // Ordering safety: a database that has not created the table yet has nothing to extend.
        const table = await queryRunner.getTable(TABLE);
        if (!table || table.findColumnByName(COLUMN)) return;
        await queryRunner.addColumn(
            TABLE,
            new TableColumn({ name: COLUMN, type: 'varchar', length: '64', isNullable: true }),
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
