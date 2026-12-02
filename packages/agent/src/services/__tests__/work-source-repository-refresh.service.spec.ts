import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { Work } from '../../entities/work.entity';
import {
    WorkSourceRepositoryRefreshService,
    assertNoCallerSuppliedTarget,
} from '../work-source-repository-refresh.service';

/**
 * A linked GitHub repository that was transferred or renamed: the Work keeps the old
 * `owner/repo` and every Task on it is refused at dispatch. The refresh points the Work at
 * the repository's new name — read from GitHub, for the SAME repository id, never from the
 * caller.
 *
 * GitHub is a stub here (the git facade double): nothing in this suite calls it.
 */

const OWNER_USER = 'user-1';

function linkedWork(over: Record<string, unknown> = {}, source: Record<string, unknown> = {}) {
    return {
        id: 'work-1',
        userId: OWNER_USER,
        kind: 'repo',
        gitProvider: 'github',
        owner: 'ever-jobs',
        sourceRepository: {
            url: 'https://github.com/ever-jobs/ever-jobs',
            owner: 'ever-jobs',
            repo: 'ever-jobs',
            type: 'repo',
            importedAt: new Date('2026-01-01T00:00:00Z'),
            relatedRepositories: { data: { owner: 'ever-jobs', repo: 'ever-jobs' } },
            ...source,
        },
        ...over,
    };
}

