import { requestGitHubAppInstallationAccessTokenDetails } from '@src/utils';

import { GitFacadeService } from '../git.facade';

jest.mock('@src/utils', () => ({
    requestGitHubAppInstallationAccessTokenDetails: jest.fn(),
}));

/**
 * `GitFacadeService.getRepositoryIdentityViaInstallation` — the read the repository
 * refresh makes through ANOTHER installation of the Work's owner.
 *
 * It mints an installation token, so it re-checks the ownership rule itself: an
 * installation another user created, or one that is suspended or deleted, gets no
 * token and no read, whatever the caller passed.
 */

const OWNER = 'user-1';
const ACTIVE = {
    id: 'inst-entity-1',
    installationId: '4242',
    createdByUserId: OWNER,
    deletedAt: null,
    suspendedAt: null,
};

const mint = jest.mocked(requestGitHubAppInstallationAccessTokenDetails);

function makeFacade(installation: unknown = ACTIVE) {
    const installations = { findByInstallationId: jest.fn(async () => installation) };
    const plugin = {
        id: 'github',
        getRepositoryIdentity: jest.fn(async () => ({ id: '556677', fullName: 'ever-co/x' })),
    };
    const registry = {
        get: jest.fn(() => ({
            plugin,
            manifest: { capabilities: ['git-provider'] },
            state: 'loaded',
        })),
        isPluginEnabledForScope: jest.fn(async () => true),
    };
    const facade = new GitFacadeService(
        registry as never,
        {} as never,
        {} as never,
        {} as never,
        installations as never,
    );
    return { facade, installations, plugin };
}

describe('GitFacadeService.getRepositoryIdentityViaInstallation', () => {
    const saved = { id: process.env.GITHUB_APP_ID, key: process.env.GITHUB_APP_PRIVATE_KEY };

    beforeEach(() => {
        mint.mockReset();
        mint.mockResolvedValue({ token: 'ghs_installation', expiresAt: null });
        process.env.GITHUB_APP_ID = 'app-1';
        process.env.GITHUB_APP_PRIVATE_KEY = 'pem-placeholder';
    });

    afterAll(() => {
        if (saved.id === undefined) delete process.env.GITHUB_APP_ID;
        else process.env.GITHUB_APP_ID = saved.id;
        if (saved.key === undefined) delete process.env.GITHUB_APP_PRIVATE_KEY;
        else process.env.GITHUB_APP_PRIVATE_KEY = saved.key;
    });

    it('reads the identity with the owner’s own active installation', async () => {
        const { facade, plugin } = makeFacade();

        await expect(
            facade.getRepositoryIdentityViaInstallation('ever-jobs', 'x', {
                userId: OWNER,
                installationId: '4242',
            }),
        ).resolves.toEqual({ id: '556677', fullName: 'ever-co/x' });
        expect(mint).toHaveBeenCalledTimes(1);
        expect(plugin.getRepositoryIdentity).toHaveBeenCalledWith(
            'ever-jobs',
            'x',
            'ghs_installation',
        );
    });

    it.each([
        ['another user created it', { ...ACTIVE, createdByUserId: 'someone-else' }],
        ['nobody claimed it', { ...ACTIVE, createdByUserId: null }],
        ['it is suspended', { ...ACTIVE, suspendedAt: new Date() }],
        ['it is deleted', { ...ACTIVE, deletedAt: new Date() }],
        ['it does not exist', null],
    ])('mints nothing and reads nothing when %s', async (_label, installation) => {
        const { facade, plugin } = makeFacade(installation);

        await expect(
            facade.getRepositoryIdentityViaInstallation('ever-jobs', 'x', {
                userId: OWNER,
                installationId: '4242',
            }),
        ).resolves.toBeNull();
        expect(mint).not.toHaveBeenCalled();
        expect(plugin.getRepositoryIdentity).not.toHaveBeenCalled();
    });

    it('asks nothing without a user, an installation or a name', async () => {
        const { facade, installations } = makeFacade();

        for (const [owner, repo, input] of [
            ['ever-jobs', 'x', { userId: '', installationId: '4242' }],
            ['ever-jobs', 'x', { userId: OWNER, installationId: '' }],
            ['ever-jobs', '', { userId: OWNER, installationId: '4242' }],
        ] as const) {
            await expect(
                facade.getRepositoryIdentityViaInstallation(owner, repo, input),
            ).resolves.toBeNull();
        }
        expect(installations.findByInstallationId).not.toHaveBeenCalled();
        expect(mint).not.toHaveBeenCalled();
    });
});
