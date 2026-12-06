import { Logger } from '@nestjs/common';

// `github-slugger@2` is ESM-only and ts-jest loads CommonJS; the service imports the
// Work delete path (`WorkLifecycleService`, mocked below) as its DI token, and that file
// loads the slugger. Only the slugger is substituted.
jest.mock('github-slugger', () => ({
    __esModule: true,
    default: class GithubSlugger {
        slug(value: string): string {
            return String(value)
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, '-');
        }
    },
}));

import { AnonymousUserWorkCleanupService } from '../anonymous-user-work-cleanup.service';

/**
 * Handover C4b — the Works of an expired anonymous account, before the account goes.
 *
 * What may go: a Work nobody else has a claim on, through the normal Work delete, with AT
 * MOST the one repository the platform made for it in its own org (recorded, id-checked).
 * What never goes: anything shared, claimed or offered, any repository not provably the
 * platform's for that Work, and anything at all in a dry run.
 *
 * Every id, org and repository name below is synthetic.
 */

const ORG = 'ever-works-cloud';
const NOW = new Date('2026-12-06T03:17:00.000Z');
const EXPIRED_AT = new Date('2026-12-05T00:00:00.000Z');
const USER_ID = 'anon-user-1';

type WorkFixture = Record<string, any>;

const anonymousUser = (overrides: Record<string, unknown> = {}) =>
    ({
        id: USER_ID,
        username: 'anon-1d565e12',
        isAnonymous: true,
        registrationProvider: 'anonymous',
        anonymousExpiresAt: EXPIRED_AT,
        ...overrides,
    }) as any;

let nextGithubId = 1000;

/** A Work whose single repository the platform made in its org ("Ever Works Git"). */
function managedWork(slug: string, overrides: WorkFixture = {}): WorkFixture {
    const repo = `anon-1d565e12-${slug}`;
    return {
        id: `work-${slug}`,
        slug,
        name: slug,
        userId: USER_ID,
        kind: 'directory',
        storageProvider: 'ever-works-git',
        gitProvider: 'github',
        deployProvider: 'ever-works',
        organizationId: null,
        owner: ORG,
        sourceRepository: {
            url: `https://github.com/${ORG}/${repo}`,
            owner: ORG,
            repo,
            type: 'data_repo',
            importedAt: '2026-12-02T10:00:00.000Z',
            repositoryId: String(nextGithubId++),
            relatedRepositories: {
                work: { owner: ORG, repo },
                data: { owner: ORG, repo },
            },
        },
        ...overrides,
    };
}

const fullNameOf = (work: WorkFixture) =>
    `${work.sourceRepository.relatedRepositories.data.owner}/${work.sourceRepository.relatedRepositories.data.repo}`;

function build(works: WorkFixture[]) {
    const byId = new Map(works.map((work) => [work.id, work]));
    const workRepository = {
        findAll: jest.fn().mockResolvedValue(works),
        findOtherWorksNamingRepository: jest.fn().mockResolvedValue([]),
    };
    // The real delete path answers the repositories it deleted.
    const lifecycle = {
        deleteWork: jest.fn(async (workId: string, dto: Record<string, unknown>) => {
            const work = byId.get(workId)!;
            return {
                status: 'success',
                slug: work.slug,
                message: 'deleted',
                deleted_repositories: dto.delete_data_repository ? [fullNameOf(work)] : [],
            };
        }),
    };
    // GitHub answers the recorded id for every recorded repository unless a test says otherwise.
    const gitFacade = {
        getRepositoryIdentity: jest.fn(async (owner: string, repo: string) => {
            const work = works.find(
                (candidate) => candidate.sourceRepository?.relatedRepositories?.data?.repo === repo,
            );
            return work?.sourceRepository?.repositoryId
                ? { id: work.sourceRepository.repositoryId, fullName: `${owner}/${repo}` }
                : null;
        }),
    };
    const users = {
        findById: jest.fn().mockResolvedValue(anonymousUser()),
        findOtherTenantMember: jest.fn().mockResolvedValue(null),
    };
    const workMembers = { findByWork: jest.fn().mockResolvedValue([]) };
    const invitations = { listForWork: jest.fn().mockResolvedValue([]) };
    const organizationMembers = { listForOrganization: jest.fn().mockResolvedValue([]) };
    const organizations = { findById: jest.fn().mockResolvedValue(null) };

    const service = new AnonymousUserWorkCleanupService(
        workRepository as any,
        lifecycle as any,
        gitFacade as any,
        users as any,
        workMembers as any,
        invitations as any,
        organizationMembers as any,
        organizations as any,
    );
    return {
        service,
        workRepository,
        lifecycle,
        gitFacade,
        users,
        workMembers,
        invitations,
        organizationMembers,
        organizations,
    };
}

