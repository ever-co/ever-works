jest.mock('@ever-works/agent/database', () => ({ GitHubAppInstallationRepository: class {} }));
jest.mock('../../integrations/github-app/github-app-sync.service', () => ({
    GitHubAppSyncService: class GitHubAppSyncService {},
}));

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
        moduleRef.get.mockImplementation(() => {
            throw new Error('not found');
        });
        await expect(build().resyncForUser(USER)).resolves.toBe(false);
        expect(installations.listByCreatedByUserId).not.toHaveBeenCalled();
    });

    it('returns false when listing the installations fails', async () => {
        installations.listByCreatedByUserId.mockRejectedValue(new Error('db down'));
        await expect(build().resyncForUser(USER)).resolves.toBe(false);
    });
});
