import { BadRequestException, Logger } from '@nestjs/common';
import { assertClassicReadPackagesPatScope } from './classic-read-packages-pat.rule';

// Obvious fakes; no real token appears in this spec.
const BROAD_PAT = 'ghp_fake_classic_with_repo_scope';
const READ_ONLY_PAT = 'ghp_fake_classic_read_packages_only';

const scopeService = (
    status: 'within' | 'broader' | 'not-reported' | 'unknown',
    extraScopes: string[] = [],
) => ({ check: jest.fn().mockResolvedValue({ status, extraScopes }) });

describe('assertClassicReadPackagesPatScope', () => {
    afterEach(() => jest.restoreAllMocks());

    it('refuses a classic PAT GitHub reports with more than read:packages, naming the scopes', async () => {
        const scope = scopeService('broader', ['repo', 'write:packages', 'delete:packages']);

        const error = await assertClassicReadPackagesPatScope(scope as any, 'github', undefined, {
            readPackagesPatClassic: ` ${BROAD_PAT} `,
        }).catch((e: unknown) => e);

        expect(scope.check).toHaveBeenCalledWith(BROAD_PAT);
        expect(error).toBeInstanceOf(BadRequestException);
        const body = (error as BadRequestException).getResponse() as {
            message: string;
            errors: string[];
        };
        expect(body.message).toBe('Invalid plugin settings');
        expect(body.errors[0]).toContain('repo, write:packages, delete:packages');
        expect(body.errors[0]).toContain('only the read:packages scope');
        expect(JSON.stringify(body)).not.toContain(BROAD_PAT);
    });

    it('judges the non-secret bag too', async () => {
        const scope = scopeService('broader', ['repo']);

        await expect(
            assertClassicReadPackagesPatScope(scope as any, 'github', {
                readPackagesPatClassic: BROAD_PAT,
            }),
        ).rejects.toBeInstanceOf(BadRequestException);
    });

    it.each(['within', 'not-reported'] as const)(
        'accepts a PAT GitHub reports as %s',
        async (status) => {
            const scope = scopeService(status);

            await expect(
                assertClassicReadPackagesPatScope(scope as any, 'github', {
                    readPackagesPatClassic: READ_ONLY_PAT,
                }),
            ).resolves.toBeUndefined();
        },
    );

    it('accepts (and logs) a PAT the check could not answer for: each deploy checks it again', async () => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const scope = scopeService('unknown');

        await expect(
            assertClassicReadPackagesPatScope(scope as any, 'github', {
                readPackagesPatClassic: READ_ONLY_PAT,
            }),
        ).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalled();
        expect(JSON.stringify(warn.mock.calls)).not.toContain(READ_ONLY_PAT);
    });

    it.each([
        ['a masked placeholder (an unchanged secret)', { readPackagesPatClassic: 'ghp_••••_pat' }],
        ['the asterisk placeholder', { readPackagesPatClassic: '********' }],
        ['a cleared value', { readPackagesPatClassic: null }],
        ['an empty value', { readPackagesPatClassic: '   ' }],
        ['other settings only', { readPackagesPatOwner: 'octocat', webhookSecret: 'x' }],
        ['no settings', undefined],
    ])('asks GitHub nothing for %s', async (_name, bag) => {
        const scope = scopeService('broader', ['repo']);

        await expect(
            assertClassicReadPackagesPatScope(scope as any, 'github', bag as any),
        ).resolves.toBeUndefined();
        expect(scope.check).not.toHaveBeenCalled();
    });

    it('asks GitHub nothing for another plugin', async () => {
        const scope = scopeService('broader', ['repo']);

        await expect(
            assertClassicReadPackagesPatScope(scope as any, 'gitlab', {
                readPackagesPatClassic: BROAD_PAT,
            }),
        ).resolves.toBeUndefined();
        expect(scope.check).not.toHaveBeenCalled();
    });

    it('does nothing when the scope check is not wired', async () => {
        await expect(
            assertClassicReadPackagesPatScope(undefined, 'github', {
                readPackagesPatClassic: BROAD_PAT,
            }),
        ).resolves.toBeUndefined();
    });

    it('checks one value once when both bags carry it', async () => {
        const scope = scopeService('within');

        await assertClassicReadPackagesPatScope(
            scope as any,
            'github',
            { readPackagesPatClassic: READ_ONLY_PAT },
            { readPackagesPatClassic: READ_ONLY_PAT },
        );

        expect(scope.check).toHaveBeenCalledTimes(1);
    });
});
