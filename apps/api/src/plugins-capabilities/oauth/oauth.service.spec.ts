jest.mock('@ever-works/agent/facades', () => ({ OAuthFacadeService: class {} }));
jest.mock('@ever-works/agent/database', () => ({
    AuthAccountRepository: class {},
    PLUGIN_PROVIDER_PREFIX: 'plugin:',
    buildPluginProviderId: (providerId: string) => `plugin:${providerId}`,
}));
jest.mock('@ever-works/agent/plugins', () => ({ PluginSettingsService: class {} }));

// randomBytes -> deterministic 16-byte output of 0x00 = '00000000000000000000000000000000'
jest.mock('crypto', () => ({
    ...jest.requireActual('crypto'),
    randomBytes: jest.fn(() => Buffer.alloc(16, 0)),
}));

import { BadRequestException } from '@nestjs/common';
import {
    OAuthService,
    READ_PACKAGES_OAUTH_SCOPES,
    scopesBeyondReadPackages,
} from './oauth.service';
import {
    REVOKE_REPLACED_READ_PACKAGES_TOKEN_ENV,
    ReadPackagesTokenRevocationService,
    type TokenRevokeFetch,
} from './read-packages-token-revocation.service';
import type { OAuthFacadeService } from '@ever-works/agent/facades';
import type { AuthAccountRepository } from '@ever-works/agent/database';
import type { PluginSettingsService } from '@ever-works/agent/plugins';

