jest.mock('@ever-works/agent/database', () => ({ AuthAccountRepository: class {} }));
jest.mock('@ever-works/agent/plugins', () => ({
    PluginRepository: class {},
    PluginSecretEncService: class {},
    UserPluginRepository: class {},
    WorkPluginRepository: class {},
}));

import { Logger } from '@nestjs/common';
import {
    REVOKE_REPLACED_READ_PACKAGES_TOKEN_ENV,
    ReadPackagesTokenRevocationService,
    revokeReplacedReadPackagesTokenEnabled,
    type TokenRevokeFetch,
} from './read-packages-token-revocation.service';

// Obvious fakes: no real token, client id or secret appears in this spec.
const OLD = 'gho_fake_replaced_connect_token';
const NEW = 'gho_fake_new_connect_token';
const CLIENT_ID = 'fake-client-id';
const CLIENT_SECRET = 'fake-client-secret';

class TestableRevocationService extends ReadPackagesTokenRevocationService {
    setFetch(fetchImpl: TokenRevokeFetch): void {
        this.fetchImpl = fetchImpl;
    }
}

/** A stand-in for the C-08 envelope: `enc:<value>` decrypts to `<value>`. */
const secretEnc = {
    decryptRecord: (record: Record<string, unknown>) =>
        Object.fromEntries(
            Object.entries(record).map(([key, value]) => [
                key,
                typeof value === 'string' && value.startsWith('enc:')
                    ? value.slice(4)
                    : String(value),
            ]),
        ),
};

