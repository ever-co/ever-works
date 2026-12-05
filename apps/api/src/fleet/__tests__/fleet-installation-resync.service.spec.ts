jest.mock('@ever-works/agent/database', () => ({ GitHubAppInstallationRepository: class {} }));
jest.mock('../../integrations/github-app/github-app-sync.service', () => ({
    GitHubAppSyncService: class GitHubAppSyncService {},
}));

import { UnknownElementException } from '@nestjs/core/errors/exceptions/unknown-element.exception';
import {
    FLEET_INSTALLATION_RESYNC_MIN_INTERVAL_MS,
    FleetInstallationResyncService,
} from '../fleet-installation-resync.service';

const USER = 'user-1';
const installation = (installationId: string, extra: Record<string, unknown> = {}) => ({
    installationId,
    deletedAt: null,
    suspendedAt: null,
    ...extra,
});

describe('FleetInstallationResyncService', () => {
    let installations: { listByCreatedByUserId: jest.Mock };
    let sync: { syncInstallation: jest.Mock };
    let moduleRef: { get: jest.Mock };
    let now: number;

    const build = () =>
        new FleetInstallationResyncService(installations as never, moduleRef as never);

    beforeEach(() => {
        now = 1_000_000;
        jest.spyOn(Date, 'now').mockImplementation(() => now);
        installations = {
            listByCreatedByUserId: jest.fn().mockResolvedValue([installation('172541419')]),
        };
        sync = { syncInstallation: jest.fn().mockResolvedValue({ repositories: [] }) };
        moduleRef = { get: jest.fn().mockReturnValue(sync) };
    });

    afterEach(() => jest.restoreAllMocks());

    it("syncs the owner's installation, scoped to that owner", async () => {
        await expect(build().resyncForUser(USER)).resolves.toBe(true);
        expect(sync.syncInstallation).toHaveBeenCalledWith('172541419', USER);
    });

    it('skips suspended and deleted installations', async () => {
        installations.listByCreatedByUserId.mockResolvedValue([
            installation('1', { suspendedAt: new Date() }),
            installation('2', { deletedAt: new Date() }),
        ]);
        await expect(build().resyncForUser(USER)).resolves.toBe(false);
        expect(sync.syncInstallation).not.toHaveBeenCalled();
    });

    it('syncs an installation at most once per 10 minutes, then again after the window', async () => {
        const service = build();
        await expect(service.resyncForUser(USER)).resolves.toBe(true);

        now += FLEET_INSTALLATION_RESYNC_MIN_INTERVAL_MS - 1;
        await expect(service.resyncForUser(USER)).resolves.toBe(false);
        expect(sync.syncInstallation).toHaveBeenCalledTimes(1);

        now += 1;
        await expect(service.resyncForUser(USER)).resolves.toBe(true);
        expect(sync.syncInstallation).toHaveBeenCalledTimes(2);
    });

    it('spends the slot even when the sync fails, and never throws', async () => {
        sync.syncInstallation.mockRejectedValue(new Error('github down'));
        const service = build();
        await expect(service.resyncForUser(USER)).resolves.toBe(false);
        await expect(service.resyncForUser(USER)).resolves.toBe(false);
        expect(sync.syncInstallation).toHaveBeenCalledTimes(1);
    });

    it('reports false when the installation sync returns nothing (not this owner)', async () => {
        sync.syncInstallation.mockResolvedValue(null);
        await expect(build().resyncForUser(USER)).resolves.toBe(false);
    });

    it('does nothing when the GitHub App sync service is not in the graph', async () => {
        // What Nest really does for an absent provider: it THROWS, never returns undefined.
        moduleRef.get.mockImplementation(() => {
            throw new UnknownElementException('GitHubAppSyncService');
        });
        await expect(build().resyncForUser(USER)).resolves.toBe(false);
        expect(installations.listByCreatedByUserId).not.toHaveBeenCalled();
    });

    it('returns false (never throws) on any other lookup failure', async () => {
        moduleRef.get.mockImplementation(() => {
            throw new Error('wiring fault');
        });
        await expect(build().resyncForUser(USER)).resolves.toBe(false);
        expect(installations.listByCreatedByUserId).not.toHaveBeenCalled();
    });

    it('shares one running sync between concurrent dispatches (no second GitHub call)', async () => {
        let finish: (value: unknown) => void = () => undefined;
        sync.syncInstallation.mockReturnValue(
            new Promise((resolve) => {
                finish = resolve;
            }),
        );
        const service = build();
        const first = service.resyncForUser(USER);
        const second = service.resyncForUser(USER);
        // Let both callers reach the installation loop before the sync settles.
        await new Promise((resolve) => setImmediate(resolve));
        finish({ repositories: [] });

        await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
        expect(sync.syncInstallation).toHaveBeenCalledTimes(1);
    });

    it('syncs only the installations the owner created, each with the owner as the guard', async () => {
        installations.listByCreatedByUserId.mockResolvedValue([
            installation('11'),
            installation('22'),
        ]);
        await expect(build().resyncForUser(USER)).resolves.toBe(true);
        expect(installations.listByCreatedByUserId).toHaveBeenCalledWith(USER);
        expect(sync.syncInstallation.mock.calls).toEqual([
            ['11', USER],
            ['22', USER],
        ]);
    });

    it('returns false when listing the installations fails', async () => {
        installations.listByCreatedByUserId.mockRejectedValue(new Error('db down'));
        await expect(build().resyncForUser(USER)).resolves.toBe(false);
    });
});
