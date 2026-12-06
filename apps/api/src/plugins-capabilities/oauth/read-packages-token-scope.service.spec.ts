import {
    ReadPackagesTokenScopeService,
    type ScopeCheckFetch,
} from './read-packages-token-scope.service';

/** The service with its HTTP call and clock replaced. */
class TestableScopeService extends ReadPackagesTokenScopeService {
    constructor(
        fetchImpl: ScopeCheckFetch,
        private readonly clock: { now: number },
    ) {
        super();
        this.fetchImpl = fetchImpl;
        this.now = () => this.clock.now;
    }
}

const answer = (status: number, scopes: string | null) =>
    jest.fn().mockResolvedValue({
        status,
        headers: {
            get: (name: string) => (name.toLowerCase() === 'x-oauth-scopes' ? scopes : null),
        },
    });

describe('ReadPackagesTokenScopeService', () => {
    const build = (fetchImpl: jest.Mock) => {
        const clock = { now: 1_000_000 };
        return { service: new TestableScopeService(fetchImpl, clock), clock };
    };

    it('asks GitHub /user with the token as a bearer and never follows a redirect', async () => {
        const fetchImpl = answer(200, 'read:packages');
        const { service } = build(fetchImpl);

        await service.check('gho_token');

        expect(fetchImpl).toHaveBeenCalledTimes(1);
        const [url, init] = fetchImpl.mock.calls[0];
        expect(url).toBe('https://api.github.com/user');
        expect(init.method).toBe('GET');
        expect(init.redirect).toBe('manual');
        expect(init.headers.authorization).toBe('Bearer gho_token');
    });

    it('answers within for a token carrying read:packages only', async () => {
        const { service } = build(answer(200, 'read:packages'));

        await expect(service.check('t')).resolves.toEqual({ status: 'within', extraScopes: [] });
    });

    it('answers broader, with the extra scopes, for an older Connect token', async () => {
        const { service } = build(answer(200, 'read:packages, write:packages'));

        await expect(service.check('t')).resolves.toEqual({
            status: 'broader',
            extraScopes: ['write:packages'],
        });
    });

    it('answers not-reported when GitHub sends no scope header (a fine-grained PAT)', async () => {
        const { service } = build(answer(200, null));

        await expect(service.check('t')).resolves.toEqual({
            status: 'not-reported',
            extraScopes: [],
        });
    });

    it('answers within for an empty scope list (nothing beyond read:packages)', async () => {
        const { service } = build(answer(200, ''));

        await expect(service.check('t')).resolves.toEqual({ status: 'within', extraScopes: [] });
    });

    it.each([401, 403, 500, 302])('answers unknown when GitHub answers %s', async (status) => {
        const { service } = build(answer(status, 'read:packages, write:packages'));

        await expect(service.check('t')).resolves.toEqual({ status: 'unknown', extraScopes: [] });
    });

    it('answers unknown when the request fails, and never throws', async () => {
        const { service } = build(jest.fn().mockRejectedValue(new Error('ECONNRESET')));

        await expect(service.check('t')).resolves.toEqual({ status: 'unknown', extraScopes: [] });
    });

    it('caches a definite answer per token for an hour', async () => {
        const fetchImpl = answer(200, 'read:packages, write:packages');
        const { service, clock } = build(fetchImpl);

        await service.check('token-a');
        clock.now += 59 * 60 * 1000;
        await service.check('token-a');
        expect(fetchImpl).toHaveBeenCalledTimes(1);

        await service.check('token-b');
        expect(fetchImpl).toHaveBeenCalledTimes(2);

        clock.now += 2 * 60 * 1000;
        await service.check('token-a');
        expect(fetchImpl).toHaveBeenCalledTimes(3);
    });

    it('remembers a failed check for a minute only, then asks again', async () => {
        const fetchImpl = jest
            .fn()
            .mockRejectedValueOnce(new Error('timeout'))
            .mockResolvedValue({ status: 200, headers: { get: () => 'read:packages' } });
        const { service, clock } = build(fetchImpl);

        await expect(service.check('t')).resolves.toMatchObject({ status: 'unknown' });
        clock.now += 59 * 1000;
        await expect(service.check('t')).resolves.toMatchObject({ status: 'unknown' });
        expect(fetchImpl).toHaveBeenCalledTimes(1);

        clock.now += 2 * 1000;
        await expect(service.check('t')).resolves.toMatchObject({ status: 'within' });
        expect(fetchImpl).toHaveBeenCalledTimes(2);
    });

    it('shares one request between checks of the same token at the same time', async () => {
        let answer: (value: unknown) => void = () => undefined;
        const fetchImpl = jest.fn().mockReturnValue(
            new Promise((resolve) => {
                answer = resolve;
            }),
        );
        const { service } = build(fetchImpl);

        const checks = [service.check('t'), service.check('t'), service.check('t')];
        answer({ status: 200, headers: { get: () => 'read:packages,write:packages' } });

        const results = await Promise.all(checks);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        expect(results.map((r) => r.status)).toEqual(['broader', 'broader', 'broader']);
    });

    it('drops the oldest entry once the cache is full', async () => {
        const fetchImpl = answer(200, 'read:packages');
        const { service } = build(fetchImpl);

        for (let i = 0; i < 500; i++) await service.check(`token-${i}`);
        await service.check('token-500');
        expect(fetchImpl).toHaveBeenCalledTimes(501);

        await service.check('token-1');
        expect(fetchImpl).toHaveBeenCalledTimes(501);
        await service.check('token-0');
        expect(fetchImpl).toHaveBeenCalledTimes(502);
    });
});
