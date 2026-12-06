import { DataSource } from 'typeorm';
import { Work } from '../../../entities/work.entity';
import { WorkInvitation } from '../../../entities/work-invitation.entity';
import { WorkInvitationStatus } from '../../../entities/types';
import { ENTITIES } from '../../_entities-inventory';
import { WorkRepository } from '../work.repository';
import { WorkInvitationRepository } from '../work-invitation.repository';

/**
 * Handover C4b — the two lookups the expired-anonymous-account Work clean-up
 * reads before it deletes a repository, run against a real in-memory
 * better-sqlite3 database. `sourceRepository` is a `simple-json` column, so the
 * role comparison happens in code after the SQL narrows by the repository name
 * in that column's text: only a real driver shows the two halves agree.
 *
 * Every uuid below is obviously synthetic; no host or address appears.
 */

const WORK_A = '11111111-1111-4111-8111-111111111111';
const WORK_B = '22222222-2222-4222-8222-222222222222';
const WORK_C = '33333333-3333-4333-8333-333333333333';
const WORK_D = '44444444-4444-4444-8444-444444444444';
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORG = 'ever-works-cloud';
const STAMP = '2026-03-01T00:00:00.000Z';

describe('Anonymous-account Work clean-up lookups', () => {
    let dataSource: DataSource;
    let works: WorkRepository;
    let invitations: WorkInvitationRepository;

    beforeAll(async () => {
        dataSource = new DataSource({
            type: 'better-sqlite3',
            database: ':memory:',
            entities: ENTITIES,
            synchronize: true,
            logging: false,
        });
        await dataSource.initialize();
        // The owning `users` rows are not what is under test.
        await dataSource.query('PRAGMA foreign_keys = OFF');
        works = new WorkRepository(dataSource.getRepository(Work));
        invitations = new WorkInvitationRepository(dataSource.getRepository(WorkInvitation));
    });

    afterAll(async () => {
        await dataSource.destroy();
    });

    beforeEach(async () => {
        await dataSource.query('DELETE FROM "work_invitations"');
        await dataSource.query('DELETE FROM "works"');
    });

    const role = (fullName: string) => {
        const [owner, repo] = fullName.split('/');
        return { owner, repo };
    };

    interface SeedOptions {
        userId?: string;
        /** The indexed `works.owner` column. */
        owner?: string;
        /** The top-level `sourceRepository` owner/repo. */
        source?: string;
        data?: string;
        work?: string;
        website?: string;
        /** Replaces the whole `sourceRepository` value. */
        sourceRepository?: unknown;
    }

    async function seed(id: string, options: SeedOptions = {}): Promise<void> {
        const relatedRepositories: Record<string, unknown> = {};
        if (options.data) relatedRepositories.data = role(options.data);
        if (options.work) relatedRepositories.work = role(options.work);
        if (options.website) relatedRepositories.website = role(options.website);
        const source = role(options.source ?? `${ORG}/unrelated-${id.slice(0, 4)}`);

        const rows = dataSource.getRepository(Work);
        await rows.save(
            rows.create({
                id,
                name: `Work ${id.slice(0, 4)}`,
                slug: `work-${id.slice(0, 4)}`,
                description: '',
                userId: options.userId ?? USER_A,
                kind: 'directory' as Work['kind'],
                owner: options.owner ?? ORG,
                sourceRepository:
                    options.sourceRepository === undefined
                        ? {
                              url: `https://github.com/${source.owner}/${source.repo}`,
                              owner: source.owner,
                              repo: source.repo,
                              type: 'ever_works_git',
                              importedAt: new Date(STAMP),
                              relatedRepositories,
                          }
                        : options.sourceRepository,
            } as Partial<Work>),
        );
    }

    describe('WorkRepository.findOtherWorksNamingRepository', () => {
        const REPO = 'anon-1d565e12-my-list';

        it('answers nothing when only the Work itself names the repository', async () => {
            await seed(WORK_A, {
                source: `${ORG}/${REPO}`,
                data: `${ORG}/${REPO}`,
                work: `${ORG}/${REPO}`,
            });

            await expect(works.findOtherWorksNamingRepository(ORG, REPO, WORK_A)).resolves.toEqual(
                [],
            );
        });

        it('finds another Work naming it in any role, of any account, case-insensitively', async () => {
            await seed(WORK_A, { source: `${ORG}/${REPO}`, data: `${ORG}/${REPO}` });
            // Another account's Work naming it as its top-level source.
            await seed(WORK_B, {
                userId: USER_B,
                source: `Ever-Works-Cloud/${REPO.toUpperCase()}`,
            });
            // Its data role.
            await seed(WORK_C, { owner: 'EVER-WORKS-CLOUD', data: `${ORG}/${REPO}` });
            // Its website role.
            await seed(WORK_D, { website: `${ORG}/${REPO}` });

            const found = await works.findOtherWorksNamingRepository(
                'EVER-works-cloud',
                REPO,
                WORK_A,
            );

            expect([...found].sort()).toEqual([WORK_B, WORK_C, WORK_D]);
        });

        it('finds another Work naming it in the work role', async () => {
            await seed(WORK_A, { source: `${ORG}/${REPO}`, data: `${ORG}/${REPO}` });
            await seed(WORK_B, { work: `${ORG}/${REPO}` });

            await expect(works.findOtherWorksNamingRepository(ORG, REPO, WORK_A)).resolves.toEqual([
                WORK_B,
            ]);
        });

        it('ignores a Work naming a different repository or the same name under another owner', async () => {
            await seed(WORK_A, { source: `${ORG}/${REPO}`, data: `${ORG}/${REPO}` });
            await seed(WORK_B, {
                data: `${ORG}/${REPO}-website`,
                website: `${ORG}/${REPO}-website`,
            });
            // The same repository name in someone's own account: the exact owner match drops it.
            await seed(WORK_C, {
                owner: 'member',
                source: `member/${REPO}`,
                data: `member/${REPO}`,
            });

            await expect(works.findOtherWorksNamingRepository(ORG, REPO, WORK_A)).resolves.toEqual(
                [],
            );
        });

        it('finds a Work of another owner that names the platform repository in a role', async () => {
            await seed(WORK_A, { source: `${ORG}/${REPO}`, data: `${ORG}/${REPO}` });
            // Its own repositories live in a member's account (`works.owner` is the member),
            // but its data role points at the platform's repository.
            await seed(WORK_B, {
                userId: USER_B,
                owner: 'member',
                source: 'member/their-own-list',
                data: `${ORG}/${REPO}`,
            });

            await expect(works.findOtherWorksNamingRepository(ORG, REPO, WORK_A)).resolves.toEqual([
                WORK_B,
            ]);
        });

        it('survives rows without a source repository or with malformed roles', async () => {
            await seed(WORK_A, { source: `${ORG}/${REPO}`, data: `${ORG}/${REPO}` });
            await seed(WORK_B, { sourceRepository: null });
            await seed(WORK_C, {
                sourceRepository: {
                    owner: ORG,
                    repo: 42,
                    relatedRepositories: { data: 'not-an-object' },
                },
            });

            await expect(works.findOtherWorksNamingRepository(ORG, REPO, WORK_A)).resolves.toEqual(
                [],
            );
        });

        it('answers nothing for an empty owner or repository', async () => {
            await seed(WORK_B, { source: `${ORG}/${REPO}` });

            await expect(works.findOtherWorksNamingRepository('', REPO, WORK_A)).resolves.toEqual(
                [],
            );
            await expect(works.findOtherWorksNamingRepository(ORG, '', WORK_A)).resolves.toEqual(
                [],
            );
        });
    });

    describe('WorkInvitationRepository.listForWork', () => {
        const invite = async (workId: string, status: WorkInvitationStatus, createdAt: string) => {
            const rows = dataSource.getRepository(WorkInvitation);
            const saved = await rows.save(
                rows.create({
                    workId,
                    email: null,
                    role: 'owner-claim',
                    tokenHash: `hash-${status}-${createdAt}`,
                    tokenExpiresAt: new Date('2027-01-01T00:00:00.000Z'),
                    invitedById: USER_A,
                    status,
                } as Partial<WorkInvitation>),
            );
            await dataSource.query('UPDATE "work_invitations" SET "createdAt" = ? WHERE "id" = ?', [
                createdAt,
                saved.id,
            ]);
            return saved.id;
        };

        it('lists every invitation of the Work whatever its status, newest first', async () => {
            await seed(WORK_A);
            await seed(WORK_B);
            const expired = await invite(
                WORK_A,
                WorkInvitationStatus.EXPIRED,
                '2026-11-01 00:00:00',
            );
            const accepted = await invite(
                WORK_A,
                WorkInvitationStatus.ACCEPTED,
                '2026-11-03 00:00:00',
            );
            const pending = await invite(
                WORK_A,
                WorkInvitationStatus.PENDING,
                '2026-11-02 00:00:00',
            );
            await invite(WORK_B, WorkInvitationStatus.PENDING, '2026-11-04 00:00:00');

            const listed = await invitations.listForWork(WORK_A);

            expect(listed.map((row) => row.id)).toEqual([accepted, pending, expired]);
        });
    });
});
