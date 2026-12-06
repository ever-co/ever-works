// The service's own rules are under test: the connection, the key and the
// plugin runtime are doubles, and so is the SDK's assertion signer.
jest.mock('@ever-works/agent/plugins', () => ({
    PluginContextFactoryService: class PluginContextFactoryService {},
    setPluginListingGate: jest.fn(),
}));
jest.mock('../../ever-connect.service', () => ({
    EverConnectService: class EverConnectService {},
}));
jest.mock('../../ever-connect-key.service', () => ({
    EverConnectKeyService: class EverConnectKeyService {},
}));
jest.mock('@ever-co/connect-sdk', () => ({
    CONSTANTS: {
        assertion_audience_path: '/v1/instances/token',
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        instance_token_prefix: 'evit_',
        token_ttl_s: 3600,
        token_refresh_after_s: 3000,
    },
    SDK_VERSION: '1.0.0-rc.8',
    isLocalHost: (host: string) => ['localhost', '127.0.0.1'].includes(host),
    signClientAssertion: jest.fn(async () => 'signed-assertion'),
}));

import { signClientAssertion } from '@ever-co/connect-sdk';
import { setPluginListingGate } from '@ever-works/agent/plugins';
import type { EverConnectConfig } from '../../ever-connect.config';
import { EVER_AI_REMEMBER_MS, EverAiService, rememberedUntil } from '../ever-ai.service';

const ON = { EVER_CONNECT_ENABLED: 'true', EVER_CONNECT_EVER_AI_ENABLED: 'true' };
const TOKEN = 'evit_token-1';
const BODY = JSON.stringify({ model: 'openai/gpt-6-luna', messages: [] });

function config(overrides: Partial<EverConnectConfig> = {}): EverConnectConfig {
    return {
        platformApiUrl: 'https://api.ever.co',
        issuer: null,
        connectCode: null,
        feedMode: 'longpoll',
        installSource: 'self-hosted',
        ...overrides,
    };
}

function build(
    options: {
        env?: Record<string, string>;
        status?: 'active' | 'pending_approval' | 'disconnected' | 'revoked';
        config?: Partial<EverConnectConfig>;
        tokenFails?: Error;
    } = {},
) {
    const row = {
        status: options.status ?? 'active',
        platformInstanceId: (options.status ?? 'active') === 'disconnected' ? null : 'ins-1',
    };
    const client = {
        call: jest.fn(async () => {
            if (options.tokenFails) throw options.tokenFails;
            return { access_token: TOKEN, expires_in: 3600 };
        }),
    };
    const connection = {
        connection: jest.fn(async () => row),
        client: jest.fn(async () => client),
    };
    const keys = { signer: jest.fn(async () => ({ kid: 'kid-1' })) };
    const contexts = { injectServices: jest.fn() };
    const service = new EverAiService(
        connection as never,
        keys as never,
        config(options.config),
        contexts as never,
    );
    setEnv(options.env ?? ON);
    return { service, row, client, connection, keys, contexts };
}

const SWITCHES = ['EVER_CONNECT_ENABLED', 'EVER_CONNECT_EVER_AI_ENABLED'] as const;
const saved = Object.fromEntries(SWITCHES.map((name) => [name, process.env[name]]));

/** The switches read from `process.env`, like every Ever Connect switch. */
function setEnv(env: Record<string, string>): void {
    for (const name of SWITCHES) {
        if (env[name] === undefined) delete process.env[name];
        else process.env[name] = env[name];
    }
}

function answer(status: number, body: unknown = {}): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
    });
}