describe('OAuthService', () => {
    let oauthFacade: {
        isConfigured: jest.Mock;
        getAvailableProviders: jest.Mock;
        getAuthenticatedUser: jest.Mock;
        getAccessToken: jest.Mock;
        hasValidCredentials: jest.Mock;
        getAuthorizationUrl: jest.Mock;
        exchangeCodeForToken: jest.Mock;
        revokeToken: jest.Mock;
    };
    let authAccountRepository: {
        findConnectedProviderAccount: jest.Mock;
        upsertProviderAccount: jest.Mock;
    };
    let pluginSettingsService: { getSettings: jest.Mock; updateUserSettings: jest.Mock };
    let service: OAuthService;

    beforeEach(() => {
        oauthFacade = {
            isConfigured: jest.fn(),
            getAvailableProviders: jest.fn(),
            getAuthenticatedUser: jest.fn(),
            getAccessToken: jest.fn(),
            hasValidCredentials: jest.fn(),
            getAuthorizationUrl: jest.fn(),
            exchangeCodeForToken: jest.fn(),
            revokeToken: jest.fn(),
        };
        authAccountRepository = {
            findConnectedProviderAccount: jest.fn(),
            upsertProviderAccount: jest.fn().mockResolvedValue(undefined),
        };
        pluginSettingsService = {
            getSettings: jest.fn(),
            updateUserSettings: jest.fn().mockResolvedValue(undefined),
        };
        service = new OAuthService(
            oauthFacade as unknown as OAuthFacadeService,
            authAccountRepository as unknown as AuthAccountRepository,
            pluginSettingsService as unknown as PluginSettingsService,
        );
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('pass-through helpers', () => {
        it('isConfigured forwards to oauthFacade.isConfigured', () => {
            oauthFacade.isConfigured.mockReturnValue(true);
            expect(service.isConfigured()).toBe(true);

            oauthFacade.isConfigured.mockReturnValue(false);
            expect(service.isConfigured()).toBe(false);
        });

        it('getAvailableProviders returns the facade list verbatim', () => {
            const list = [{ id: 'github', name: 'GitHub', enabled: true }];
            oauthFacade.getAvailableProviders.mockReturnValue(list);

            const result = service.getAvailableProviders();

            expect(result).toBe(list);
        });

        it('hasValidCredentials forwards (userId, providerId)', async () => {
            oauthFacade.hasValidCredentials.mockResolvedValue(true);

            const result = await service.hasValidCredentials('user-1', 'github');

            expect(oauthFacade.hasValidCredentials).toHaveBeenCalledWith('user-1', 'github');
            expect(result).toBe(true);
        });

        it('disconnectProvider forwards (userId, providerId) to oauthFacade.revokeToken', async () => {
            oauthFacade.revokeToken.mockResolvedValue(undefined);

            await service.disconnectProvider('user-1', 'github');

            expect(oauthFacade.revokeToken).toHaveBeenCalledWith('user-1', 'github');
        });
    });

    describe('checkConnection', () => {
        const provider = { id: 'github', name: 'GitHub', enabled: true };

        it('returns Unknown placeholder when provider not in available list', async () => {
            oauthFacade.getAvailableProviders.mockReturnValue([]);

            const result = await service.checkConnection('user-1', 'unknown');

            expect(result).toEqual({
                id: 'unknown',
                name: 'Unknown',
                enabled: false,
                connected: false,
            });
            expect(authAccountRepository.findConnectedProviderAccount).not.toHaveBeenCalled();
        });

        it('returns connected:false when no account or accessToken', async () => {
            oauthFacade.getAvailableProviders.mockReturnValue([provider]);
            authAccountRepository.findConnectedProviderAccount.mockResolvedValue(null);

            const result = await service.checkConnection('user-1', 'github');

            expect(authAccountRepository.findConnectedProviderAccount).toHaveBeenCalledWith(
                'user-1',
                'github',
                { usePluginProviderId: true },
            );
            expect(result).toEqual({ ...provider, connected: false });
            expect(oauthFacade.getAuthenticatedUser).not.toHaveBeenCalled();
        });

        it('returns connected:false when account exists but accessToken is empty', async () => {
            oauthFacade.getAvailableProviders.mockReturnValue([provider]);
            authAccountRepository.findConnectedProviderAccount.mockResolvedValue({
                accessToken: '',
                providerId: 'plugin:github',
            });

            const result = await service.checkConnection('user-1', 'github');

            expect(result).toEqual({ ...provider, connected: false });
            expect(oauthFacade.getAuthenticatedUser).not.toHaveBeenCalled();
        });

        it('returns connected:true with connectionSource=plugin when providerId starts with plugin: prefix', async () => {
            oauthFacade.getAvailableProviders.mockReturnValue([provider]);
            authAccountRepository.findConnectedProviderAccount.mockResolvedValue({
                accessToken: 'tok',
                providerId: 'plugin:github',
            });
            oauthFacade.getAuthenticatedUser.mockResolvedValue({
                username: 'alice',
                email: 'a@b',
                avatarUrl: 'https://x/a.png',
            });

            const result = await service.checkConnection('user-1', 'github');

            expect(oauthFacade.getAuthenticatedUser).toHaveBeenCalledWith('github', 'tok');
            expect(result).toEqual({
                ...provider,
                connected: true,
                username: 'alice',
                email: 'a@b',
                avatarUrl: 'https://x/a.png',
                connectionSource: 'plugin',
            });
        });

        it('returns connectionSource=social when providerId does NOT start with plugin: prefix', async () => {
            oauthFacade.getAvailableProviders.mockReturnValue([provider]);
            authAccountRepository.findConnectedProviderAccount.mockResolvedValue({
                accessToken: 'tok',
                providerId: 'github',
            });
            oauthFacade.getAuthenticatedUser.mockResolvedValue({
                username: 'bob',
                email: 'b@b',
                avatarUrl: undefined,
            });

            const result = await service.checkConnection('user-1', 'github');

            expect(result.connectionSource).toBe('social');
            expect(result.connected).toBe(true);
        });

        it('returns connected:false when getAuthenticatedUser throws (warns, does not propagate)', async () => {
            oauthFacade.getAvailableProviders.mockReturnValue([provider]);
            authAccountRepository.findConnectedProviderAccount.mockResolvedValue({
                accessToken: 'tok',
                providerId: 'plugin:github',
            });
            oauthFacade.getAuthenticatedUser.mockRejectedValue(new Error('upstream 401'));

            const result = await service.checkConnection('user-1', 'github');

            expect(result).toEqual({ ...provider, connected: false });
        });

        it('returns connected:false when findConnectedProviderAccount throws (warns, does not propagate)', async () => {
            oauthFacade.getAvailableProviders.mockReturnValue([provider]);
            authAccountRepository.findConnectedProviderAccount.mockRejectedValue(
                new Error('db down'),
            );

            const result = await service.checkConnection('user-1', 'github');

            expect(result).toEqual({ ...provider, connected: false });
        });
    });

    describe('getUser', () => {
        it('throws BadRequestException when no token returned by facade', async () => {
            oauthFacade.getAccessToken.mockResolvedValue(null);

            await expect(service.getUser('user-1', 'github')).rejects.toBeInstanceOf(
                BadRequestException,
            );
            expect(oauthFacade.getAuthenticatedUser).not.toHaveBeenCalled();
        });

        it('throws BadRequestException with provider-specific message', async () => {
            oauthFacade.getAccessToken.mockResolvedValue(undefined);

            await expect(service.getUser('user-1', 'gitlab')).rejects.toThrow(
                'No valid token for provider gitlab',
            );
        });

        it('forwards token + providerId to getAuthenticatedUser when token exists', async () => {
            oauthFacade.getAccessToken.mockResolvedValue('tok-xyz');
            const user = { id: 'u1', username: 'alice', email: 'a@b' };
            oauthFacade.getAuthenticatedUser.mockResolvedValue(user);

            const result = await service.getUser('user-1', 'github');

            expect(oauthFacade.getAccessToken).toHaveBeenCalledWith('user-1', 'github');
            expect(oauthFacade.getAuthenticatedUser).toHaveBeenCalledWith('github', 'tok-xyz');
            expect(result).toBe(user);
        });
    });

    describe('getOAuthUrl', () => {
        const validSettings = { clientId: 'cid', clientSecret: 'csecret' };

        it('uses provided state verbatim and forwards to oauthFacade.getAuthorizationUrl', async () => {
            pluginSettingsService.getSettings.mockResolvedValue(validSettings);
            oauthFacade.getAuthorizationUrl.mockReturnValue('https://provider/auth?state=abc');

            const result = await service.getOAuthUrl({
                userId: 'user-1',
                providerId: 'github',
                redirectUri: 'https://app/cb',
                state: 'abc',
                forceConsent: true,
            });

            expect(pluginSettingsService.getSettings).toHaveBeenCalledWith('github', {
                includeSecrets: true,
            });
            expect(oauthFacade.getAuthorizationUrl).toHaveBeenCalledWith('github', 'abc', {
                clientId: 'cid',
                clientSecret: 'csecret',
                redirectUri: 'https://app/cb',
                scopes: undefined,
                forceConsent: true,
            });
            expect(result).toEqual({
                url: 'https://provider/auth?state=abc',
                state: 'abc',
            });
        });

        it('generates random state when none provided (16 bytes hex)', async () => {
            pluginSettingsService.getSettings.mockResolvedValue(validSettings);
            oauthFacade.getAuthorizationUrl.mockReturnValue('https://provider/auth');

            const result = await service.getOAuthUrl({
                userId: 'user-1',
                providerId: 'github',
                redirectUri: '',
            });

            // Buffer.alloc(16, 0).toString('hex') === '00000000000000000000000000000000'
            expect(result.state).toBe('00000000000000000000000000000000');
            expect(result.state).toHaveLength(32);
        });

        it('passes forceConsent through (default undefined when omitted)', async () => {
            pluginSettingsService.getSettings.mockResolvedValue(validSettings);
            oauthFacade.getAuthorizationUrl.mockReturnValue('u');

            await service.getOAuthUrl({
                userId: 'user-1',
                providerId: 'github',
                redirectUri: 'https://app/cb',
                state: 's',
            });

            expect(oauthFacade.getAuthorizationUrl).toHaveBeenCalledWith(
                'github',
                's',
                expect.objectContaining({ forceConsent: undefined }),
            );
        });

        it('passes scopes from settings when present', async () => {
            pluginSettingsService.getSettings.mockResolvedValue({
                ...validSettings,
                scopes: ['read:user', 'repo'],
            });
            oauthFacade.getAuthorizationUrl.mockReturnValue('u');

            await service.getOAuthUrl({
                userId: 'user-1',
                providerId: 'github',
                redirectUri: 'https://app/cb',
                state: 's',
            });

            expect(oauthFacade.getAuthorizationUrl).toHaveBeenCalledWith(
                'github',
                's',
                expect.objectContaining({ scopes: ['read:user', 'repo'] }),
            );
        });

        it('throws BadRequestException when clientId missing', async () => {
            pluginSettingsService.getSettings.mockResolvedValue({
                clientSecret: 'csecret',
            });

            await expect(
                service.getOAuthUrl({
                    userId: 'user-1',
                    providerId: 'github',
                    redirectUri: '',
                }),
            ).rejects.toThrow('OAuth credentials not configured for provider: github');
        });

        it('throws BadRequestException when clientSecret missing', async () => {
            pluginSettingsService.getSettings.mockResolvedValue({ clientId: 'cid' });

            await expect(
                service.getOAuthUrl({
                    userId: 'user-1',
                    providerId: 'gitlab',
                    redirectUri: '',
                }),
            ).rejects.toThrow('OAuth credentials not configured for provider: gitlab');
        });

        it('throws BadRequestException when settings is null/undefined', async () => {
            pluginSettingsService.getSettings.mockResolvedValue(null);

            await expect(
                service.getOAuthUrl({
                    userId: 'user-1',
                    providerId: 'github',
                    redirectUri: '',
                }),
            ).rejects.toBeInstanceOf(BadRequestException);
        });
    });

    describe('getReadPackagesOAuthUrl', () => {
        it('asks GitHub for read:packages only, whatever scopes the plugin is configured with', async () => {
            // The token lands in the site's image-pull Secret; it must not be
            // able to publish or overwrite the member's packages.
            pluginSettingsService.getSettings.mockResolvedValue({
                clientId: 'cid',
                clientSecret: 'csecret',
                scopes: ['repo', 'workflow', 'write:packages'],
            });
            oauthFacade.getAuthorizationUrl.mockReturnValue('https://provider/auth?state=rp');

            const result = await service.getReadPackagesOAuthUrl({
                userId: 'user-1',
                providerId: 'github',
                redirectUri: 'https://app/cb',
                state: 'rp',
                forceConsent: true,
            });

            expect(oauthFacade.getAuthorizationUrl).toHaveBeenCalledWith('github', 'rp', {
                clientId: 'cid',
                clientSecret: 'csecret',
                redirectUri: 'https://app/cb',
                scopes: ['read:packages'],
                forceConsent: true,
            });
            expect(result).toEqual({ url: 'https://provider/auth?state=rp', state: 'rp' });
        });

        it('never requests a package write or delete scope', () => {
            expect([...READ_PACKAGES_OAUTH_SCOPES]).toEqual(['read:packages']);
            for (const scope of ['write:packages', 'delete:packages', 'repo']) {
                expect(READ_PACKAGES_OAUTH_SCOPES).not.toContain(scope);
            }
        });

        it('hands the facade a copy, so a caller cannot widen the shared list', async () => {
            pluginSettingsService.getSettings.mockResolvedValue({
                clientId: 'cid',
                clientSecret: 'csecret',
            });
            oauthFacade.getAuthorizationUrl.mockImplementation(
                (_p: string, _s: string, config: { scopes: string[] }) => {
                    config.scopes.push('write:packages');
                    return 'u';
                },
            );

            await service.getReadPackagesOAuthUrl({
                userId: 'user-1',
                providerId: 'github',
                redirectUri: '',
            });

            expect([...READ_PACKAGES_OAUTH_SCOPES]).toEqual(['read:packages']);
        });
    });

    describe('handleOAuthCallback', () => {
        const provider = { id: 'github', name: 'GitHub', enabled: true };
        const validSettings = { clientId: 'cid', clientSecret: 'csecret' };

        beforeEach(() => {
            pluginSettingsService.getSettings.mockResolvedValue(validSettings);
            oauthFacade.exchangeCodeForToken.mockResolvedValue({
                accessToken: 'access',
                refreshToken: 'refresh',
                tokenType: 'Bearer',
                scope: 'repo',
                expiresIn: 3600,
            });
            oauthFacade.getAuthenticatedUser.mockResolvedValue({
                id: 'oauth-id',
                username: 'alice',
                email: 'a@b',
                name: 'Alice',
                avatarUrl: 'https://x/a.png',
            });
            oauthFacade.getAvailableProviders.mockReturnValue([provider]);
        });

        it('exchanges code, fetches user, upserts account with plugin: prefix and connectionSource=plugin', async () => {
            const before = Date.now();
            // EW-722 #20: no `state` arg — CSRF state verification moved to
            // the controller (OAuthStateService) before this method runs.
            const result = await service.handleOAuthCallback('user-1', 'github', 'code-abc');
            const after = Date.now();

            expect(oauthFacade.exchangeCodeForToken).toHaveBeenCalledWith(
                'github',
                'code-abc',
                expect.objectContaining({
                    clientId: 'cid',
                    clientSecret: 'csecret',
                    redirectUri: undefined,
                    scopes: undefined,
                }),
            );
            expect(oauthFacade.getAuthenticatedUser).toHaveBeenCalledWith('github', 'access');

            expect(authAccountRepository.upsertProviderAccount).toHaveBeenCalledTimes(1);
            const arg = authAccountRepository.upsertProviderAccount.mock.calls[0][0];
            expect(arg).toMatchObject({
                userId: 'user-1',
                providerId: 'plugin:github',
                accountId: 'oauth-id',
                accessToken: 'access',
                refreshToken: 'refresh',
                tokenType: 'Bearer',
                scope: 'repo',
                email: 'a@b',
                username: 'alice',
                metadata: {
                    oauthUserId: 'oauth-id',
                    name: 'Alice',
                    avatarUrl: 'https://x/a.png',
                },
            });

            // expiresAt = now + expiresIn(3600)s
            const expectedMin = before + 3600 * 1000 - 50;
            const expectedMax = after + 3600 * 1000 + 50;
            expect(arg.accessTokenExpiresAt).toBeInstanceOf(Date);
            expect((arg.accessTokenExpiresAt as Date).getTime()).toBeGreaterThanOrEqual(
                expectedMin,
            );
            expect((arg.accessTokenExpiresAt as Date).getTime()).toBeLessThanOrEqual(expectedMax);

            expect(result).toEqual({
                id: 'github',
                name: 'GitHub',
                enabled: true,
                connected: true,
                username: 'alice',
                email: 'a@b',
                avatarUrl: 'https://x/a.png',
                connectionSource: 'plugin',
            });
        });

        it('passes accessTokenExpiresAt=undefined when token has no expiresIn', async () => {
            oauthFacade.exchangeCodeForToken.mockResolvedValue({
                accessToken: 'access',
                refreshToken: undefined,
                tokenType: undefined,
                scope: undefined,
            });

            await service.handleOAuthCallback('user-1', 'github', 'code');

            const arg = authAccountRepository.upsertProviderAccount.mock.calls[0][0];
            expect(arg.accessTokenExpiresAt).toBeUndefined();
        });

        it('coerces empty user.email to null in upsert payload', async () => {
            oauthFacade.getAuthenticatedUser.mockResolvedValue({
                id: 'oauth-id',
                username: 'alice',
                email: '',
                name: 'Alice',
                avatarUrl: 'a.png',
            });

            await service.handleOAuthCallback('user-1', 'github', 'code');

            const arg = authAccountRepository.upsertProviderAccount.mock.calls[0][0];
            expect(arg.email).toBeNull();
        });

        it('falls back to providerId when no providerInfo found in available list', async () => {
            oauthFacade.getAvailableProviders.mockReturnValue([]);

            const result = await service.handleOAuthCallback('user-1', 'github', 'code');

            expect(result).toEqual(
                expect.objectContaining({
                    id: 'github',
                    name: 'github',
                    enabled: true,
                }),
            );
        });

        it('uses providerInfo.enabled when available (false)', async () => {
            oauthFacade.getAvailableProviders.mockReturnValue([
                { id: 'github', name: 'GitHub', enabled: false },
            ]);

            const result = await service.handleOAuthCallback('user-1', 'github', 'code');

            expect(result.enabled).toBe(false);
        });

        it('throws BadRequestException when settings missing clientId/clientSecret', async () => {
            pluginSettingsService.getSettings.mockResolvedValue({});

            await expect(service.handleOAuthCallback('user-1', 'github', 'code')).rejects.toThrow(
                'OAuth credentials not configured for provider: github',
            );

            expect(oauthFacade.exchangeCodeForToken).not.toHaveBeenCalled();
            expect(authAccountRepository.upsertProviderAccount).not.toHaveBeenCalled();
        });

        it('propagates exchangeCodeForToken errors', async () => {
            oauthFacade.exchangeCodeForToken.mockRejectedValue(new Error('invalid_grant'));

            await expect(service.handleOAuthCallback('user-1', 'github', 'code')).rejects.toThrow(
                'invalid_grant',
            );
            expect(authAccountRepository.upsertProviderAccount).not.toHaveBeenCalled();
        });
    });

    describe('handleReadPackagesOAuthCallback', () => {
        const validSettings = { clientId: 'cid', clientSecret: 'csecret' };

        beforeEach(() => {
            pluginSettingsService.getSettings.mockResolvedValue(validSettings);
            oauthFacade.exchangeCodeForToken.mockResolvedValue({
                accessToken: 'packages-token',
                tokenType: 'Bearer',
                scope: 'read:packages',
            });
            oauthFacade.getAuthenticatedUser.mockResolvedValue({
                id: 'oauth-id',
                username: 'octocat',
                email: 'octo@example.com',
            });
        });

        it('stores the read-packages token and its GitHub owner login in plugin settings', async () => {
            // EW-722 #20: no `state` arg — verified at the controller.
            const result = await service.handleReadPackagesOAuthCallback(
                'user-1',
                'github',
                'code-abc',
            );

            expect(oauthFacade.exchangeCodeForToken).toHaveBeenCalledWith(
                'github',
                'code-abc',
                expect.objectContaining({ clientId: 'cid', clientSecret: 'csecret' }),
            );
            expect(oauthFacade.getAuthenticatedUser).toHaveBeenCalledWith(
                'github',
                'packages-token',
            );
            expect(pluginSettingsService.updateUserSettings).toHaveBeenCalledWith(
                'github',
                'user-1',
                { readPackagesPat: 'packages-token', readPackagesPatOwner: 'octocat' },
                { secretKeys: ['readPackagesPat'] },
            );
            expect(result).toEqual({ providerId: 'github', connected: true });
        });

        it('still stores the read-packages token when resolving the GitHub owner fails', async () => {
            oauthFacade.getAuthenticatedUser.mockRejectedValueOnce(new Error('rate limited'));

            const result = await service.handleReadPackagesOAuthCallback(
                'user-1',
                'github',
                'code-abc',
            );

            expect(pluginSettingsService.updateUserSettings).toHaveBeenCalledWith(
                'github',
                'user-1',
                { readPackagesPat: 'packages-token', readPackagesPatOwner: '' },
                { secretKeys: ['readPackagesPat'] },
            );
            expect(result).toEqual({ providerId: 'github', connected: true });
        });

        it.each(['read:packages,write:packages', 'read:packages, repo', 'write:packages'])(
            'refuses and does not store a token granted more than read:packages (%s)',
            async (scope) => {
                oauthFacade.exchangeCodeForToken.mockResolvedValueOnce({
                    accessToken: 'broad-token',
                    tokenType: 'Bearer',
                    scope,
                });

                const error = await service
                    .handleReadPackagesOAuthCallback('user-1', 'github', 'code-abc')
                    .catch((e: unknown) => e);

                expect(error).toBeInstanceOf(BadRequestException);
                expect((error as Error).message).toMatch(/granted more than read:packages/);
                expect((error as Error).message).not.toContain('broad-token');
                expect(oauthFacade.getAuthenticatedUser).not.toHaveBeenCalled();
                expect(pluginSettingsService.updateUserSettings).not.toHaveBeenCalled();
            },
        );

        it.each([undefined, '', 'read:packages', ' read:packages '])(
            'stores a token reported with read:packages only or no scopes (%p)',
            async (scope) => {
                oauthFacade.exchangeCodeForToken.mockResolvedValueOnce({
                    accessToken: 'packages-token',
                    tokenType: 'Bearer',
                    scope,
                });

                await service.handleReadPackagesOAuthCallback('user-1', 'github', 'code-abc');

                expect(pluginSettingsService.updateUserSettings).toHaveBeenCalledWith(
                    'github',
                    'user-1',
                    { readPackagesPat: 'packages-token', readPackagesPatOwner: 'octocat' },
                    { secretKeys: ['readPackagesPat'] },
                );
            },
        );

        describe('the token a Connect replaces', () => {
            const withRevocation = (revocation: {
                storedToken: jest.Mock;
                revokeReplaced: jest.Mock;
            }) =>
                new OAuthService(
                    oauthFacade as unknown as OAuthFacadeService,
                    authAccountRepository as unknown as AuthAccountRepository,
                    pluginSettingsService as unknown as PluginSettingsService,
                    undefined,
                    revocation as any,
                );

            it('reads the old token before storing the new one, then asks for it to be revoked', async () => {
                const order: string[] = [];
                const revocation = {
                    storedToken: jest.fn(async () => {
                        order.push('read-old');
                        return 'gho_fake_old_connect_token';
                    }),
                    revokeReplaced: jest.fn(async () => {
                        order.push('revoke');
                        return 'revoked';
                    }),
                };
                pluginSettingsService.updateUserSettings.mockImplementation(async () => {
                    order.push('store-new');
                });

                await withRevocation(revocation).handleReadPackagesOAuthCallback(
                    'user-1',
                    'github',
                    'code-abc',
                );

                expect(order).toEqual(['read-old', 'store-new', 'revoke']);
                expect(revocation.storedToken).toHaveBeenCalledWith('user-1', 'github');
                expect(revocation.revokeReplaced).toHaveBeenCalledWith({
                    userId: 'user-1',
                    providerId: 'github',
                    oldToken: 'gho_fake_old_connect_token',
                    newToken: 'packages-token',
                    clientId: 'cid',
                    clientSecret: 'csecret',
                });
            });

            it('asks for nothing when the member had no token stored', async () => {
                const revocation = {
                    storedToken: jest.fn().mockResolvedValue(''),
                    revokeReplaced: jest.fn(),
                };

                await withRevocation(revocation).handleReadPackagesOAuthCallback(
                    'user-1',
                    'github',
                    'code-abc',
                );

                expect(revocation.revokeReplaced).not.toHaveBeenCalled();
                expect(pluginSettingsService.updateUserSettings).toHaveBeenCalledTimes(1);
            });

            it('still connects when the revoke fails', async () => {
                const revocation = {
                    storedToken: jest.fn().mockResolvedValue('gho_fake_old_connect_token'),
                    revokeReplaced: jest.fn().mockResolvedValue('failed'),
                };

                await expect(
                    withRevocation(revocation).handleReadPackagesOAuthCallback(
                        'user-1',
                        'github',
                        'code-abc',
                    ),
                ).resolves.toEqual({ providerId: 'github', connected: true });
            });

            it('revokes nothing when the new token is refused (nothing replaced)', async () => {
                oauthFacade.exchangeCodeForToken.mockResolvedValueOnce({
                    accessToken: 'broad-token',
                    tokenType: 'Bearer',
                    scope: 'read:packages,write:packages',
                });
                const revocation = {
                    storedToken: jest.fn().mockResolvedValue('gho_fake_old_connect_token'),
                    revokeReplaced: jest.fn(),
                };

                await expect(
                    withRevocation(revocation).handleReadPackagesOAuthCallback(
                        'user-1',
                        'github',
                        'code-abc',
                    ),
                ).rejects.toBeInstanceOf(BadRequestException);
                expect(revocation.revokeReplaced).not.toHaveBeenCalled();
            });

            it('revokes nothing when storing the new token fails', async () => {
                pluginSettingsService.updateUserSettings.mockRejectedValueOnce(
                    new Error('db down'),
                );
                const revocation = {
                    storedToken: jest.fn().mockResolvedValue('gho_fake_old_connect_token'),
                    revokeReplaced: jest.fn(),
                };

                await expect(
                    withRevocation(revocation).handleReadPackagesOAuthCallback(
                        'user-1',
                        'github',
                        'code-abc',
                    ),
                ).rejects.toThrow('db down');
                expect(revocation.revokeReplaced).not.toHaveBeenCalled();
            });

            describe(`with the real revocation service (${REVOKE_REPLACED_READ_PACKAGES_TOKEN_ENV})`, () => {
                class FetchSeamRevocation extends ReadPackagesTokenRevocationService {
                    setFetch(fetchImpl: TokenRevokeFetch): void {
                        this.fetchImpl = fetchImpl;
                    }
                }
                let savedSwitch: string | undefined;
                let fetchImpl: jest.Mock;
                let connect: () => Promise<unknown>;

                beforeEach(() => {
                    savedSwitch = process.env[REVOKE_REPLACED_READ_PACKAGES_TOKEN_ENV];
                    fetchImpl = jest.fn().mockResolvedValue({ status: 204 });
                    const revocation = new FetchSeamRevocation(
                        { findProviderAccountsByUserId: jest.fn().mockResolvedValue([]) } as any,
                        { findByPluginId: jest.fn().mockResolvedValue(null) } as any,
                        {
                            findByUserAndPlugin: jest.fn().mockResolvedValue({
                                secretSettings: { readPackagesPat: 'gho_fake_old_connect_token' },
                            }),
                            findByPlugin: jest.fn().mockResolvedValue([]),
                        } as any,
                        { findByPlugin: jest.fn().mockResolvedValue([]) } as any,
                    );
                    revocation.setFetch(fetchImpl);
                    connect = () =>
                        new OAuthService(
                            oauthFacade as unknown as OAuthFacadeService,
                            authAccountRepository as unknown as AuthAccountRepository,
                            pluginSettingsService as unknown as PluginSettingsService,
                            undefined,
                            revocation,
                        ).handleReadPackagesOAuthCallback('user-1', 'github', 'code-abc');
                });

                afterEach(() => {
                    if (savedSwitch === undefined) {
                        delete process.env[REVOKE_REPLACED_READ_PACKAGES_TOKEN_ENV];
                    } else {
                        process.env[REVOKE_REPLACED_READ_PACKAGES_TOKEN_ENV] = savedSwitch;
                    }
                });

                it('off (the default): connects and leaves the replaced token valid on GitHub', async () => {
                    delete process.env[REVOKE_REPLACED_READ_PACKAGES_TOKEN_ENV];

                    await expect(connect()).resolves.toEqual({
                        providerId: 'github',
                        connected: true,
                    });

                    expect(pluginSettingsService.updateUserSettings).toHaveBeenCalledTimes(1);
                    expect(fetchImpl).not.toHaveBeenCalled();
                });

                it('on: connects, then revokes the replaced token on GitHub', async () => {
                    process.env[REVOKE_REPLACED_READ_PACKAGES_TOKEN_ENV] = 'true';

                    await expect(connect()).resolves.toEqual({
                        providerId: 'github',
                        connected: true,
                    });

                    expect(fetchImpl).toHaveBeenCalledTimes(1);
                    const [url, init] = fetchImpl.mock.calls[0];
                    expect(url).toBe('https://api.github.com/applications/cid/token');
                    expect(init.method).toBe('DELETE');
                    expect(JSON.parse(init.body)).toEqual({
                        access_token: 'gho_fake_old_connect_token',
                    });
                });
            });
        });
    });

    describe('getReadPackagesTokenScope', () => {
        const withScopeCheck = (check: jest.Mock) =>
            new OAuthService(
                oauthFacade as unknown as OAuthFacadeService,
                authAccountRepository as unknown as AuthAccountRepository,
                pluginSettingsService as unknown as PluginSettingsService,
                { check } as any,
            );

        it("checks the user's own stored token and never returns it", async () => {
            pluginSettingsService.getSettings.mockResolvedValue({ readPackagesPat: ' gho_old ' });
            const check = jest
                .fn()
                .mockResolvedValue({ status: 'broader', extraScopes: ['write:packages'] });

            const result = await withScopeCheck(check).getReadPackagesTokenScope(
                'user-1',
                'github',
            );

            expect(pluginSettingsService.getSettings).toHaveBeenCalledWith('github', {
                userId: 'user-1',
                includeSecrets: true,
            });
            expect(check).toHaveBeenCalledWith('gho_old');
            expect(result).toEqual({ status: 'broader', extraScopes: ['write:packages'] });
            expect(JSON.stringify(result)).not.toContain('gho_old');
        });

        it('answers none without asking GitHub when no token is stored', async () => {
            pluginSettingsService.getSettings.mockResolvedValue({ readPackagesPat: '   ' });
            const check = jest.fn();

            await expect(
                withScopeCheck(check).getReadPackagesTokenScope('user-1', 'github'),
            ).resolves.toEqual({ status: 'none', extraScopes: [] });
            expect(check).not.toHaveBeenCalled();
        });

        it('answers none for any plugin but GitHub, without reading its settings', async () => {
            const check = jest.fn();

            await expect(
                withScopeCheck(check).getReadPackagesTokenScope('user-1', 'gitlab'),
            ).resolves.toEqual({ status: 'none', extraScopes: [] });
            expect(pluginSettingsService.getSettings).not.toHaveBeenCalled();
            expect(check).not.toHaveBeenCalled();
        });

        it('answers unknown when the scope check is not wired', async () => {
            pluginSettingsService.getSettings.mockResolvedValue({ readPackagesPat: 'gho_x' });

            await expect(service.getReadPackagesTokenScope('user-1', 'github')).resolves.toEqual({
                status: 'unknown',
                extraScopes: [],
            });
        });
    });

    describe('scopesBeyondReadPackages', () => {
        it.each([
            [undefined, []],
            ['', []],
            ['read:packages', []],
            ['read:packages,write:packages', ['write:packages']],
            ['repo read:packages workflow', ['repo', 'workflow']],
            ['write:packages,write:packages', ['write:packages']],
            ['read:packages,bad\u0007name', ['unknown']],
        ])('%p -> %p', (granted, extra) => {
            expect(scopesBeyondReadPackages(granted)).toEqual(extra);
        });
    });
});
