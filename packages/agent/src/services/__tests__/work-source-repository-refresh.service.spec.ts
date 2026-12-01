import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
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
    let git: { getRepositoryIdentity: jest.Mock };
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
        git = { getRepositoryIdentity: jest.fn() };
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

        it('is a no-op when GitHub answers the same name', async () => {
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

    it('runs without the optional audit and domain-event collaborators', async () => {
        const bare = new WorkSourceRepositoryRefreshService(works as never, git as never);
        git.getRepositoryIdentity.mockResolvedValue({ id: '4242', fullName: 'ever-co/ever-jobs' });

        await expect(
            bare.followMovedRepository('work-1', { trigger: 'dispatch' }),
        ).resolves.toMatchObject({ outcome: 'updated' });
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