describe('WorkSourceRepositoryRefreshService.followMovedRepository', () => {
    let works: { findById: jest.Mock; update: jest.Mock };
    let git: { getRepositoryIdentity: jest.Mock; getRepositoryIdentityViaInstallation: jest.Mock };
    let activityLog: { log: jest.Mock };
    let publisher: { transaction: jest.Mock; changed: jest.Mock };
    let service: WorkSourceRepositoryRefreshService;

    const run = (trigger: 'manual' | 'dispatch' = 'manual') =>
        service.followMovedRepository('work-1', { trigger, actorUserId: 'editor-1' });

    beforeEach(() => {
        works = {
            findById: jest.fn().mockResolvedValue(linkedWork()),
            update: jest.fn().mockResolvedValue(undefined),
        };
        git = { getRepositoryIdentity: jest.fn(), getRepositoryIdentityViaInstallation: jest.fn() };
        activityLog = { log: jest.fn().mockResolvedValue(undefined) };
        publisher = {
            // `recordAfterWrite` runs the recording inside the publisher's transaction.
            transaction: jest.fn(async (fn: (manager: unknown) => Promise<unknown>) => fn({})),
            changed: jest.fn().mockResolvedValue(2),
        };
        service = new WorkSourceRepositoryRefreshService(
            works as never,
            git as never,
            activityLog as never,
            publisher as never,
        );
    });

    describe('a transferred repository', () => {
        beforeEach(() => {
            git.getRepositoryIdentity.mockResolvedValue({
                id: '4242',
                fullName: 'ever-co/ever-jobs',
            });
        });

        it('points the Work at the new owner, on every field that named the old one', async () => {
            const result = await run();

            expect(result).toEqual({
                outcome: 'updated',
                changed: true,
                previous: 'ever-jobs/ever-jobs',
                current: 'ever-co/ever-jobs',
            });
            expect(works.update).toHaveBeenCalledTimes(1);
            const [workId, patch] = works.update.mock.calls[0];
            expect(workId).toBe('work-1');
            expect(patch.owner).toBe('ever-co');
            expect(patch.sourceRepository).toMatchObject({
                url: 'https://github.com/ever-co/ever-jobs',
                owner: 'ever-co',
                repo: 'ever-jobs',
                repositoryId: '4242',
                type: 'repo',
                relatedRepositories: { data: { owner: 'ever-co', repo: 'ever-jobs' } },
            });
        });

        it('reads the repository with the Work owner’s own credential, under the STORED name', async () => {
            await run();

            expect(git.getRepositoryIdentity).toHaveBeenCalledTimes(1);
            expect(git.getRepositoryIdentity).toHaveBeenCalledWith('ever-jobs', 'ever-jobs', {
                userId: OWNER_USER,
                providerId: 'github',
                workId: 'work-1',
            });
        });

        it('records both names in the activity log and a work.updated domain event', async () => {
            await run('dispatch');

            expect(activityLog.log).toHaveBeenCalledTimes(1);
            const entry = activityLog.log.mock.calls[0][0];
            expect(entry).toMatchObject({
                workId: 'work-1',
                action: 'work.source_repository.followed',
                status: 'completed',
                details: {
                    previousRepository: 'ever-jobs/ever-jobs',
                    currentRepository: 'ever-co/ever-jobs',
                    repositoryId: '4242',
                    trigger: 'dispatch',
                },
            });
            expect(entry.summary).toContain('ever-jobs/ever-jobs');
            expect(entry.summary).toContain('ever-co/ever-jobs');
            expect(publisher.changed).toHaveBeenCalledWith({}, 'work', 'work-1', 'work.updated', {
                changedFields: ['repoUrls'],
            });
        });

        it('attributes a manual refresh to the person who asked, and a dispatch one to the owner', async () => {
            await run('manual');
            expect(activityLog.log.mock.calls[0][0].userId).toBe('editor-1');

            activityLog.log.mockClear();
            works.findById.mockResolvedValue(linkedWork());
            await service.followMovedRepository('work-1', { trigger: 'dispatch' });
            expect(activityLog.log.mock.calls[0][0].userId).toBe(OWNER_USER);
        });

        it('still reports the move when the audit row cannot be written', async () => {
            activityLog.log.mockRejectedValue(new Error('db down'));

            await expect(run()).resolves.toMatchObject({ outcome: 'updated', changed: true });
            expect(works.update).toHaveBeenCalledTimes(1);
        });

        it('leaves a repository of the Work that did NOT move where it was', async () => {
            works.findById.mockResolvedValue(
                linkedWork(
                    {},
                    {
                        relatedRepositories: {
                            data: { owner: 'ever-jobs', repo: 'ever-jobs' },
                            // No explicit owner: it follows the Work-level owner, which is moving.
                            website: { repo: 'ever-jobs-website' },
                            work: { owner: 'someone-else', repo: 'ever-jobs' },
                        },
                    },
                ),
            );

            await run();

            const related = works.update.mock.calls[0][1].sourceRepository.relatedRepositories;
            expect(related.data).toEqual({ owner: 'ever-co', repo: 'ever-jobs' });
            // Pinned to the owner it resolved to before the move.
            expect(related.website).toEqual({ owner: 'ever-jobs', repo: 'ever-jobs-website' });
            // A different owner's repository that merely shares the repo name is not the moved one.
            expect(related.work).toEqual({ owner: 'someone-else', repo: 'ever-jobs' });
        });

        it('does not touch a Work-level owner that is not the old owner', async () => {
            works.findById.mockResolvedValue(linkedWork({ owner: 'another-account' }));

            await run();

            expect(works.update.mock.calls[0][1]).not.toHaveProperty('owner');
        });

        it('keeps a GitHub App link in step with the new name', async () => {
            works.findById.mockResolvedValue(
                linkedWork(
                    {},
                    {
                        auth: {
                            mode: 'github_app_installation',
                            providerId: 'github',
                            installationId: '9001',
                            repoFullName: 'ever-jobs/ever-jobs',
                        },
                    },
                ),
            );

            await run();

            expect(works.update.mock.calls[0][1].sourceRepository.auth).toMatchObject({
                installationId: '9001',
                repoFullName: 'ever-co/ever-jobs',
            });
        });

        it('keeps a hosted GitHub Enterprise URL on its host', async () => {
            works.findById.mockResolvedValue(
                linkedWork({}, { url: 'https://git.example.test/ever-jobs/ever-jobs' }),
            );

            await run();

            expect(works.update.mock.calls[0][1].sourceRepository.url).toBe(
                'https://git.example.test/ever-co/ever-jobs',
            );
        });
    });

    describe('a renamed repository', () => {
        it('updates the repo name and leaves the owner alone', async () => {
            works.findById.mockResolvedValue(
                linkedWork(
                    { owner: 'ever-co' },
                    {
                        url: 'https://github.com/ever-co/old-name',
                        owner: 'ever-co',
                        repo: 'old-name',
                        relatedRepositories: { data: { owner: 'ever-co', repo: 'old-name' } },
                    },
                ),
            );
            git.getRepositoryIdentity.mockResolvedValue({
                id: '77',
                fullName: 'ever-co/new-name',
            });

            const result = await run();

            expect(result).toMatchObject({
                outcome: 'updated',
                previous: 'ever-co/old-name',
                current: 'ever-co/new-name',
            });
            const patch = works.update.mock.calls[0][1];
            expect(patch).not.toHaveProperty('owner');
            expect(patch.sourceRepository).toMatchObject({
                url: 'https://github.com/ever-co/new-name',
                owner: 'ever-co',
                repo: 'new-name',
                relatedRepositories: { data: { owner: 'ever-co', repo: 'new-name' } },
            });
        });

        it('follows a second move once the id is recorded, for the same id', async () => {
            works.findById.mockResolvedValue(
                linkedWork(
                    { owner: 'ever-co' },
                    { owner: 'ever-co', repo: 'new-name', repositoryId: '77' },
                ),
            );
            git.getRepositoryIdentity.mockResolvedValue({ id: '77', fullName: 'ever-co/newer' });

            await expect(run()).resolves.toMatchObject({ outcome: 'updated' });
        });
    });

    describe('answers that are not a move leave the Work untouched', () => {
        const expectUntouched = () => {
            expect(works.update).not.toHaveBeenCalled();
            expect(activityLog.log).not.toHaveBeenCalled();
            expect(publisher.changed).not.toHaveBeenCalled();
        };

        it('is a no-op when GitHub answers the same name (and the id is already recorded)', async () => {
            works.findById.mockResolvedValue(linkedWork({}, { repositoryId: '4242' }));
            git.getRepositoryIdentity.mockResolvedValue({
                id: '4242',
                fullName: 'ever-jobs/ever-jobs',
            });

            await expect(run()).resolves.toEqual({
                outcome: 'unchanged',
                changed: false,
                previous: 'ever-jobs/ever-jobs',
                current: 'ever-jobs/ever-jobs',
            });
            expectUntouched();
        });

        it('treats a difference in letter case alone as the same name', async () => {
            works.findById.mockResolvedValue(linkedWork({}, { repositoryId: '4242' }));
            git.getRepositoryIdentity.mockResolvedValue({
                id: '4242',
                fullName: 'Ever-Jobs/Ever-Jobs',
            });

            await expect(run()).resolves.toMatchObject({ outcome: 'unchanged', changed: false });
            expectUntouched();
        });

        it('refuses when GitHub does not find the repository (404)', async () => {
            git.getRepositoryIdentity.mockResolvedValue(null);

            await expect(run()).resolves.toMatchObject({
                outcome: 'refused',
                changed: false,
                reason: 'repository-not-found',
                current: 'ever-jobs/ever-jobs',
            });
            expectUntouched();
        });

        it('refuses when the name now answers a DIFFERENT repository id', async () => {
            works.findById.mockResolvedValue(linkedWork({}, { repositoryId: '4242' }));
            git.getRepositoryIdentity.mockResolvedValue({
                id: '9999',
                fullName: 'someone-else/ever-jobs',
            });

            await expect(run()).resolves.toMatchObject({
                outcome: 'refused',
                reason: 'repository-id-mismatch',
            });
            expectUntouched();
        });

        it('refuses a different id even when the name is unchanged (a repository re-created under the name)', async () => {
            works.findById.mockResolvedValue(linkedWork({}, { repositoryId: '4242' }));
            git.getRepositoryIdentity.mockResolvedValue({
                id: '9999',
                fullName: 'ever-jobs/ever-jobs',
            });

            await expect(run()).resolves.toMatchObject({
                outcome: 'refused',
                reason: 'repository-id-mismatch',
            });
            expectUntouched();
        });

        it('refuses when GitHub cannot be read (rate limit, transport failure)', async () => {
            git.getRepositoryIdentity.mockRejectedValue(new Error('rate limited'));

            await expect(run()).resolves.toMatchObject({
                outcome: 'refused',
                reason: 'lookup-failed',
            });
            expectUntouched();
        });

        it.each(['evil/../x', 'a/b/c', 'only-one', 'a b/c', '../etc', ''])(
            'refuses a malformed answer %p',
            async (fullName) => {
                git.getRepositoryIdentity.mockResolvedValue({ id: '1', fullName });

                const result = await run();

                expect(result.changed).toBe(false);
                expectUntouched();
            },
        );

        it('refuses an answer that carries no repository id', async () => {
            git.getRepositoryIdentity.mockResolvedValue({ id: '', fullName: 'ever-co/ever-jobs' });

            await expect(run()).resolves.toMatchObject({ outcome: 'refused' });
            expectUntouched();
        });
    });

    describe('backfilling the repository id of a Work linked before it was recorded', () => {
        it('stores the id GitHub reports when it answers the stored name', async () => {
            git.getRepositoryIdentity.mockResolvedValue({
                id: '4242',
                fullName: 'ever-jobs/ever-jobs',
            });

            await expect(run()).resolves.toMatchObject({ outcome: 'unchanged', changed: false });

            expect(works.update).toHaveBeenCalledTimes(1);
            const [workId, patch] = works.update.mock.calls[0];
            expect(workId).toBe('work-1');
            expect(Object.keys(patch)).toEqual(['sourceRepository']);
            // Only `repositoryId` is added; every other field is carried through.
            expect(patch.sourceRepository).toEqual({
                ...linkedWork().sourceRepository,
                repositoryId: '4242',
            });
            expect(activityLog.log).not.toHaveBeenCalled();
            expect(publisher.changed).not.toHaveBeenCalled();
        });

        it('stores it once: the next refresh finds it and writes nothing', async () => {
            const work = linkedWork();
            works.findById.mockResolvedValue(work);
            git.getRepositoryIdentity.mockResolvedValue({
                id: '4242',
                fullName: 'Ever-Jobs/Ever-Jobs',
            });

            await run();
            // The service keeps the in-memory record in step with what it wrote.
            expect((work.sourceRepository as { repositoryId?: string }).repositoryId).toBe('4242');
            await run();

            expect(works.update).toHaveBeenCalledTimes(1);
        });

        it('never replaces an id that is already recorded', async () => {
            works.findById.mockResolvedValue(linkedWork({}, { repositoryId: '4242' }));
            git.getRepositoryIdentity.mockResolvedValue({
                id: '4242',
                fullName: 'ever-jobs/ever-jobs',
            });

            await run();

            expect(works.update).not.toHaveBeenCalled();
        });

        it('stores nothing when GitHub cannot answer', async () => {
            git.getRepositoryIdentity.mockResolvedValue(null);

            await run();

            expect(works.update).not.toHaveBeenCalled();
        });

        it('reports the same outcome when the write fails', async () => {
            git.getRepositoryIdentity.mockResolvedValue({
                id: '4242',
                fullName: 'ever-jobs/ever-jobs',
            });
            works.update.mockRejectedValue(new Error('db down'));

            await expect(run()).resolves.toMatchObject({ outcome: 'unchanged', changed: false });
        });
    });

    describe('Works this does not apply to', () => {
        const expectNotAsked = () => {
            expect(git.getRepositoryIdentity).not.toHaveBeenCalled();
            expect(works.update).not.toHaveBeenCalled();
        };

        it('leaves a non-GitHub provider alone', async () => {
            works.findById.mockResolvedValue(linkedWork({ gitProvider: 'gitlab' }));

            await expect(run()).resolves.toMatchObject({
                outcome: 'unsupported',
                reason: 'not-github',
            });
            expectNotAsked();
        });

        it('leaves a Work with no linked repository alone', async () => {
            works.findById.mockResolvedValue(linkedWork({ sourceRepository: undefined }));

            await expect(run()).resolves.toMatchObject({
                outcome: 'unsupported',
                reason: 'no-linked-repository',
                previous: null,
            });
            expectNotAsked();
        });

        it('leaves a repo-less kind alone', async () => {
            works.findById.mockResolvedValue(linkedWork({ kind: 'project' }));

            await expect(run()).resolves.toMatchObject({
                outcome: 'unsupported',
                reason: 'no-linked-repository',
            });
            expectNotAsked();
        });

        it('answers unsupported for a Work that does not exist', async () => {
            works.findById.mockResolvedValue(null);

            await expect(run()).resolves.toMatchObject({
                outcome: 'unsupported',
                reason: 'work-not-found',
            });
            expectNotAsked();
        });
    });

    describe('a Work linked through the GitHub App whose installation no longer covers the repository', () => {
        const REPO_ID = '4242';
        // A snapshot row id (`github_app_installation_repositories.id`) is a uuid.
        const ROW = (entityId: string) =>
            `00000000-0000-4000-8000-${Buffer.from(entityId).toString('hex').padStart(12, '0')}`;
        // The row the Work was linked through: the STORED installation's snapshot row.
        const LINK_ROW = ROW('ent-A');
        // As both link paths write it: `installationRepositoryId` is that ROW's id, and a
        // Work that was never followed has no `repositoryId`.
        const appWork = (
            auth: Record<string, unknown> = {},
            source: Record<string, unknown> = {},
        ) =>
            linkedWork(
                {},
                {
                    auth: {
                        mode: 'github_app_installation',
                        providerId: 'github',
                        installationId: 'inst-A',
                        installationRepositoryId: LINK_ROW,
                        repoFullName: 'ever-jobs/ever-jobs',
                        ...auth,
                    },
                    ...source,
                },
            );
        // entity id -> installation row
        const rows: Record<string, Record<string, unknown>> = {};
        // snapshot row id -> snapshot row
        const linkRows: Record<string, Record<string, unknown>> = {};
        let installationRepos: { findByGithubRepoId: jest.Mock; findById: jest.Mock };
        let installations: { findById: jest.Mock; findByInstallationId: jest.Mock };

        const snapshot = (entityId: string, githubRepoId = REPO_ID) => ({
            id: ROW(entityId),
            installationEntityId: entityId,
            githubRepoId,
        });
        const installation = (
            entityId: string,
            installationId: string,
            over: Record<string, unknown> = {},
        ) => {
            rows[entityId] = {
                id: entityId,
                installationId,
                createdByUserId: OWNER_USER,
                deletedAt: null,
                suspendedAt: null,
                ...over,
            };
        };

        beforeEach(() => {
            for (const key of Object.keys(rows)) delete rows[key];
            for (const key of Object.keys(linkRows)) delete linkRows[key];
            // The stored installation, and the snapshot row the Work was linked through.
            installation('ent-A', 'inst-A');
            linkRows[LINK_ROW] = snapshot('ent-A');
            works.findById.mockResolvedValue(appWork());
            // The stored installation no longer sees the repository.
            git.getRepositoryIdentity.mockResolvedValue(null);
            git.getRepositoryIdentityViaInstallation.mockResolvedValue({
                id: REPO_ID,
                fullName: 'ever-co/ever-jobs',
            });
            installationRepos = {
                findByGithubRepoId: jest.fn().mockResolvedValue([]),
                findById: jest.fn(async (id: string) => linkRows[id] ?? null),
            };
            installations = {
                findById: jest.fn(async (id: string) => rows[id] ?? null),
                findByInstallationId: jest.fn(
                    async (installationId: string) =>
                        Object.values(rows).find((row) => row.installationId === installationId) ??
                        null,
                ),
            };
            service = new WorkSourceRepositoryRefreshService(
                works as never,
                git as never,
                activityLog as never,
                publisher as never,
                installationRepos as never,
                installations as never,
            );
        });

        const expectRefused = async () => {
            await expect(run()).resolves.toMatchObject({
                outcome: 'refused',
                changed: false,
                reason: 'installation-no-longer-covers-repository',
            });
            expect(works.update).not.toHaveBeenCalled();
            expect(activityLog.log).not.toHaveBeenCalled();
        };

        it('switches to the one installation its owner controls and follows the new name', async () => {
            installation('ent-B', 'inst-B');
            installationRepos.findByGithubRepoId.mockResolvedValue([snapshot('ent-B')]);

            await expect(run()).resolves.toEqual({
                outcome: 'updated',
                changed: true,
                previous: 'ever-jobs/ever-jobs',
                current: 'ever-co/ever-jobs',
            });

            // GitHub's id comes from the link row, never from `installationRepositoryId` itself.
            expect(installationRepos.findById).toHaveBeenCalledWith(LINK_ROW);
            expect(installations.findByInstallationId).toHaveBeenCalledWith('inst-A');
            // Matched by repository ID, and read under the STORED name with that installation.
            expect(installationRepos.findByGithubRepoId).toHaveBeenCalledWith(REPO_ID);
            expect(git.getRepositoryIdentityViaInstallation).toHaveBeenCalledWith(
                'ever-jobs',
                'ever-jobs',
                { userId: OWNER_USER, installationId: 'inst-B' },
            );
            expect(works.update).toHaveBeenCalledTimes(1);
            const patch = works.update.mock.calls[0][1];
            expect(patch.sourceRepository).toMatchObject({
                owner: 'ever-co',
                repo: 'ever-jobs',
                repositoryId: REPO_ID,
                auth: {
                    mode: 'github_app_installation',
                    installationId: 'inst-B',
                    // The new installation's own snapshot row, so the link stays consistent.
                    installationRepositoryId: ROW('ent-B'),
                    repoFullName: 'ever-co/ever-jobs',
                },
            });
            expect(activityLog.log.mock.calls[0][0].details).toMatchObject({
                previousRepository: 'ever-jobs/ever-jobs',
                currentRepository: 'ever-co/ever-jobs',
                previousInstallationId: 'inst-A',
                currentInstallationId: 'inst-B',
                installationSwitchReason: 'installation-no-longer-covers-repository',
            });
        });

        it('uses the id an earlier follow recorded, without reading the link row', async () => {
            works.findById.mockResolvedValue(
                appWork({ installationRepositoryId: undefined }, { repositoryId: REPO_ID }),
            );
            installation('ent-B', 'inst-B');
            installationRepos.findByGithubRepoId.mockResolvedValue([snapshot('ent-B')]);

            await expect(run()).resolves.toMatchObject({ outcome: 'updated' });
            expect(installationRepos.findById).not.toHaveBeenCalled();
            expect(installationRepos.findByGithubRepoId).toHaveBeenCalledWith(REPO_ID);
        });

        it('never reads auth.installationRepositoryId as the GitHub repository id', async () => {
            // A numeric value there is not a row id, and is not trusted as GitHub's id either.
            works.findById.mockResolvedValue(appWork({ installationRepositoryId: REPO_ID }));
            installation('ent-B', 'inst-B');
            installationRepos.findByGithubRepoId.mockResolvedValue([snapshot('ent-B')]);

            await expectRefused();
            expect(installationRepos.findById).not.toHaveBeenCalled();
            expect(installationRepos.findByGithubRepoId).not.toHaveBeenCalled();
        });

        it('refuses when the link row belongs to another installation', async () => {
            linkRows[LINK_ROW] = { ...snapshot('ent-A'), installationEntityId: 'ent-X' };
            installation('ent-B', 'inst-B');
            installationRepos.findByGithubRepoId.mockResolvedValue([snapshot('ent-B')]);

            await expectRefused();
            expect(installationRepos.findByGithubRepoId).not.toHaveBeenCalled();
        });

        it('refuses when a snapshot re-sync removed the link row and no id was recorded', async () => {
            delete linkRows[LINK_ROW];
            installation('ent-B', 'inst-B');
            installationRepos.findByGithubRepoId.mockResolvedValue([snapshot('ent-B')]);

            await expectRefused();
            expect(installationRepos.findByGithubRepoId).not.toHaveBeenCalled();
        });

        it('answers lookup-failed, unchanged, when the link row cannot be read', async () => {
            installationRepos.findById.mockRejectedValue(new Error('db down'));

            await expect(run()).resolves.toMatchObject({
                outcome: 'refused',
                reason: 'lookup-failed',
            });
            expect(installationRepos.findByGithubRepoId).not.toHaveBeenCalled();
            expect(works.update).not.toHaveBeenCalled();
        });

        it('refuses when no installation of the owner covers the repository', async () => {
            installationRepos.findByGithubRepoId.mockResolvedValue([]);

            await expectRefused();
            expect(git.getRepositoryIdentityViaInstallation).not.toHaveBeenCalled();
        });

        it('refuses, and never picks by order, when two installations cover it', async () => {
            installation('ent-B', 'inst-B');
            installation('ent-C', 'inst-C');
            installationRepos.findByGithubRepoId.mockResolvedValue([
                snapshot('ent-B'),
                snapshot('ent-C'),
            ]);

            await expectRefused();
            expect(git.getRepositoryIdentityViaInstallation).not.toHaveBeenCalled();
        });

        it('never uses an installation another user controls', async () => {
            installation('ent-B', 'inst-B', { createdByUserId: 'someone-else' });
            installation('ent-C', 'inst-C', { createdByUserId: null });
            installationRepos.findByGithubRepoId.mockResolvedValue([
                snapshot('ent-B'),
                snapshot('ent-C'),
            ]);

            await expectRefused();
            expect(git.getRepositoryIdentityViaInstallation).not.toHaveBeenCalled();
        });

        it('skips a suspended or deleted installation', async () => {
            installation('ent-B', 'inst-B', { suspendedAt: new Date() });
            installation('ent-C', 'inst-C', { deletedAt: new Date() });
            installationRepos.findByGithubRepoId.mockResolvedValue([
                snapshot('ent-B'),
                snapshot('ent-C'),
            ]);

            await expectRefused();
            expect(git.getRepositoryIdentityViaInstallation).not.toHaveBeenCalled();
        });

        it('lets one live installation win over a suspended one', async () => {
            installation('ent-B', 'inst-B', { suspendedAt: new Date() });
            installation('ent-C', 'inst-C');
            installationRepos.findByGithubRepoId.mockResolvedValue([
                snapshot('ent-B'),
                snapshot('ent-C'),
            ]);

            await expect(run()).resolves.toMatchObject({ outcome: 'updated' });
            expect(works.update.mock.calls[0][1].sourceRepository.auth.installationId).toBe(
                'inst-C',
            );
        });

        it('does not count the stored installation as a second match', async () => {
            installation('ent-A', 'inst-A');
            installation('ent-B', 'inst-B');
            installationRepos.findByGithubRepoId.mockResolvedValue([
                snapshot('ent-A'),
                snapshot('ent-B'),
            ]);

            await expect(run()).resolves.toMatchObject({ outcome: 'updated' });
            expect(works.update.mock.calls[0][1].sourceRepository.auth.installationId).toBe(
                'inst-B',
            );
        });

        it('refuses when the other installation answers a different repository id', async () => {
            installation('ent-B', 'inst-B');
            installationRepos.findByGithubRepoId.mockResolvedValue([snapshot('ent-B')]);
            git.getRepositoryIdentityViaInstallation.mockResolvedValue({
                id: '9999',
                fullName: 'ever-co/other',
            });

            await expectRefused();
        });

        it('refuses when the other installation cannot read it either', async () => {
            installation('ent-B', 'inst-B');
            installationRepos.findByGithubRepoId.mockResolvedValue([snapshot('ent-B')]);
            git.getRepositoryIdentityViaInstallation.mockResolvedValue(null);

            await expectRefused();
        });

        it('refuses without a usable repository id on the record', async () => {
            works.findById.mockResolvedValue(
                linkedWork(
                    {},
                    {
                        auth: {
                            mode: 'github_app_installation',
                            providerId: 'github',
                            installationId: 'inst-A',
                        },
                    },
                ),
            );

            await expectRefused();
            expect(installationRepos.findByGithubRepoId).not.toHaveBeenCalled();
        });

        it('leaves a Work whose stored installation still reads the repository on it, with no candidate query (only the missing id is recorded)', async () => {
            git.getRepositoryIdentity.mockResolvedValue({
                id: REPO_ID,
                fullName: 'ever-jobs/ever-jobs',
            });

            await expect(run()).resolves.toMatchObject({ outcome: 'unchanged', changed: false });
            expect(installationRepos.findByGithubRepoId).not.toHaveBeenCalled();
            expect(installations.findById).not.toHaveBeenCalled();
            // The one write is the backfill: `repositoryId` added, the installation kept.
            expect(works.update).toHaveBeenCalledTimes(1);
            expect(works.update.mock.calls[0][1]).toEqual({
                sourceRepository: { ...appWork().sourceRepository, repositoryId: REPO_ID },
            });
            expect(activityLog.log).not.toHaveBeenCalled();
        });

        describe('backfilling the id of a Work linked through the App, against its link row', () => {
            beforeEach(() => {
                git.getRepositoryIdentity.mockResolvedValue({
                    id: REPO_ID,
                    fullName: 'ever-jobs/ever-jobs',
                });
            });

            it('records the id when the link row names the same repository', async () => {
                await expect(run()).resolves.toMatchObject({ outcome: 'unchanged' });

                expect(installationRepos.findById).toHaveBeenCalledWith(LINK_ROW);
                expect(works.update.mock.calls[0][1].sourceRepository.repositoryId).toBe(REPO_ID);
            });

            it('refuses, writing nothing, when the link row names ANOTHER repository (a new one under the old name)', async () => {
                linkRows[LINK_ROW] = snapshot('ent-A', '9999');

                await expect(run()).resolves.toMatchObject({
                    outcome: 'refused',
                    changed: false,
                    reason: 'repository-id-mismatch',
                });
                expect(works.update).not.toHaveBeenCalled();
            });

            it('records GitHub’s id when a snapshot re-sync removed the link row', async () => {
                delete linkRows[LINK_ROW];

                await expect(run()).resolves.toMatchObject({ outcome: 'unchanged' });

                expect(works.update.mock.calls[0][1].sourceRepository.repositoryId).toBe(REPO_ID);
            });

            it('writes nothing, and stays unchanged, when the link row cannot be read', async () => {
                installationRepos.findById.mockRejectedValue(new Error('db down'));

                await expect(run()).resolves.toMatchObject({ outcome: 'unchanged' });

                expect(works.update).not.toHaveBeenCalled();
            });

            it('never records an id that is not a GitHub numeric id', async () => {
                git.getRepositoryIdentity.mockResolvedValue({
                    id: 'not-a-number',
                    fullName: 'ever-jobs/ever-jobs',
                });

                await expect(run()).resolves.toMatchObject({ outcome: 'unchanged' });

                expect(works.update).not.toHaveBeenCalled();
            });
        });

        it.each([
            ['a rate limit', new Error('GitHub API rate limit exceeded')],
            ['a network error', new Error('getaddrinfo ENOTFOUND api.github.com')],
        ])('does not fall back on %s', async (_label, error) => {
            git.getRepositoryIdentity.mockRejectedValue(error);

            await expect(run()).resolves.toMatchObject({
                outcome: 'refused',
                reason: 'lookup-failed',
            });
            expect(installationRepos.findByGithubRepoId).not.toHaveBeenCalled();
            expect(works.update).not.toHaveBeenCalled();
        });

        it('answers lookup-failed, not a switch, when the other installation read hits a rate limit', async () => {
            installation('ent-B', 'inst-B');
            installationRepos.findByGithubRepoId.mockResolvedValue([snapshot('ent-B')]);
            git.getRepositoryIdentityViaInstallation.mockRejectedValue(new Error('rate limit'));

            await expect(run()).resolves.toMatchObject({
                outcome: 'refused',
                reason: 'lookup-failed',
            });
            expect(works.update).not.toHaveBeenCalled();
        });

        it('keeps the old answer for a Work not linked through the App', async () => {
            works.findById.mockResolvedValue(linkedWork());

            await expect(run()).resolves.toMatchObject({
                outcome: 'refused',
                reason: 'repository-not-found',
            });
            expect(installationRepos.findByGithubRepoId).not.toHaveBeenCalled();
        });
    });

    it('runs without the optional audit and domain-event collaborators', async () => {
        const bare = new WorkSourceRepositoryRefreshService(works as never, git as never);
        git.getRepositoryIdentity.mockResolvedValue({ id: '4242', fullName: 'ever-co/ever-jobs' });

        await expect(
            bare.followMovedRepository('work-1', { trigger: 'dispatch' }),
        ).resolves.toMatchObject({ outcome: 'updated' });
    });
});