describe('ReadPackagesTokenRevocationService', () => {
    let authAccounts: { findProviderAccountsByUserId: jest.Mock };
    let plugins: { findByPluginId: jest.Mock };
    let userPlugins: { findByUserAndPlugin: jest.Mock; findByPlugin: jest.Mock };
    let workPlugins: { findByPlugin: jest.Mock };
    let fetchImpl: jest.Mock;
    let service: TestableRevocationService;
    let savedSwitch: string | undefined;

    const revoke = (
        overrides: Partial<
            Parameters<ReadPackagesTokenRevocationService['revokeReplaced']>[0]
        > = {},
    ) =>
        service.revokeReplaced({
            userId: 'user-1',
            providerId: 'github',
            oldToken: OLD,
            newToken: NEW,
            clientId: CLIENT_ID,
            clientSecret: CLIENT_SECRET,
            ...overrides,
        });

    beforeEach(() => {
        // Every test below the switch's own block runs with revoking turned on.
        savedSwitch = process.env[REVOKE_REPLACED_READ_PACKAGES_TOKEN_ENV];
        process.env[REVOKE_REPLACED_READ_PACKAGES_TOKEN_ENV] = 'true';
        authAccounts = {
            findProviderAccountsByUserId: jest.fn().mockResolvedValue([
                {
                    providerId: 'plugin:github',
                    accessToken: 'gho_fake_main_connection',
                    refreshToken: null,
                },
            ]),
        };
        plugins = {
            findByPluginId: jest.fn().mockResolvedValue({ settings: {}, secretSettings: {} }),
        };
        userPlugins = {
            findByUserAndPlugin: jest.fn().mockResolvedValue({
                settings: { readPackagesPatOwner: 'octocat' },
                secretSettings: { readPackagesPat: `enc:${OLD}` },
            }),
            // After the Connect stored the new token, the member's record holds it.
            findByPlugin: jest.fn().mockResolvedValue([
                {
                    userId: 'user-1',
                    settings: { readPackagesPatOwner: 'octocat' },
                    secretSettings: { readPackagesPat: `enc:${NEW}` },
                },
                {
                    userId: 'user-2',
                    settings: {},
                    secretSettings: { readPackagesPat: 'enc:gho_fake_other' },
                },
            ]),
        };
        workPlugins = { findByPlugin: jest.fn().mockResolvedValue([]) };
        fetchImpl = jest.fn().mockResolvedValue({ status: 204 });
        service = new TestableRevocationService(
            authAccounts as any,
            plugins as any,
            userPlugins as any,
            workPlugins as any,
            secretEnc as any,
        );
        service.setFetch(fetchImpl);
        jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
        jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
        if (savedSwitch === undefined) delete process.env[REVOKE_REPLACED_READ_PACKAGES_TOKEN_ENV];
        else process.env[REVOKE_REPLACED_READ_PACKAGES_TOKEN_ENV] = savedSwitch;
        jest.restoreAllMocks();
    });

    describe('the operator switch (GITHUB_REVOKE_REPLACED_READ_PACKAGES_TOKEN)', () => {
        it.each([
            ['unset', undefined],
            ['empty', ''],
            ['false', 'false'],
            ['1', '1'],
            ['yes', 'yes'],
        ])('is off when %s (the default)', (_name, value) => {
            const env =
                value === undefined ? {} : { [REVOKE_REPLACED_READ_PACKAGES_TOKEN_ENV]: value };

            expect(revokeReplacedReadPackagesTokenEnabled(env)).toBe(false);
        });

        it.each(['true', 'TRUE', ' True '])('is on for %p', (value) => {
            expect(
                revokeReplacedReadPackagesTokenEnabled({
                    [REVOKE_REPLACED_READ_PACKAGES_TOKEN_ENV]: value,
                }),
            ).toBe(true);
        });

        it.each([
            ['unset', undefined],
            ['false', 'false'],
        ])(
            'off (%s): keeps the replaced token, asks GitHub and the records nothing, logs at debug without the token',
            async (_name, value) => {
                if (value === undefined)
                    delete process.env[REVOKE_REPLACED_READ_PACKAGES_TOKEN_ENV];
                else process.env[REVOKE_REPLACED_READ_PACKAGES_TOKEN_ENV] = value;
                const debug = jest
                    .spyOn(Logger.prototype, 'debug')
                    .mockImplementation(() => undefined);
                const warn = jest.spyOn(Logger.prototype, 'warn');

                await expect(revoke()).resolves.toBe('kept');

                expect(fetchImpl).not.toHaveBeenCalled();
                expect(authAccounts.findProviderAccountsByUserId).not.toHaveBeenCalled();
                expect(userPlugins.findByPlugin).not.toHaveBeenCalled();
                expect(workPlugins.findByPlugin).not.toHaveBeenCalled();
                expect(plugins.findByPluginId).not.toHaveBeenCalled();
                expect(debug).toHaveBeenCalledTimes(1);
                const logged = JSON.stringify(debug.mock.calls);
                expect(logged).toContain('user-1');
                expect(logged).toContain(REVOKE_REPLACED_READ_PACKAGES_TOKEN_ENV);
                expect(logged).not.toContain(OLD);
                expect(warn).not.toHaveBeenCalled();
            },
        );

        it('off: still answers skipped, without a log, when nothing was replaced', async () => {
            delete process.env[REVOKE_REPLACED_READ_PACKAGES_TOKEN_ENV];
            const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);

            await expect(revoke({ newToken: OLD })).resolves.toBe('skipped');
            expect(debug).not.toHaveBeenCalled();
        });

        it('on: revokes the replaced token (the behaviour below)', async () => {
            process.env[REVOKE_REPLACED_READ_PACKAGES_TOKEN_ENV] = 'true';

            await expect(revoke()).resolves.toBe('revoked');
            expect(fetchImpl).toHaveBeenCalledTimes(1);
        });
    });

    describe('storedToken', () => {
        it("reads the member's own GitHub plugin record, decrypted", async () => {
            await expect(service.storedToken('user-1', 'github')).resolves.toBe(OLD);
            expect(userPlugins.findByUserAndPlugin).toHaveBeenCalledWith('user-1', 'github');
        });

        it('answers empty for another plugin, without reading anything', async () => {
            await expect(service.storedToken('user-1', 'gitlab')).resolves.toBe('');
            expect(userPlugins.findByUserAndPlugin).not.toHaveBeenCalled();
        });

        it('answers empty with no record, no token, or a failed read', async () => {
            userPlugins.findByUserAndPlugin.mockResolvedValueOnce(null);
            await expect(service.storedToken('user-1', 'github')).resolves.toBe('');

            userPlugins.findByUserAndPlugin.mockResolvedValueOnce({ secretSettings: {} });
            await expect(service.storedToken('user-1', 'github')).resolves.toBe('');

            userPlugins.findByUserAndPlugin.mockRejectedValueOnce(new Error('db down'));
            await expect(service.storedToken('user-1', 'github')).resolves.toBe('');
        });
    });

    describe('revokeReplaced', () => {
        it('revokes only that token with the OAuth app credentials, and never logs it', async () => {
            const log = jest.spyOn(Logger.prototype, 'log');

            await expect(revoke()).resolves.toBe('revoked');

            expect(fetchImpl).toHaveBeenCalledTimes(1);
            const [url, init] = fetchImpl.mock.calls[0];
            expect(url).toBe(`https://api.github.com/applications/${CLIENT_ID}/token`);
            expect(init.method).toBe('DELETE');
            expect(init.headers.authorization).toBe(
                `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`,
            );
            expect(JSON.parse(init.body)).toEqual({ access_token: OLD });
            expect(init.redirect).toBe('manual');
            const logged = JSON.stringify(log.mock.calls);
            expect(logged).toContain('user-1');
            expect(logged).not.toContain(OLD);
            expect(logged).not.toContain(CLIENT_SECRET);
        });

        it('counts a token GitHub no longer knows (404) as revoked', async () => {
            fetchImpl.mockResolvedValueOnce({ status: 404 });

            await expect(revoke()).resolves.toBe('revoked');
        });

        it.each([
            ['the same token stored again', { newToken: ` ${OLD} ` }],
            ['no previous token', { oldToken: '  ' }],
            ['another plugin', { providerId: 'gitlab' }],
            ['no OAuth client id', { clientId: undefined }],
            ['no OAuth client secret', { clientSecret: '' }],
            ['a pasted classic PAT', { oldToken: 'ghp_fake_pasted_classic_pat' }],
            ['a pasted fine-grained PAT', { oldToken: 'github_pat_fake_pasted_fine_grained' }],
        ])('skips %s without calling GitHub', async (_name, overrides) => {
            await expect(revoke(overrides)).resolves.toBe('skipped');
            expect(fetchImpl).not.toHaveBeenCalled();
        });

        it('never throws on a missing token value', async () => {
            await expect(revoke({ oldToken: undefined as unknown as string })).resolves.toBe(
                'skipped',
            );
            await expect(revoke({ newToken: undefined as unknown as string })).resolves.toBe(
                'revoked',
            );
        });

        describe('never revokes a token another stored record still holds', () => {
            it.each([
                [
                    "one of the member's sign-in / connection accounts",
                    () =>
                        authAccounts.findProviderAccountsByUserId.mockResolvedValueOnce([
                            { providerId: 'github', accessToken: OLD },
                        ]),
                ],
                [
                    "the member's own record under another key (the classic PAT field)",
                    () =>
                        userPlugins.findByPlugin.mockResolvedValueOnce([
                            {
                                userId: 'user-1',
                                settings: {},
                                secretSettings: {
                                    readPackagesPat: `enc:${NEW}`,
                                    readPackagesPatClassic: `enc:${OLD}`,
                                },
                            },
                        ]),
                ],
                [
                    "another member's record",
                    () =>
                        userPlugins.findByPlugin.mockResolvedValueOnce([
                            {
                                userId: 'user-2',
                                settings: {},
                                secretSettings: { readPackagesPat: `enc:${OLD}` },
                            },
                        ]),
                ],
                [
                    "a Work's GitHub plugin record",
                    () =>
                        workPlugins.findByPlugin.mockResolvedValueOnce([
                            {
                                workId: 'work-1',
                                settings: {},
                                secretSettings: { readPackagesPat: `enc:${OLD}` },
                            },
                        ]),
                ],
                [
                    'the platform-level record',
                    () =>
                        plugins.findByPluginId.mockResolvedValueOnce({
                            settings: {},
                            secretSettings: { readPackagesPat: `enc:${OLD}` },
                        }),
                ],
                [
                    'a non-secret setting',
                    () =>
                        workPlugins.findByPlugin.mockResolvedValueOnce([
                            { workId: 'work-1', settings: { note: ` ${OLD}` }, secretSettings: {} },
                        ]),
                ],
            ])('%s', async (_name, arrange) => {
                arrange();

                await expect(revoke()).resolves.toBe('in-use');
                expect(fetchImpl).not.toHaveBeenCalled();
            });

            it('keeps the token when that check fails', async () => {
                workPlugins.findByPlugin.mockRejectedValueOnce(new Error('db down'));

                await expect(revoke()).resolves.toBe('failed');
                expect(fetchImpl).not.toHaveBeenCalled();
            });
        });

        it.each([
            ['GitHub refuses (422)', () => fetchImpl.mockResolvedValueOnce({ status: 422 })],
            ['GitHub fails (500)', () => fetchImpl.mockResolvedValueOnce({ status: 500 })],
            [
                'the request throws',
                () => fetchImpl.mockRejectedValueOnce(new Error(`network down near ${OLD}`)),
            ],
        ])('never throws when %s, and logs no token', async (_name, arrange) => {
            arrange();
            const warn = jest.spyOn(Logger.prototype, 'warn');

            await expect(revoke()).resolves.toBe('failed');
            expect(warn).toHaveBeenCalled();
            expect(JSON.stringify(warn.mock.calls)).not.toContain(OLD);
        });
    });
});