/** The delete request of the normal Work delete, as this cleanup must send it. */
const deleteRequest = (deleteRepository: boolean) => ({
    delete_data_repository: deleteRepository,
    delete_markdown_repository: false,
    delete_website_repository: false,
    delete_stored_data: false,
});

describe('AnonymousUserWorkCleanupService (handover C4b)', () => {
    const savedEnv = { ...process.env };

    beforeEach(() => {
        process.env.STORAGE_EVER_WORKS_GIT_ENABLED = 'true';
        process.env.EVER_WORKS_CUSTOMERS_GITHUB_ORG = ORG;
        // A synthetic value: only its presence matters here.
        process.env.EVER_WORKS_CUSTOMERS_GITHUB_PAT = 'github_pat_test_platform_value';
        jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
        jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        process.env = { ...savedEnv };
        jest.restoreAllMocks();
    });

    describe('on', () => {
        it('deletes an unshared Work through the normal Work delete, with the repository the platform made for it', async () => {
            const work = managedWork('directory');
            const { service, lifecycle, gitFacade } = build([work]);
            const user = anonymousUser();

            const outcome = await service.cleanUpWorks(user, 'on', NOW);

            expect(lifecycle.deleteWork).toHaveBeenCalledTimes(1);
            expect(lifecycle.deleteWork).toHaveBeenCalledWith(work.id, deleteRequest(true), user);
            // Proven before the delete: the name still answers the id recorded at its create,
            // read with the Work's own (platform) credential resolution.
            expect(gitFacade.getRepositoryIdentity).toHaveBeenCalledWith(
                ORG,
                'anon-1d565e12-directory',
                { userId: USER_ID, providerId: 'github', workId: work.id },
            );
            expect(outcome).toEqual({ worksDeleted: 1, reposDeleted: 1, worksKept: 0, failed: 0 });
        });

        it('deletes only the repositories that are provably the platform-made repository of that Work', async () => {
            const eligible = managedWork('eligible');
            const ownGithub = managedWork('own-github', {
                storageProvider: 'user-github',
                owner: 'someone',
                sourceRepository: {
                    url: 'https://github.com/someone/own-github-data',
                    owner: 'someone',
                    repo: 'own-github-data',
                    type: 'data_repo',
                    importedAt: '2026-12-02T10:00:00.000Z',
                    repositoryId: '77',
                    relatedRepositories: { data: { owner: 'someone', repo: 'own-github-data' } },
                },
            });
            const otherOrg = managedWork('other-org');
            otherOrg.sourceRepository.owner = 'another-org';
            otherOrg.sourceRepository.relatedRepositories.data.owner = 'another-org';
            const noRecordedId = managedWork('no-id');
            delete noRecordedId.sourceRepository.repositoryId;
            const replaced = managedWork('replaced');
            const renamed = managedWork('renamed');
            const namedElsewhere = managedWork('named-elsewhere');
            const gone = managedWork('gone');
            const works = [
                eligible,
                ownGithub,
                otherOrg,
                noRecordedId,
                replaced,
                renamed,
                namedElsewhere,
                gone,
            ];
            const { service, lifecycle, gitFacade, workRepository } = build(works);
            gitFacade.getRepositoryIdentity.mockImplementation(
                async (owner: string, repo: string) => {
                    if (repo.endsWith('-replaced'))
                        return { id: '999999', fullName: `${owner}/${repo}` };
                    if (repo.endsWith('-renamed'))
                        return {
                            id: renamed.sourceRepository.repositoryId,
                            fullName: `${owner}/new-name`,
                        };
                    if (repo.endsWith('-gone')) return null;
                    const work = works.find(
                        (w) => w.sourceRepository.relatedRepositories.data.repo === repo,
                    );
                    return {
                        id: work!.sourceRepository.repositoryId,
                        fullName: `${owner}/${repo}`,
                    };
                },
            );
            workRepository.findOtherWorksNamingRepository.mockImplementation(
                async (_owner: string, repo: string) =>
                    repo.endsWith('-named-elsewhere') ? ['work-of-a-signed-up-account'] : [],
            );

            const outcome = await service.cleanUpWorks(anonymousUser(), 'on', NOW);

            const requests = new Map(
                lifecycle.deleteWork.mock.calls.map(([workId, dto]) => [workId, dto]),
            );
            expect(requests.get(eligible.id)).toEqual(deleteRequest(true));
            for (const kept of [
                ownGithub,
                otherOrg,
                noRecordedId,
                replaced,
                renamed,
                namedElsewhere,
                gone,
            ]) {
                expect(requests.get(kept.id)).toEqual(deleteRequest(false));
            }
            // A repository outside the platform org is never even looked up on GitHub.
            const lookedUp = gitFacade.getRepositoryIdentity.mock.calls.map(([, repo]) => repo);
            expect(lookedUp).not.toContain('own-github-data');
            expect(lookedUp).not.toContain(otherOrg.sourceRepository.relatedRepositories.data.repo);
            expect(lookedUp).not.toContain(
                noRecordedId.sourceRepository.relatedRepositories.data.repo,
            );
            expect(outcome).toEqual({ worksDeleted: 8, reposDeleted: 1, worksKept: 0, failed: 0 });
        });

        it('deletes no repository while Ever Works Git storage is switched off (the delete would not use the platform credential)', async () => {
            process.env.STORAGE_EVER_WORKS_GIT_ENABLED = 'false';
            const work = managedWork('storage-off');
            const { service, lifecycle, gitFacade } = build([work]);

            const outcome = await service.cleanUpWorks(anonymousUser(), 'on', NOW);

            expect(lifecycle.deleteWork).toHaveBeenCalledWith(
                work.id,
                deleteRequest(false),
                expect.anything(),
            );
            expect(gitFacade.getRepositoryIdentity).not.toHaveBeenCalled();
            expect(outcome.reposDeleted).toBe(0);
        });

        it('deletes no repository while the platform token is not set (the lookup and the delete would fall back to the anonymous account, which has no GitHub connection)', async () => {
            delete process.env.EVER_WORKS_CUSTOMERS_GITHUB_PAT;
            const work = managedWork('no-platform-token');
            const { service, lifecycle, gitFacade } = build([work]);

            const outcome = await service.cleanUpWorks(anonymousUser(), 'on', NOW);

            // The Work still goes (its site and DNS record with it); its repository stays.
            expect(lifecycle.deleteWork).toHaveBeenCalledWith(
                work.id,
                deleteRequest(false),
                expect.anything(),
            );
            expect(gitFacade.getRepositoryIdentity).not.toHaveBeenCalled();
            expect(outcome).toEqual({ worksDeleted: 1, reposDeleted: 0, worksKept: 0, failed: 0 });
        });

        it('never touches a Work that another account shares, accepted, was handed or was offered', async () => {
            const member = managedWork('member');
            const accepted = managedWork('accepted');
            const handedOver = managedWork('handed-over');
            const offered = managedWork('offered');
            const orgShared = managedWork('org-shared', { organizationId: 'org-shared' });
            const workspaceShared = managedWork('workspace-shared', {
                organizationId: 'org-solo',
            });
            const unshared = managedWork('unshared');
            const ctx = build([
                member,
                accepted,
                handedOver,
                offered,
                orgShared,
                workspaceShared,
                unshared,
            ]);
            ctx.workMembers.findByWork.mockImplementation(async (workId: string) =>
                workId === member.id
                    ? [
                          { workId, userId: USER_ID, role: 'owner' },
                          { workId, userId: 'signed-up-account', role: 'editor' },
                      ]
                    : [{ workId, userId: USER_ID, role: 'owner' }],
            );
            ctx.invitations.listForWork.mockImplementation(async (workId: string) => {
                if (workId === accepted.id) {
                    return [{ workId, role: 'viewer', status: 'accepted', acceptedByUserId: 'x' }];
                }
                if (workId === handedOver.id) {
                    return [
                        {
                            workId,
                            role: 'owner-claim',
                            status: 'expired',
                            transferState: { status: 'pending_recipient_acceptance' },
                        },
                    ];
                }
                if (workId === offered.id) {
                    return [{ workId, role: 'owner-claim', status: 'pending' }];
                }
                return [];
            });
            ctx.organizationMembers.listForOrganization.mockImplementation(async (id: string) =>
                id === 'org-shared'
                    ? [{ userId: USER_ID }, { userId: 'signed-up-account' }]
                    : [{ userId: USER_ID }],
            );
            ctx.organizations.findById.mockImplementation(async (id: string) => ({
                id,
                tenantId: `tenant-of-${id}`,
            }));
            ctx.users.findOtherTenantMember.mockImplementation(async (tenantId: string) =>
                tenantId === 'tenant-of-org-solo' ? { id: 'signed-up-account' } : null,
            );

            const outcome = await ctx.service.cleanUpWorks(anonymousUser(), 'on', NOW);

            expect(ctx.lifecycle.deleteWork).toHaveBeenCalledTimes(1);
            expect(ctx.lifecycle.deleteWork).toHaveBeenCalledWith(
                unshared.id,
                deleteRequest(true),
                expect.anything(),
            );
            // Nothing of a shared Work is even looked up on GitHub.
            expect(ctx.gitFacade.getRepositoryIdentity).toHaveBeenCalledTimes(1);
            expect(outcome).toEqual({ worksDeleted: 1, reposDeleted: 1, worksKept: 6, failed: 0 });
        });

        it('touches nothing of an account that was saved (claimed) since the sweep listed it', async () => {
            const { service, users, workRepository, lifecycle } = build([managedWork('claimed')]);
            users.findById.mockResolvedValue(
                anonymousUser({
                    isAnonymous: false,
                    anonymousExpiresAt: null,
                    registrationProvider: 'local',
                }),
            );

            const outcome = await service.cleanUpWorks(anonymousUser(), 'on', NOW);

            expect(workRepository.findAll).not.toHaveBeenCalled();
            expect(lifecycle.deleteWork).not.toHaveBeenCalled();
            expect(outcome).toEqual({ worksDeleted: 0, reposDeleted: 0, worksKept: 0, failed: 0 });
        });

        it('stops before the delete when the account is saved while its Works are being planned', async () => {
            const { service, users, lifecycle } = build([managedWork('race')]);
            users.findById
                .mockResolvedValueOnce(anonymousUser())
                .mockResolvedValue(anonymousUser({ isAnonymous: false }));

            const outcome = await service.cleanUpWorks(anonymousUser(), 'on', NOW);

            expect(lifecycle.deleteWork).not.toHaveBeenCalled();
            expect(outcome).toEqual({ worksDeleted: 0, reposDeleted: 0, worksKept: 1, failed: 0 });
        });

        it('touches nothing of a demo sandbox or of an account that has not expired', async () => {
            for (const current of [
                anonymousUser({ registrationProvider: 'demo' }),
                anonymousUser({ anonymousExpiresAt: new Date('2026-12-07T00:00:00.000Z') }),
            ]) {
                const { service, users, lifecycle } = build([managedWork('not-yours')]);
                users.findById.mockResolvedValue(current);

                await service.cleanUpWorks(anonymousUser(), 'on', NOW);

                expect(lifecycle.deleteWork).not.toHaveBeenCalled();
            }
        });

        it('leaves App, Repository and Project Works, and a Work still generating, as they are', async () => {
            const app = managedWork('app', { kind: 'app' });
            const wrapped = managedWork('wrapped', { kind: 'repo' });
            const project = managedWork('project', { kind: 'project' });
            const generating = managedWork('generating', {
                generationStartedAt: new Date('2026-12-06T03:00:00.000Z'),
                generationFinishedAt: null,
            });
            const { service, lifecycle, gitFacade } = build([app, wrapped, project, generating]);

            const outcome = await service.cleanUpWorks(anonymousUser(), 'on', NOW);

            expect(lifecycle.deleteWork).not.toHaveBeenCalled();
            expect(gitFacade.getRepositoryIdentity).not.toHaveBeenCalled();
            expect(outcome).toEqual({ worksDeleted: 0, reposDeleted: 0, worksKept: 4, failed: 0 });
        });

        it('goes on with the other Works when one fails, and counts the failures', async () => {
            const first = managedWork('first');
            const deleteFails = managedWork('delete-fails');
            const lookupFails = managedWork('lookup-fails');
            const repoStays = managedWork('repo-stays');
            const last = managedWork('last');
            const { service, lifecycle, gitFacade } = build([
                first,
                deleteFails,
                lookupFails,
                repoStays,
                last,
            ]);
            const realDelete = lifecycle.deleteWork.getMockImplementation()!;
            lifecycle.deleteWork.mockImplementation(async (workId: string, dto: any) => {
                if (workId === deleteFails.id) throw new Error('cluster unreachable');
                if (workId === repoStays.id) {
                    // The delete path logs a failed repository delete and goes on without it.
                    return {
                        status: 'success',
                        slug: repoStays.slug,
                        message: 'deleted',
                        deleted_repositories: [],
                    };
                }
                return realDelete(workId, dto);
            });
            const realLookup = gitFacade.getRepositoryIdentity.getMockImplementation()!;
            gitFacade.getRepositoryIdentity.mockImplementation(
                async (owner: string, repo: string) => {
                    if (repo.endsWith('-lookup-fails')) throw new Error('GitHub rate limit');
                    return realLookup(owner, repo);
                },
            );

            const outcome = await service.cleanUpWorks(anonymousUser(), 'on', NOW);

            const attempted = lifecycle.deleteWork.mock.calls.map(([workId]) => workId);
            expect(attempted).toEqual([first.id, deleteFails.id, repoStays.id, last.id]);
            expect(outcome).toEqual({ worksDeleted: 3, reposDeleted: 2, worksKept: 0, failed: 3 });
        });
    });

    describe('dry-run', () => {
        it('deletes nothing and reports what it would delete', async () => {
            const eligible = managedWork('eligible');
            const shared = managedWork('shared');
            const { service, lifecycle, workMembers } = build([eligible, shared]);
            workMembers.findByWork.mockImplementation(async (workId: string) =>
                workId === shared.id ? [{ workId, userId: 'signed-up-account' }] : [],
            );
            const log = jest.spyOn(Logger.prototype, 'log');

            const outcome = await service.cleanUpWorks(anonymousUser(), 'dry-run', NOW);

            expect(lifecycle.deleteWork).not.toHaveBeenCalled();
            expect(outcome).toEqual({ worksDeleted: 1, reposDeleted: 1, worksKept: 1, failed: 0 });
            const lines = log.mock.calls.map(([line]) => String(line));
            expect(
                lines.some(
                    (line) =>
                        line.includes('dry run, nothing deleted') &&
                        line.includes(`deleting repository ${fullNameOf(eligible)}`),
                ),
            ).toBe(true);
        });
    });
});