describe('EverAiService — Ever AI on the installation', () => {
    let fetchSpy: jest.SpyInstance;
    let clock: jest.SpyInstance;
    let now: number;

    beforeEach(() => {
        now = Date.UTC(2026, 11, 6, 10, 0, 0);
        clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
        fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => answer(200));
        jest.mocked(signClientAssertion).mockClear();
        jest.mocked(setPluginListingGate).mockClear();
    });

    afterEach(() => {
        fetchSpy.mockRestore();
        clock.mockRestore();
        for (const name of SWITCHES) {
            if (saved[name] === undefined) delete process.env[name];
            else process.env[name] = saved[name];
        }
    });

    describe('switched off (the default)', () => {
        it.each([
            ['nothing set', {}],
            ['Ever Connect alone', { EVER_CONNECT_ENABLED: 'true' }],
            ['the switch without Ever Connect', { EVER_CONNECT_EVER_AI_ENABLED: 'true' }],
        ])('%s: not offered, not used, and nothing is sent', async (_name, env) => {
            const { service, client } = build({ env });
            expect(await service.offered()).toBe(false);
            expect(await service.status()).toEqual({ available: false, reason: 'switched_off' });
            expect(await service.view('selfhosted:works:small_business')).toBeNull();

            const response = await service.send({ body: BODY, stream: false });
            expect(response.status).toBe(403);
            expect(await response.json()).toMatchObject({
                error: { code: 'ever_ai_switched_off' },
            });
            expect(client.call).not.toHaveBeenCalled();
            expect(fetchSpy).not.toHaveBeenCalled();
        });
    });

    describe('not connected', () => {
        it.each(['disconnected', 'revoked', 'pending_approval'] as const)(
            '%s: not offered, and the answer reads as not connected',
            async (status) => {
                const { service, client } = build({ status });
                expect(await service.offered()).toBe(false);
                expect(await service.status()).toEqual({
                    available: false,
                    reason: 'not_connected',
                });
                const response = await service.send({ body: BODY, stream: false });
                expect(response.status).toBe(403);
                expect(await response.json()).toMatchObject({
                    error: { code: 'installation_not_connected' },
                });
                expect(client.call).not.toHaveBeenCalled();
                expect(fetchSpy).not.toHaveBeenCalled();
            },
        );

        it('a connection row that cannot be read is not connected, never an error', async () => {
            const { service, connection } = build();
            connection.connection.mockRejectedValue(new Error('database is down'));
            expect(await service.status()).toEqual({ available: false, reason: 'not_connected' });
        });
    });

    describe('connected and switched on', () => {
        it('is offered, and sends the body to Ever Platform with the instance token', async () => {
            const { service, client } = build();
            expect(await service.offered()).toBe(true);
            expect(await service.status()).toEqual({ available: true });

            const response = await service.send({ body: BODY, stream: false });
            expect(response.status).toBe(200);
            expect(fetchSpy).toHaveBeenCalledTimes(1);
            const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
            expect(url).toBe('https://api.ever.co/v1/ai/chat/completions');
            expect(init.method).toBe('POST');
            expect(init.body).toBe(BODY);
            expect(init.redirect).toBe('error');
            const headers = init.headers as Record<string, string>;
            expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
            expect(headers['content-type']).toBe('application/json');
            expect(headers['user-agent']).toMatch(/^ever-connect-sdk\/1\.0\.0-rc\.8 \(works\//);

            // The token came from the token endpoint, with an assertion for its audience.
            expect(signClientAssertion).toHaveBeenCalledWith(
                expect.objectContaining({
                    registryInstanceId: 'ins-1',
                    audience: 'https://api.ever.co/v1/instances/token',
                }),
            );
            expect(client.call).toHaveBeenCalledWith('instanceToken', {
                body: {
                    grant_type: 'client_credentials',
                    client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
                    client_assertion: 'signed-assertion',
                },
            });
        });

        it('a stream asks for one', async () => {
            const { service } = build();
            await service.send({ body: BODY, stream: true });
            const init = fetchSpy.mock.calls[0]?.[1] as RequestInit;
            expect((init.headers as Record<string, string>).accept).toContain('text/event-stream');
        });

        it('keeps the token in memory until it is due for refresh', async () => {
            const { service, client } = build();
            await service.send({ body: BODY, stream: false });
            await service.send({ body: BODY, stream: false });
            expect(client.call).toHaveBeenCalledTimes(1);

            now += 3000 * 1000;
            await service.send({ body: BODY, stream: false });
            expect(client.call).toHaveBeenCalledTimes(2);
        });

        it('a 401 gets one new token and one retry, never more', async () => {
            const { service, client } = build();
            fetchSpy.mockImplementation(async () => answer(401, { code: 'token_invalid' }));
            const response = await service.send({ body: BODY, stream: false });
            expect(response.status).toBe(401);
            expect(fetchSpy).toHaveBeenCalledTimes(2);
            expect(client.call).toHaveBeenCalledTimes(2);
        });

        it('every other answer is handed back as it came (the plugin reads it)', async () => {
            const { service } = build();
            for (const status of [400, 402, 403, 404, 429, 500, 503]) {
                fetchSpy.mockImplementationOnce(async () => answer(status, { code: 'x' }));
                expect((await service.send({ body: BODY, stream: false })).status).toBe(status);
            }
        });

        it('a token Ever Platform refuses reads as not connected; nothing else is sent', async () => {
            const refused = Object.assign(new Error('refused'), {
                name: 'ProblemError',
                status: 401,
                code: 'credential_revoked',
            });
            const { service } = build({ tokenFails: refused });
            const response = await service.send({ body: BODY, stream: false });
            expect(response.status).toBe(403);
            expect(await response.json()).toMatchObject({
                error: { code: 'installation_not_connected' },
            });
            expect(fetchSpy).not.toHaveBeenCalled();
        });

        it('Ever Platform not answering rejects (the plugin reads it as unreachable)', async () => {
            const { service } = build();
            fetchSpy.mockRejectedValue(new TypeError('fetch failed'));
            await expect(service.send({ body: BODY, stream: false })).rejects.toThrow(
                'Ever Platform could not be reached',
            );
        });

        it("the caller's abort stays an abort", async () => {
            const { service } = build();
            const abort = new AbortController();
            abort.abort();
            const aborted = Object.assign(new Error('aborted'), { name: 'AbortError' });
            fetchSpy.mockRejectedValue(aborted);
            await expect(
                service.send({ body: BODY, stream: false, signal: abort.signal }),
            ).rejects.toBe(aborted);
        });
    });

    describe('the address', () => {
        it('plain http only to a local address; the issuer only for a local address', async () => {
            const remote = build({ config: { platformApiUrl: 'http://api.example.com' } });
            const response = await remote.service.send({ body: BODY, stream: false });
            expect(response.status).toBe(403);
            expect(fetchSpy).not.toHaveBeenCalled();

            const local = build({
                config: {
                    platformApiUrl: 'http://localhost:8080',
                    issuer: 'http://localhost:9090/issuer',
                },
            });
            await local.service.send({ body: BODY, stream: false });
            expect(fetchSpy.mock.calls[0]?.[0]).toBe(
                'http://localhost:8080/v1/ai/chat/completions',
            );
            expect(signClientAssertion).toHaveBeenLastCalledWith(
                expect.objectContaining({ audience: 'http://localhost:9090/v1/instances/token' }),
            );

            const ignored = build({ config: { issuer: 'https://issuer.example.com' } });
            await ignored.service.send({ body: BODY, stream: false });
            expect(signClientAssertion).toHaveBeenLastCalledWith(
                expect.objectContaining({ audience: 'https://api.ever.co/v1/instances/token' }),
            );
        });
    });

    describe('a refusal is remembered for a while', () => {
        it.each([
            'credits_exhausted',
            'not_consented',
            'not_offered',
            'refused',
            'unreachable',
        ] as const)('%s: not used until it ends, then tried again', async (reason) => {
            const { service } = build();
            service.refused(reason);
            expect(await service.status()).toEqual({ available: false, reason });
            const response = await service.send({ body: BODY, stream: false });
            expect(response.ok).toBe(false);
            expect(fetchSpy).not.toHaveBeenCalled();
            // Still offered: the listing does not flicker with a refusal.
            expect(await service.offered()).toBe(true);

            now += EVER_AI_REMEMBER_MS[reason];
            expect(await service.status()).toEqual({ available: true });
        });

        it('Ever Platform not answering is tried again soonest', () => {
            expect(EVER_AI_REMEMBER_MS.unreachable).toBeLessThan(EVER_AI_REMEMBER_MS.refused);
            expect(EVER_AI_REMEMBER_MS.unreachable).toBeLessThan(
                EVER_AI_REMEMBER_MS.credits_exhausted,
            );
        });

        it('a daily allowance of free credits used up: held until the reset Ever Platform named, which Settings shows with whose allowance', async () => {
            const { service } = build();
            const reset = now + 2 * 60 * 60_000;
            service.refused('free_daily_limit', reset, { freeLimitScope: 'person' });
            expect(await service.status()).toEqual({
                available: false,
                reason: 'free_daily_limit',
            });
            expect(await service.view(null)).toMatchObject({
                unavailableReason: 'free_daily_limit',
                freeLimit: { scope: 'person', resetsAt: new Date(reset).toISOString() },
            });
            const response = await service.send({ body: BODY, stream: false });
            expect(response.status).toBe(402);
            expect(fetchSpy).not.toHaveBeenCalled();

            now = reset - 1;
            expect(await service.status()).toEqual({
                available: false,
                reason: 'free_daily_limit',
            });
            now = reset;
            expect(await service.status()).toEqual({ available: true });
            expect(await service.view(null)).toMatchObject({
                unavailableReason: null,
                freeLimit: null,
            });
        });

        it('free credits that do not pay at all (no reset named): held like credits spent, and Settings says so', async () => {
            const { service } = build();
            service.refused('free_daily_limit', undefined, {
                freeLimitScope: 'platform',
                noReset: true,
            });
            expect(await service.view(null)).toMatchObject({
                unavailableReason: 'free_daily_limit',
                freeLimit: { scope: 'platform', resetsAt: null },
            });
            now += EVER_AI_REMEMBER_MS.credits_exhausted - 1;
            expect((await service.status()).available).toBe(false);
            now += 1;
            expect(await service.status()).toEqual({ available: true });
        });

        it('until when a refusal holds: the named time within its bound, else the next midnight UTC for the daily limit', () => {
            const at = Date.UTC(2026, 11, 6, 13, 30);
            const midnight = Date.UTC(2026, 11, 7);
            expect(rememberedUntil('free_daily_limit', undefined, at)).toBe(midnight);
            expect(rememberedUntil('free_daily_limit', at + 30 * 60 * 60_000, at)).toBe(midnight);
            expect(rememberedUntil('free_daily_limit', at - 1, at)).toBe(midnight);
            expect(rememberedUntil('free_daily_limit', at + 60_000, at)).toBe(at + 60_000);
            expect(rememberedUntil('credits_exhausted', undefined, at)).toBe(
                at + EVER_AI_REMEMBER_MS.credits_exhausted,
            );
            expect(rememberedUntil('switched_off', at + 60_000, at)).toBe(at);
            expect(rememberedUntil('free_daily_limit', undefined, at, { noReset: true })).toBe(
                at + EVER_AI_REMEMBER_MS.credits_exhausted,
            );
        });

        it('a connection change forgets the refusal and the token', async () => {
            const { service, client } = build();
            await service.send({ body: BODY, stream: false });
            service.refused('credits_exhausted');
            service.onConnectionChanged();
            expect(await service.status()).toEqual({ available: true });
            await service.send({ body: BODY, stream: false });
            expect(client.call).toHaveBeenCalledTimes(2);
        });
    });

    describe('Settings → Ever Platform', () => {
        it("the plan's monthly credits, no balance, and why Ever AI is not used", async () => {
            const { service } = build();
            expect(await service.view('selfhosted:works:small_business')).toEqual({
                offered: true,
                monthlyCredits: 3000,
                balance: null,
                unavailableReason: null,
                freeLimit: null,
            });
            expect(await service.view('selfhosted:works:enterprise')).toMatchObject({
                monthlyCredits: 25000,
            });
            expect(await service.view(null)).toMatchObject({ monthlyCredits: null });

            service.refused('credits_exhausted');
            expect(await service.view('selfhosted:works:small_business')).toMatchObject({
                offered: true,
                unavailableReason: 'credits_exhausted',
            });
        });

        it('not connected: not offered, and says so', async () => {
            const { service } = build({ status: 'disconnected' });
            expect(await service.view(null)).toEqual({
                offered: false,
                monthlyCredits: null,
                balance: null,
                unavailableReason: 'not_connected',
                freeLimit: null,
            });
        });
    });

    describe('the plugin runtime', () => {
        it('hands itself to the plugins and lists Ever AI only while offered', async () => {
            const { service, contexts, row } = build();
            service.onModuleInit();
            expect(contexts.injectServices).toHaveBeenCalledWith({ everAi: service });
            const gate = jest.mocked(setPluginListingGate).mock.calls[0];
            expect(gate?.[0]).toBe('ever-ai');
            const listed = gate?.[1] as () => Promise<boolean>;
            expect(await listed()).toBe(true);

            row.status = 'disconnected';
            service.onConnectionChanged();
            expect(await listed()).toBe(false);

            service.onModuleDestroy();
            expect(setPluginListingGate).toHaveBeenLastCalledWith('ever-ai', null);
        });
    });
});
