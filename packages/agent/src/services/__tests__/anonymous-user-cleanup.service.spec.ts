import { AnonymousUserCleanupService } from '../anonymous-user-cleanup.service';

describe('AnonymousUserCleanupService (EW-617 G2)', () => {
    const buildService = (storage?: { deleteAllByOwner?: jest.Mock; providerName?: string }) => {
        const userRepository = {
            findExpiredAnonymous: jest.fn(),
            deleteAnonymous: jest.fn().mockResolvedValue(undefined),
        } as any;
        const service = new AnonymousUserCleanupService(userRepository, storage);
        return { service, userRepository, storage };
    };

    it('returns an empty summary when no expired anonymous users exist', async () => {
        const { service, userRepository } = buildService();
        userRepository.findExpiredAnonymous.mockResolvedValue([]);

        const summary = await service.purgeExpired();

        expect(summary).toEqual({
            scanned: 0,
            deleted: 0,
            failed: 0,
            failures: [],
            storageDeleted: 0,
            storageFailed: 0,
        });
        expect(userRepository.deleteAnonymous).not.toHaveBeenCalled();
    });

    it('deletes every expired anonymous user and counts successes', async () => {
        const { service, userRepository } = buildService();
        userRepository.findExpiredAnonymous.mockResolvedValue([
            { id: 'u-1' },
            { id: 'u-2' },
            { id: 'u-3' },
        ]);

        const summary = await service.purgeExpired();

        expect(userRepository.deleteAnonymous).toHaveBeenCalledTimes(3);
        expect(userRepository.deleteAnonymous).toHaveBeenNthCalledWith(1, 'u-1');
        expect(userRepository.deleteAnonymous).toHaveBeenNthCalledWith(2, 'u-2');
        expect(userRepository.deleteAnonymous).toHaveBeenNthCalledWith(3, 'u-3');
        expect(summary).toMatchObject({ scanned: 3, deleted: 3, failed: 0, failures: [] });
    });

    it('continues past a single delete failure and reports it', async () => {
        const { service, userRepository } = buildService();
        userRepository.findExpiredAnonymous.mockResolvedValue([
            { id: 'u-1' },
            { id: 'u-stuck' },
            { id: 'u-3' },
        ]);
        userRepository.deleteAnonymous
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error('fk constraint'))
            .mockResolvedValueOnce(undefined);

        const summary = await service.purgeExpired();

        expect(summary.scanned).toBe(3);
        expect(summary.deleted).toBe(2);
        expect(summary.failed).toBe(1);
        expect(summary.failures).toEqual([{ userId: 'u-stuck', error: 'fk constraint' }]);
    });

    it('passes the `now` argument through to the repository for testability', async () => {
        const { service, userRepository } = buildService();
        userRepository.findExpiredAnonymous.mockResolvedValue([]);

        const fixedNow = new Date('2026-05-14T03:17:00.000Z');
        await service.purgeExpired(fixedNow);

        expect(userRepository.findExpiredAnonymous).toHaveBeenCalledWith(fixedNow);
    });

    // EW-637 follow-up — when a storage plugin is wired, GC its files
    // BEFORE the user row goes away (so the prefix is still derivable
    // from userId).
    describe('storage GC integration', () => {
        it('calls backend.deleteAllByOwner for each expired user and tallies counts', async () => {
            const storage = {
                deleteAllByOwner: jest
                    .fn()
                    .mockResolvedValueOnce({ deleted: 2 })
                    .mockResolvedValueOnce({ deleted: 5 }),
                providerName: 'local-fs',
            };
            const { service, userRepository } = buildService(storage);
            userRepository.findExpiredAnonymous.mockResolvedValue([{ id: 'u-a' }, { id: 'u-b' }]);

            const summary = await service.purgeExpired();

            expect(storage.deleteAllByOwner).toHaveBeenCalledTimes(2);
            expect(storage.deleteAllByOwner).toHaveBeenNthCalledWith(1, 'u-a');
            expect(storage.deleteAllByOwner).toHaveBeenNthCalledWith(2, 'u-b');
            expect(summary.storageDeleted).toBe(7);
            expect(summary.storageFailed).toBe(0);
            expect(summary.deleted).toBe(2);
        });

        it('still deletes the user row when storage GC fails for that user', async () => {
            const storage = {
                deleteAllByOwner: jest
                    .fn()
                    .mockResolvedValueOnce({ deleted: 1 })
                    .mockRejectedValueOnce(new Error('s3 5xx')),
                providerName: 'aws-s3',
            };
            const { service, userRepository } = buildService(storage);
            userRepository.findExpiredAnonymous.mockResolvedValue([
                { id: 'u-ok' },
                { id: 'u-bad-storage' },
            ]);

            const summary = await service.purgeExpired();

            expect(summary.storageFailed).toBe(1);
            expect(summary.storageDeleted).toBe(1);
            // Critical: row delete still happens — TTL contract holds even when storage misbehaves.
            expect(userRepository.deleteAnonymous).toHaveBeenCalledWith('u-bad-storage');
            expect(summary.deleted).toBe(2);
        });

        it('skips storage GC silently when no plugin is wired (legacy local-fs deployments)', async () => {
            const { service, userRepository } = buildService(undefined);
            userRepository.findExpiredAnonymous.mockResolvedValue([{ id: 'u-1' }]);

            const summary = await service.purgeExpired();

            expect(summary.storageDeleted).toBe(0);
            expect(summary.storageFailed).toBe(0);
            expect(summary.deleted).toBe(1);
        });
    });

    // Knowledge library — an Organization's shared folders record their
    // creator in `memory_folders.userId` (FK `ON DELETE CASCADE`), so they
    // must change hands before the creator's row is deleted.
    describe('shared folder hand-over', () => {
        const ORG = 'org-1';
        const TENANT = 'tenant-1';

        const buildWithFolders = () => {
            const userRepository = {
                findExpiredAnonymous: jest.fn(),
                deleteAnonymous: jest.fn().mockResolvedValue(undefined),
                findById: jest.fn(async (id: string) => ({ id, tenantId: TENANT })),
                findOtherTenantMember: jest.fn(async () => ({ id: 'u-member', tenantId: TENANT })),
            } as any;
            const memoryFolders = {
                listOrganizationIdsWithFoldersCreatedBy: jest.fn(async () => [ORG]),
                reassignOrganizationFolders: jest.fn(async () => 2),
            } as any;
            const organizations = {
                findById: jest.fn(async () => ({ id: ORG, tenantId: TENANT })),
            } as any;
            const tenants = {
                findById: jest.fn(async () => ({ id: TENANT, ownerUserId: 'u-owner' })),
            } as any;
            const storage = { deleteAllByOwner: jest.fn(async () => ({ deleted: 0 })) };
            const service = new AnonymousUserCleanupService(
                userRepository,
                storage,
                memoryFolders,
                organizations,
                tenants,
            );
            return { service, userRepository, memoryFolders, organizations, tenants, storage };
        };

        it('hands the shared folders to the Tenant owner before the row is deleted', async () => {
            const { service, userRepository, memoryFolders } = buildWithFolders();
            userRepository.findExpiredAnonymous.mockResolvedValue([{ id: 'u-anon' }]);

            const summary = await service.purgeExpired();

            expect(memoryFolders.listOrganizationIdsWithFoldersCreatedBy).toHaveBeenCalledWith(
                'u-anon',
            );
            expect(memoryFolders.reassignOrganizationFolders).toHaveBeenCalledWith(
                ORG,
                'u-anon',
                'u-owner',
            );
            expect(userRepository.findOtherTenantMember).not.toHaveBeenCalled();
            expect(
                memoryFolders.reassignOrganizationFolders.mock.invocationCallOrder[0],
            ).toBeLessThan(userRepository.deleteAnonymous.mock.invocationCallOrder[0]);
            expect(summary).toMatchObject({ deleted: 1, failed: 0 });
        });

        it('hands them to another member when the deleted user owns the Tenant', async () => {
            const { service, userRepository, memoryFolders, tenants } = buildWithFolders();
            tenants.findById.mockResolvedValue({ id: TENANT, ownerUserId: 'u-anon' });
            userRepository.findExpiredAnonymous.mockResolvedValue([{ id: 'u-anon' }]);

            await service.purgeExpired();

            expect(userRepository.findOtherTenantMember).toHaveBeenCalledWith(TENANT, 'u-anon');
            expect(memoryFolders.reassignOrganizationFolders).toHaveBeenCalledWith(
                ORG,
                'u-anon',
                'u-member',
            );
            expect(userRepository.deleteAnonymous).toHaveBeenCalledWith('u-anon');
        });

        it('passes over a Tenant owner who has left the Tenant', async () => {
            const { service, userRepository, memoryFolders } = buildWithFolders();
            userRepository.findById.mockResolvedValue({ id: 'u-owner', tenantId: 'elsewhere' });
            userRepository.findExpiredAnonymous.mockResolvedValue([{ id: 'u-anon' }]);

            await service.purgeExpired();

            expect(memoryFolders.reassignOrganizationFolders).toHaveBeenCalledWith(
                ORG,
                'u-anon',
                'u-member',
            );
        });

        it('leaves the folders to the cascade when the user was the last member', async () => {
            const { service, userRepository, memoryFolders, tenants } = buildWithFolders();
            tenants.findById.mockResolvedValue({ id: TENANT, ownerUserId: 'u-anon' });
            userRepository.findOtherTenantMember.mockResolvedValue(null);
            userRepository.findExpiredAnonymous.mockResolvedValue([{ id: 'u-anon' }]);

            const summary = await service.purgeExpired();

            expect(memoryFolders.reassignOrganizationFolders).not.toHaveBeenCalled();
            expect(userRepository.deleteAnonymous).toHaveBeenCalledWith('u-anon');
            expect(summary.deleted).toBe(1);
        });

        it('does nothing for a user who created no shared folders', async () => {
            const { service, userRepository, memoryFolders, organizations } = buildWithFolders();
            memoryFolders.listOrganizationIdsWithFoldersCreatedBy.mockResolvedValue([]);
            userRepository.findExpiredAnonymous.mockResolvedValue([{ id: 'u-anon' }]);

            await service.purgeExpired();

            expect(organizations.findById).not.toHaveBeenCalled();
            expect(memoryFolders.reassignOrganizationFolders).not.toHaveBeenCalled();
            expect(userRepository.deleteAnonymous).toHaveBeenCalledWith('u-anon');
        });

        it('keeps a user whose hand-over failed for the next run, and carries on with the batch', async () => {
            const { service, userRepository, memoryFolders, storage } = buildWithFolders();
            memoryFolders.reassignOrganizationFolders
                .mockRejectedValueOnce(new Error('db down'))
                .mockResolvedValueOnce(1);
            userRepository.findExpiredAnonymous.mockResolvedValue([
                { id: 'u-stuck' },
                { id: 'u-next' },
            ]);

            const summary = await service.purgeExpired();

            expect(userRepository.deleteAnonymous).not.toHaveBeenCalledWith('u-stuck');
            expect(storage.deleteAllByOwner).not.toHaveBeenCalledWith('u-stuck');
            expect(userRepository.deleteAnonymous).toHaveBeenCalledWith('u-next');
            expect(summary).toMatchObject({
                scanned: 2,
                deleted: 1,
                failed: 1,
                failures: [{ userId: 'u-stuck', error: 'db down' }],
            });
        });
    });

    // Platform demo mode — the demo sweeper purges one expired sandbox at a time, through the
    // same per-user body `purgeExpired` runs for every expired anonymous user.
    describe('purgeUser (one user)', () => {
        it('deletes the row after its files, and reports what it removed', async () => {
            const storage = { deleteAllByOwner: jest.fn(async () => ({ deleted: 3 })) };
            const { service, userRepository } = buildService(storage);

            const outcome = await service.purgeUser({ id: 'u-1' } as never);

            expect(outcome).toEqual({ deleted: true, storageDeleted: 3, storageFailed: false });
            expect(storage.deleteAllByOwner).toHaveBeenCalledWith('u-1');
            expect(userRepository.deleteAnonymous).toHaveBeenCalledWith('u-1');
            expect(storage.deleteAllByOwner.mock.invocationCallOrder[0]).toBeLessThan(
                userRepository.deleteAnonymous.mock.invocationCallOrder[0],
            );
            expect(userRepository.findExpiredAnonymous).not.toHaveBeenCalled();
        });

        it('still deletes the row when the file clean-up fails', async () => {
            const storage = { deleteAllByOwner: jest.fn().mockRejectedValue(new Error('s3 5xx')) };
            const { service, userRepository } = buildService(storage);

            const outcome = await service.purgeUser({ id: 'u-1' } as never);

            expect(outcome).toEqual({ deleted: true, storageDeleted: 0, storageFailed: true });
            expect(userRepository.deleteAnonymous).toHaveBeenCalledWith('u-1');
        });

        it('answers the failure, without throwing, when the row cannot be deleted', async () => {
            const { service, userRepository } = buildService(undefined);
            userRepository.deleteAnonymous.mockRejectedValue(new Error('fk constraint'));

            const outcome = await service.purgeUser({ id: 'u-1' } as never);

            expect(outcome).toEqual({
                deleted: false,
                storageDeleted: 0,
                storageFailed: false,
                error: 'fk constraint',
            });
        });
    });

    // Handover C4b — the Works of an expired anonymous account, behind
    // `ANONYMOUS_USER_REPO_CLEANUP_ENABLED` (off by default).
    describe('Work clean-up switch', () => {
        const SWITCH = 'ANONYMOUS_USER_REPO_CLEANUP_ENABLED';
        const NOW = new Date('2026-12-06T03:17:00Z');
        let saved: string | undefined;

        beforeEach(() => {
            saved = process.env[SWITCH];
            delete process.env[SWITCH];
        });

        afterEach(() => {
            if (saved === undefined) {
                delete process.env[SWITCH];
            } else {
                process.env[SWITCH] = saved;
            }
        });

        const buildWithWorks = (wired = true) => {
            const userRepository = {
                findExpiredAnonymous: jest.fn().mockResolvedValue([{ id: 'u-1' }, { id: 'u-2' }]),
                deleteAnonymous: jest.fn().mockResolvedValue(undefined),
            } as any;
            const workCleanup = {
                cleanUpWorks: jest.fn(async () => ({
                    worksDeleted: 1,
                    reposDeleted: 1,
                    worksKept: 0,
                    failed: 0,
                })),
            } as any;
            const storage = { deleteAllByOwner: jest.fn(async () => ({ deleted: 1 })) };
            const service = new AnonymousUserCleanupService(
                userRepository,
                storage,
                undefined,
                undefined,
                undefined,
                wired ? workCleanup : undefined,
            );
            return { service, userRepository, workCleanup, storage };
        };

        it.each([undefined, '', 'false', '1', 'yes', 'on', 'TRUE-ish'])(
            'leaves every Work alone when the switch is %p',
            async (value) => {
                if (value !== undefined) {
                    process.env[SWITCH] = value;
                }
                const { service, userRepository, workCleanup } = buildWithWorks();

                const summary = await service.purgeExpired(NOW);

                expect(workCleanup.cleanUpWorks).not.toHaveBeenCalled();
                expect(summary).not.toHaveProperty('workCleanup');
                expect(userRepository.deleteAnonymous).toHaveBeenCalledTimes(2);
            },
        );

        it('cleans up the Works of each account before the account goes when the switch is true', async () => {
            process.env[SWITCH] = ' True ';
            const { service, userRepository, workCleanup, storage } = buildWithWorks();

            const summary = await service.purgeExpired(NOW);

            expect(workCleanup.cleanUpWorks).toHaveBeenNthCalledWith(1, { id: 'u-1' }, 'on', NOW);
            expect(workCleanup.cleanUpWorks).toHaveBeenNthCalledWith(2, { id: 'u-2' }, 'on', NOW);
            // Per account: its Works, then its uploaded files, then its row.
            const cleanUps = workCleanup.cleanUpWorks.mock.invocationCallOrder;
            const fileGc = storage.deleteAllByOwner.mock.invocationCallOrder;
            const deletes = userRepository.deleteAnonymous.mock.invocationCallOrder;
            for (const i of [0, 1]) {
                expect(cleanUps[i]).toBeLessThan(fileGc[i]);
                expect(fileGc[i]).toBeLessThan(deletes[i]);
            }
            expect(cleanUps[1]).toBeGreaterThan(deletes[0]);
            expect(summary.workCleanup).toEqual({
                mode: 'on',
                worksDeleted: 2,
                reposDeleted: 2,
                worksKept: 0,
                failed: 0,
            });
            expect(summary).toMatchObject({ scanned: 2, deleted: 2, failed: 0 });
        });

        it('passes dry-run through, and reports it', async () => {
            process.env[SWITCH] = 'dry-run';
            const { service, workCleanup } = buildWithWorks();

            const summary = await service.purgeExpired(NOW);

            expect(workCleanup.cleanUpWorks).toHaveBeenCalledTimes(2);
            expect(workCleanup.cleanUpWorks).toHaveBeenCalledWith({ id: 'u-1' }, 'dry-run', NOW);
            expect(summary.workCleanup?.mode).toBe('dry-run');
        });

        it('counts a Work clean-up that throws and still removes every account', async () => {
            process.env[SWITCH] = 'true';
            const { service, userRepository, workCleanup } = buildWithWorks();
            workCleanup.cleanUpWorks.mockRejectedValueOnce(new Error('db down'));

            const summary = await service.purgeExpired(NOW);

            expect(userRepository.deleteAnonymous).toHaveBeenCalledWith('u-1');
            expect(userRepository.deleteAnonymous).toHaveBeenCalledWith('u-2');
            expect(summary.workCleanup).toEqual({
                mode: 'on',
                worksDeleted: 1,
                reposDeleted: 1,
                worksKept: 0,
                failed: 1,
            });
            expect(summary).toMatchObject({ deleted: 2, failed: 0 });
        });

        it('removes the accounts as before when the switch is on but the clean-up is not wired', async () => {
            process.env[SWITCH] = 'true';
            const { service, userRepository } = buildWithWorks(false);

            const summary = await service.purgeExpired(NOW);

            expect(userRepository.deleteAnonymous).toHaveBeenCalledTimes(2);
            expect(summary.workCleanup).toEqual({
                mode: 'on',
                worksDeleted: 0,
                reposDeleted: 0,
                worksKept: 0,
                failed: 0,
            });
        });
    });

    describe('shared folder hand-over without the folder repositories wired', () => {
        it('deletes exactly as before', async () => {
            // `buildService` wires no folder repositories and its user
            // repository has no `findOtherTenantMember`: the hand-over must
            // not touch either.
            const { service, userRepository } = buildService(undefined);
            userRepository.findExpiredAnonymous.mockResolvedValue([{ id: 'u-1' }]);

            const summary = await service.purgeExpired();

            expect(userRepository.deleteAnonymous).toHaveBeenCalledWith('u-1');
            expect(summary).toMatchObject({ scanned: 1, deleted: 1, failed: 0, failures: [] });
        });
    });
});