/**
 * What each repository role of the Work resolves to, through the Work entity's OWN getters
 * (`getRepoOwner(role)` + `getDataRepo` / `getMainRepo` / `getWebsiteRepo`) — the names every
 * Task, generation and deploy path acts on. A followed move may change the role that named the
 * moved repository and nothing else: a role that resolved through the Work-level `owner`, or to
 * a name derived from the slug, must not be dragged to the new owner, where GitHub never reported
 * it (and where a different repository may carry that name).
 */
describe('WorkSourceRepositoryRefreshService — every role of the Work, before and after', () => {
    const rolesOf = (work: Work) => ({
        data: `${work.getRepoOwner('data')}/${work.getDataRepo()}`,
        work: `${work.getRepoOwner('work')}/${work.getMainRepo()}`,
        website: `${work.getRepoOwner('website')}/${work.getWebsiteRepo()}`,
    });

    async function follow(
        fields: Record<string, unknown>,
        answer: { id: string; fullName: string },
    ) {
        const entity = () => Object.assign(new Work(), structuredClone(fields));
        const works = { findById: jest.fn().mockResolvedValue(entity()), update: jest.fn() };
        const git = { getRepositoryIdentity: jest.fn().mockResolvedValue(answer) };
        const service = new WorkSourceRepositoryRefreshService(works as never, git as never);
        const result = await service.followMovedRepository('work-1', { trigger: 'dispatch' });
        const patch = works.update.mock.calls[0]?.[1] ?? {};
        return {
            result,
            patch,
            before: rolesOf(entity()),
            after: rolesOf(Object.assign(entity(), patch)),
        };
    }

    const directoryWork = (source: Record<string, unknown>) => ({
        id: 'work-1',
        userId: OWNER_USER,
        kind: 'directory',
        slug: 'foo',
        gitProvider: 'github',
        owner: 'acme',
        sourceRepository: {
            url: 'https://github.com/acme/foo-data',
            owner: 'acme',
            repo: 'foo-data',
            type: 'data_repo',
            importedAt: new Date('2026-01-01T00:00:00Z'),
            ...source,
        },
    });

    it('a transferred data repository moves the data role only, not the website or main repository', async () => {
        const { result, patch, before, after } = await follow(
            directoryWork({ relatedRepositories: { data: { owner: 'acme', repo: 'foo-data' } } }),
            { id: '4242', fullName: 'newco/foo-data' },
        );

        expect(result).toMatchObject({ outcome: 'updated', current: 'newco/foo-data' });
        expect(patch.owner).toBe('newco');
        expect(after).toEqual({
            data: 'newco/foo-data',
            work: before.work,
            website: before.website,
        });
        expect(before).toEqual({
            data: 'acme/foo-data',
            work: 'acme/foo',
            website: 'acme/foo-website',
        });
    });

    it('a renamed data repository with no related entry (derived from the slug): the Task follows it', async () => {
        const { result, before, after } = await follow(
            directoryWork({ type: 'link_existing', relatedRepositories: undefined }),
            { id: '4242', fullName: 'acme/foo-data-v2' },
        );

        expect(result).toMatchObject({ outcome: 'updated', current: 'acme/foo-data-v2' });
        expect(after).toEqual({
            data: 'acme/foo-data-v2',
            work: before.work,
            website: before.website,
        });
    });

    it('a transferred data repository with no related entry: data follows, the other roles stay', async () => {
        const { patch, before, after } = await follow(
            directoryWork({ type: 'link_existing', relatedRepositories: undefined }),
            { id: '4242', fullName: 'newco/foo-data' },
        );

        expect(patch.owner).toBe('newco');
        expect(after).toEqual({
            data: 'newco/foo-data',
            work: before.work,
            website: before.website,
        });
    });

    it('an App Work follows its Work Repository (the website role) and nothing else', async () => {
        const { result, patch, after } = await follow(
            {
                ...directoryWork({
                    url: 'https://github.com/acme/foo',
                    repo: 'foo',
                    type: 'app_link',
                    relatedRepositories: { website: { owner: 'acme', repo: 'foo' } },
                }),
                kind: 'app',
            },
            { id: '77', fullName: 'newco/foo' },
        );

        expect(result).toMatchObject({ outcome: 'updated', current: 'newco/foo' });
        expect(after.website).toBe('newco/foo');
        // An App Work has no `data` or `work` role (`work-capabilities.ts`): no entry is invented for one.
        expect(patch.sourceRepository.relatedRepositories).toEqual({
            website: { owner: 'newco', repo: 'foo' },
        });
    });
});

describe('assertNoCallerSuppliedTarget', () => {
    it.each([
        { owner: 'x' },
        { repo: 'y' },
        { url: 'https://github.com/x/y' },
        { fullName: 'x/y' },
        { repositoryId: '1' },
        { target: { owner: 'x', repo: 'y' } },
        { sourceRepository: { owner: 'x', repo: 'y' } },
    ])('refuses a body that names a target: %j', (body) => {
        expect(() => assertNoCallerSuppliedTarget(body)).toThrow(BadRequestException);
    });

    it.each([undefined, null, {}, '', []])('lets an empty body through: %p', (body) => {
        expect(() => assertNoCallerSuppliedTarget(body)).not.toThrow();
    });
});
