import { applySharedDbDdl, SharedDbDdlClient } from '../ever-works-db-provision.service';

/**
 * A fake Postgres that keeps the role-membership rules the shared-DB DDL runs
 * into (PostgreSQL 16+ unless `version` says otherwise), as seen by ONE session
 * user, the provisioner:
 *  - CREATE ROLE by a CREATEROLE non-superuser grants it ADMIN on the new role
 *    (grantor = bootstrap superuser), plus SET when the server sets
 *    `createrole_self_grant` (grantor = the provisioner itself);
 *  - ALTER ROLE and GRANT need that ADMIN option;
 *  - CREATE DATABASE ... OWNER r needs SET on r (membership before 16);
 *  - `operatorRevoke` is what a CloudNativePG managed role does to memberships its
 *    spec does not list: REVOKE as superuser, which fails while a grant made with
 *    the provisioner's ADMIN option still depends on it.
 */
class FakePostgres implements SharedDbDdlClient {
    readonly roles = new Set<string>();
    readonly databases = new Map<string, string>();
    grants: Array<{ role: string; admin: boolean; set: boolean; by: 'bootstrap' | 'self' }> = [];
    readonly statements: string[] = [];

    constructor(private readonly opts: { version?: number; selfGrantSet?: boolean } = {}) {}

    private get version(): number {
        return this.opts.version ?? 190000;
    }

    private hasAdmin(role: string): boolean {
        // Before 16, CREATEROLE alone administers every non-superuser role.
        if (this.version < 160000) return this.roles.has(role);
        return this.grants.some((g) => g.role === role && g.admin);
    }

    private canSet(role: string): boolean {
        return this.grants.some((g) => g.role === role && (this.version < 160000 || g.set));
    }

    private fail(message: string, code = '42501'): never {
        throw Object.assign(new Error(message), { code });
    }

    async query(text: string, values: unknown[] = []) {
        this.statements.push(text);
        const ident = (re: RegExp) => (text.match(re) ?? [])[1] ?? '';
        if (text.startsWith('SELECT 1 FROM pg_roles')) {
            const hit = this.roles.has(String(values[0]));
            return { rowCount: hit ? 1 : 0, rows: hit ? [{ '?column?': 1 }] : [] };
        }
        if (text.startsWith('SELECT 1 FROM pg_database')) {
            const hit = this.databases.has(String(values[0]));
            return { rowCount: hit ? 1 : 0, rows: hit ? [{ '?column?': 1 }] : [] };
        }
        if (text.includes("current_setting('server_version_num')")) {
            return { rowCount: 1, rows: [{ pg16_or_later: this.version >= 160000 }] };
        }
        if (text.startsWith('SELECT pg_has_role')) {
            const kind = ident(/'(SET|MEMBER)'\) AS ok/);
            if (kind === 'SET' && this.version < 160000) {
                this.fail('unrecognized privilege type: "SET"', '22023');
            }
            return { rowCount: 1, rows: [{ ok: this.canSet(String(values[0])) }] };
        }
        if (text.startsWith('CREATE ROLE')) {
            const role = ident(/^CREATE ROLE "([^"]+)"/);
            this.roles.add(role);
            if (this.version >= 160000) {
                this.grants.push({ role, admin: true, set: false, by: 'bootstrap' });
            }
            if (this.opts.selfGrantSet) {
                this.grants.push({ role, admin: false, set: true, by: 'self' });
            }
            return { rowCount: null, rows: [] };
        }
        if (text.startsWith('ALTER ROLE')) {
            const role = ident(/^ALTER ROLE "([^"]+)"/);
            if (!this.hasAdmin(role)) this.fail('permission denied to alter role');
            return { rowCount: null, rows: [] };
        }
        if (text.startsWith('GRANT')) {
            const role = ident(/^GRANT "([^"]+)" TO CURRENT_USER/);
            if (!this.hasAdmin(role)) this.fail(`permission denied to grant role "${role}"`);
            if (this.version < 160000 && /WITH/.test(text)) {
                this.fail('syntax error at or near "INHERIT"', '42601');
            }
            this.grants.push({ role, admin: false, set: true, by: 'self' });
            return { rowCount: null, rows: [] };
        }
        if (text.startsWith('REVOKE')) {
            const role = ident(/^REVOKE "([^"]+)" FROM CURRENT_USER/);
            this.grants = this.grants.filter((g) => !(g.role === role && g.by === 'self'));
            return { rowCount: null, rows: [] };
        }
        if (text.startsWith('CREATE DATABASE')) {
            const db = ident(/^CREATE DATABASE "([^"]+)"/);
            const owner = ident(/OWNER "([^"]+)"$/);
            if (!this.canSet(owner)) this.fail(`must be able to SET ROLE "${owner}"`);
            this.databases.set(db, owner);
            return { rowCount: null, rows: [] };
        }
        throw new Error(`unexpected statement: ${text}`);
    }

    operatorRevoke(role: string): void {
        if (this.grants.some((g) => g.role === role && g.by === 'self')) {
            this.fail('dependent privileges exist', '2BP01');
        }
        this.grants = this.grants.filter((g) => !(g.role === role && g.by === 'bootstrap'));
    }
}

const DB = 'ew_0123456789abcdef0123456789abcdef';
const ROLE = 'ewr_0123456789abcdef0123456789abcdef';
const PW = '00112233445566778899aabbccddeeff';

describe('applySharedDbDdl (per-Work role + database on the shared cluster)', () => {
    it('creates the database on PostgreSQL 16+ when CREATEROLE gave the provisioner no SET (ever-nbg, 2026-12-04)', async () => {
        const pg = new FakePostgres();

        await applySharedDbDdl(pg, DB, ROLE, PW);

        expect(pg.databases.get(DB)).toBe(ROLE);
        expect(pg.statements).toContain(
            `GRANT "${ROLE}" TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`,
        );
        // The temporary SET grant is gone again; only the ADMIN option from CREATE ROLE is left.
        expect(pg.grants).toEqual([{ role: ROLE, admin: true, set: false, by: 'bootstrap' }]);
        // So an operator revoking that ADMIN option (CloudNativePG) is not blocked by a dependent grant.
        expect(() => pg.operatorRevoke(ROLE)).not.toThrow();
    });

    it('the statements before this change fail there with "must be able to SET ROLE"', async () => {
        const pg = new FakePostgres();
        await pg.query(`CREATE ROLE "${ROLE}" WITH LOGIN PASSWORD '${PW}'`);
        await expect(pg.query(`CREATE DATABASE "${DB}" OWNER "${ROLE}"`)).rejects.toThrow(
            `must be able to SET ROLE "${ROLE}"`,
        );
    });

    it('grants and revokes nothing when the provisioner can already SET ROLE (createrole_self_grant = set, home)', async () => {
        const pg = new FakePostgres({ selfGrantSet: true });

        await applySharedDbDdl(pg, DB, ROLE, PW);

        expect(pg.databases.get(DB)).toBe(ROLE);
        expect(pg.statements.some((s) => s.startsWith('GRANT') || s.startsWith('REVOKE'))).toBe(
            false,
        );
    });

    it('re-keys an existing role and leaves an existing database alone (idempotent re-point)', async () => {
        const pg = new FakePostgres();
        await applySharedDbDdl(pg, DB, ROLE, PW);
        const before = pg.statements.length;

        await applySharedDbDdl(pg, DB, ROLE, 'ffeeddccbbaa99887766554433221100');

        const second = pg.statements.slice(before);
        expect(second).toContain(
            `ALTER ROLE "${ROLE}" WITH LOGIN PASSWORD 'ffeeddccbbaa99887766554433221100'`,
        );
        expect(second.some((s) => s.startsWith('CREATE DATABASE') || s.startsWith('GRANT'))).toBe(
            false,
        );
    });

    it('revokes the temporary grant even when CREATE DATABASE fails', async () => {
        const pg = new FakePostgres();
        const real = pg.query.bind(pg);
        jest.spyOn(pg, 'query').mockImplementation(async (text: string, values?: unknown[]) => {
            if (text.startsWith('CREATE DATABASE')) {
                throw Object.assign(new Error('too many connections'), { code: '53300' });
            }
            return real(text, values);
        });

        await expect(applySharedDbDdl(pg, DB, ROLE, PW)).rejects.toThrow('too many connections');

        expect(pg.statements.at(-1)).toBe(`REVOKE "${ROLE}" FROM CURRENT_USER`);
        expect(pg.grants.filter((g) => g.by === 'self')).toEqual([]);
    });

    it('uses plain membership before PostgreSQL 16 (no SET option there)', async () => {
        // Before 16 a CREATEROLE role is not a member of the roles it creates.
        const pg = new FakePostgres({ version: 150000 });

        await applySharedDbDdl(pg, DB, ROLE, PW);

        expect(pg.databases.get(DB)).toBe(ROLE);
        expect(pg.statements).toContain(`GRANT "${ROLE}" TO CURRENT_USER`);
        expect(pg.statements.some((s) => s.includes("'SET'"))).toBe(false);
    });

    it('refuses a name or password that could leave its quotes, before running any statement', async () => {
        const pg = new FakePostgres();

        await expect(applySharedDbDdl(pg, DB, ROLE, "x' SUPERUSER --")).rejects.toThrow(
            'password is not 32 hex characters',
        );
        await expect(applySharedDbDdl(pg, 'ew_x" OWNER "postgres', ROLE, PW)).rejects.toThrow(
            'not a plain identifier',
        );
        await expect(applySharedDbDdl(pg, DB, 'ewr_x"; DROP ROLE "y', PW)).rejects.toThrow(
            'not a plain identifier',
        );
        expect(pg.statements).toEqual([]);
    });

    it('surfaces the privilege error when the provisioner lost its ADMIN option on an existing role', async () => {
        const pg = new FakePostgres();
        await pg.query(`CREATE ROLE "${ROLE}" WITH LOGIN PASSWORD '${PW}'`);
        pg.operatorRevoke(ROLE);

        await expect(applySharedDbDdl(pg, DB, ROLE, PW)).rejects.toMatchObject({ code: '42501' });
        expect(pg.databases.has(DB)).toBe(false);
    });
});
