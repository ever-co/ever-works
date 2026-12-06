// The service's own rules are under test: the connection, the key and the
// plugin runtime are doubles, and so is the SDK's assertion signer.
jest.mock('@ever-works/agent/plugins', () => ({
    PluginContextFactoryService: class PluginContextFactoryService {},
    setPluginListingGate: jest.fn(),
    setPluginEnableGate: jest.fn(),
}));
jest.mock('@ever-works/agent/database', () => ({
    UserRepository: class UserRepository {},
}));
jest.mock('../../ever-connect.service', () => ({
    EverConnectService: class EverConnectService {},
}));
jest.mock('../../ever-connect-key.service', () => ({
    EverConnectKeyService: class EverConnectKeyService {},
}));
jest.mock('../../ever-connect-integration.service', () => ({
    EverConnectIntegrationService: class EverConnectIntegrationService {},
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
import { setPluginEnableGate, setPluginListingGate } from '@ever-works/agent/plugins';
import type { EverConnectConfig } from '../../ever-connect.config';
import { EverConnectIntegrationChangedEvent } from '../../ever-connect.events';
import { EVER_AI_REMEMBER_MS, EverAiService, rememberedUntil } from '../ever-ai.service';

const ON = { EVER_CONNECT_ENABLED: 'true', EVER_CONNECT_EVER_AI_ENABLED: 'true' };
const TOKEN = 'evit_token-1';
/** The paying organization (it connected the installation) and its tenant link; another organization's link. */
const PAYER = 'org-payer';
const PAYER_LINK = '01JPAYERLINK00000000000000';
const OTHER_LINK = '01JOTHERLINK00000000000000';

interface LinkState {
    linkId: string;
    state: string;
    enabled: boolean;
}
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
        /** The `hosted_models` states Ever Platform reported per tenant link (default: the payer's link enabled). */
        states?: LinkState[];
        /** Ever Platform's view of the installation fails. */
        selfFails?: boolean;
        /** The tenant links Ever Platform names (default: the paying organization's and another one's). */
        tenantLinks?: Array<{ id: string; org_id: string }>;
    } = {},
) {
    const row = {
        status: options.status ?? 'active',
        platformInstanceId: (options.status ?? 'active') === 'disconnected' ? null : 'ins-1',
    };
    const instance = {
        tenantLinks: options.tenantLinks ?? [
            { id: PAYER_LINK, org_id: PAYER },
            { id: OTHER_LINK, org_id: 'org-other' },
        ],
    };
    const client = {
        call: jest.fn(async () => {
            if (options.tokenFails) throw options.tokenFails;
            return { access_token: TOKEN, expires_in: 3600 };
        }),
        instances: {
            self: jest.fn(async () => {
                if (options.selfFails) throw new TypeError('fetch failed');
                return {
                    instance: { id: 'ins-1', owner_org_id: PAYER },
                    tenant_links: instance.tenantLinks,
                };
            }),
        },
    };
    const consent = {
        states: options.states ?? [{ linkId: PAYER_LINK, state: 'enabled', enabled: true }],
    };
    const integrations = { linkStates: jest.fn(async () => consent.states) };
    const handlers = { register: jest.fn() };
    const connection = {
        connection: jest.fn(async () => row),
        client: jest.fn(async () => client),
    };
    const keys = { signer: jest.fn(async () => ({ kid: 'kid-1' })) };
    const contexts = { injectServices: jest.fn() };
    const users = {
        findById: jest.fn(async (id: string) =>
            id === 'admin-1'
                ? { id, isPlatformAdmin: true }
                : id === 'member-1'
                  ? { id, isPlatformAdmin: false }
                  : null,
        ),
    };
    const service = new EverAiService(
        connection as never,
        keys as never,
        config(options.config),
        contexts as never,
        integrations as never,
        handlers as never,
        users as never,
    );
    setEnv(options.env ?? ON);
    return {
        service,
        row,
        client,
        connection,
        keys,
        contexts,
        consent,
        integrations,
        handlers,
        users,
        instance,
    };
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
        jest.mocked(setPluginEnableGate).mockClear();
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

        it('a 401 gets one new token and one retry, never more; refused again, it is held for a while', async () => {
            const { service, client } = build();
            fetchSpy.mockImplementation(async () => answer(401, { code: 'token_invalid' }));
            const response = await service.send({ body: BODY, stream: false });
            expect(response.status).toBe(401);
            expect(await response.json()).toMatchObject({
                error: { code: 'ever_ai_credential_refused' },
            });
            expect(fetchSpy).toHaveBeenCalledTimes(2);
            expect(client.call).toHaveBeenCalledTimes(2);

            // Held: the next requests send nothing (no prompt, no token request), and Settings says why.
            expect(await service.status()).toEqual({
                available: false,
                reason: 'credential_refused',
            });
            expect(await service.view(null)).toMatchObject({
                unavailableReason: 'credential_refused',
            });
            await service.send({ body: BODY, stream: false });
            expect(fetchSpy).toHaveBeenCalledTimes(2);
            expect(client.call).toHaveBeenCalledTimes(2);

            now += EVER_AI_REMEMBER_MS.credential_refused;
            expect(await service.status()).toEqual({ available: true });
        });

        it('a 401 the new token clears is not held', async () => {
            const { service } = build();
            fetchSpy
                .mockImplementationOnce(async () => answer(401, { code: 'token_invalid' }))
                .mockImplementationOnce(async () => answer(200));
            expect((await service.send({ body: BODY, stream: false })).status).toBe(200);
            expect(await service.status()).toEqual({ available: true });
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

    describe('the consent (hosted_models), read from the states Ever Platform reports', () => {
        it.each([
            ['no link has it', [] as LinkState[], 'not_consented', true],
            [
                'the paying organization has not enabled it',
                [{ linkId: PAYER_LINK, state: 'available', enabled: false }],
                'not_consented',
                true,
            ],
            [
                'revoked',
                [{ linkId: PAYER_LINK, state: 'revoked', enabled: false }],
                'not_consented',
                true,
            ],
            [
                'not offered on Ever Platform yet',
                [{ linkId: PAYER_LINK, state: 'coming_soon', enabled: false }],
                'not_offered',
                false,
            ],
        ] as const)(
            '%s: not offered, and no prompt or token request leaves',
            async (_name, states, reason, linksRead) => {
                const { service, client } = build({ states: [...states] });
                expect(await service.offered()).toBe(false);
                expect(await service.status()).toEqual({ available: false, reason });
                expect(await service.view(null)).toMatchObject({
                    offered: false,
                    unavailableReason: reason,
                });
                const response = await service.send({ body: BODY, stream: false });
                expect(response.ok).toBe(false);
                expect(fetchSpy).not.toHaveBeenCalled();
                expect(client.call).not.toHaveBeenCalled();
                // Only Ever Platform's view of the installation (whose links they are) may be read,
                // to tell "no link to consent on" from "not consented"; never while not offered.
                expect(client.instances.self).toHaveBeenCalledTimes(linksRead ? 1 : 0);
            },
        );

        it.each([
            [
                'nothing enabled, the paying organization has no link here',
                [] as LinkState[],
                [OTHER_LINK],
            ],
            ['no link at all', [] as LinkState[], []],
            [
                "another organization's link enabled, the paying organization has none",
                [{ linkId: OTHER_LINK, state: 'enabled', enabled: true }] as LinkState[],
                [OTHER_LINK],
            ],
        ] as const)(
            '%s: no_payer_link (an Organization must be linked to it first), and nothing leaves',
            async (_name, states, links) => {
                const { service, client } = build({
                    states: [...states],
                    tenantLinks: (links as readonly string[]).map((id) => ({
                        id,
                        org_id: 'org-other',
                    })),
                });
                expect(await service.offered()).toBe(false);
                expect(await service.status()).toEqual({
                    available: false,
                    reason: 'no_payer_link',
                });
                expect(await service.view(null)).toMatchObject({
                    offered: false,
                    unavailableReason: 'no_payer_link',
                });
                const response = await service.send({ body: BODY, stream: false });
                expect(response.status).toBe(403);
                expect(await response.json()).toMatchObject({
                    error: { code: 'ever_ai_no_payer_link' },
                });
                expect(fetchSpy).not.toHaveBeenCalled();
                expect(client.call).not.toHaveBeenCalled();
            },
        );

        it('an Organization linked to the paying organization ends no_payer_link at once', async () => {
            const { service, instance } = build({ states: [], tenantLinks: [] });
            expect(await service.status()).toEqual({ available: false, reason: 'no_payer_link' });

            instance.tenantLinks = [{ id: PAYER_LINK, org_id: PAYER }];
            service.onLinkChanged();
            // Linked, not consented yet.
            expect(await service.status()).toEqual({ available: false, reason: 'not_consented' });
        });

        it('nothing enabled and Ever Platform not saying whose links they are: not consented, asked again only after a minute', async () => {
            const { service, client } = build({ states: [], selfFails: true });
            expect(await service.status()).toEqual({ available: false, reason: 'not_consented' });
            expect(await service.status()).toEqual({ available: false, reason: 'not_consented' });
            expect(client.instances.self).toHaveBeenCalledTimes(1);
            await service.send({ body: BODY, stream: false });
            expect(fetchSpy).not.toHaveBeenCalled();
        });

        it("another organization's link consented does not let the paying organization's prompts out", async () => {
            const { service, client } = build({
                states: [
                    { linkId: OTHER_LINK, state: 'enabled', enabled: true },
                    { linkId: PAYER_LINK, state: 'available', enabled: false },
                ],
            });
            expect(await service.status()).toEqual({ available: false, reason: 'not_consented' });
            expect(await service.offered()).toBe(false);
            await service.send({ body: BODY, stream: false });
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(client.instances.self).toHaveBeenCalled();
        });

        it("the paying organization's links are read once, then trusted for a while", async () => {
            const { service, client } = build();
            await service.send({ body: BODY, stream: false });
            await service.send({ body: BODY, stream: false });
            expect(client.instances.self).toHaveBeenCalledTimes(1);
            expect(fetchSpy).toHaveBeenCalledTimes(2);
        });

        it('Ever Platform not saying whose links they are: nothing is sent, tried again soon', async () => {
            const { service } = build({ selfFails: true });
            expect(await service.status()).toEqual({ available: false, reason: 'unreachable' });
            await service.send({ body: BODY, stream: false });
            expect(fetchSpy).not.toHaveBeenCalled();
        });

        it('a revoke stops it at the next state read, and the handler forgets the token', async () => {
            const { service, client, consent } = build();
            await service.send({ body: BODY, stream: false });
            expect(fetchSpy).toHaveBeenCalledTimes(1);

            consent.states = [{ linkId: PAYER_LINK, state: 'revoked', enabled: false }];
            service.onIntegrationChanged(
                new EverConnectIntegrationChangedEvent('hosted_models', false, PAYER_LINK),
            );
            const response = await service.send({ body: BODY, stream: false });
            expect(response.ok).toBe(false);
            expect(fetchSpy).toHaveBeenCalledTimes(1);

            // Enabled again: used at once, with a new token.
            consent.states = [{ linkId: PAYER_LINK, state: 'enabled', enabled: true }];
            service.onIntegrationChanged(
                new EverConnectIntegrationChangedEvent('hosted_models', true, PAYER_LINK),
            );
            await service.send({ body: BODY, stream: false });
            expect(fetchSpy).toHaveBeenCalledTimes(2);
            expect(client.call).toHaveBeenCalledTimes(2);
        });

        it('registers the handler that makes hosted_models offerable, and its states kept', async () => {
            const { service, handlers } = build();
            service.onModuleInit();
            expect(handlers.register).toHaveBeenCalledWith(
                expect.objectContaining({ key: 'hosted_models' }),
            );
            service.refused('credits_exhausted');
            const handler = handlers.register.mock.calls[0]?.[0] as {
                onDisabled: () => Promise<void>;
            };
            await handler.onDisabled();
            expect(await service.status()).toEqual({ available: true });
        });

        it("another integration's change is not this one's", async () => {
            const { service } = build();
            service.refused('credits_exhausted');
            service.onIntegrationChanged(
                new EverConnectIntegrationChangedEvent('marketplace_installs', false, PAYER_LINK),
            );
            expect(await service.status()).toEqual({
                available: false,
                reason: 'credits_exhausted',
            });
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
            'cooling_down',
            'busy',
            'credential_refused',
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

        it("a 429 or 503 holds until its Retry-After (at most 5 minutes); the host's own answer says what is left", async () => {
            const { service } = build();
            service.refused('cooling_down', now + 90_000);
            const response = await service.send({ body: BODY, stream: true });
            expect(response.status).toBe(429);
            expect(response.headers.get('retry-after')).toBe('90');
            expect(await response.json()).toMatchObject({
                error: { code: 'ever_ai_cooling_down' },
            });
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(await service.view(null)).toMatchObject({ unavailableReason: 'cooling_down' });

            now += 90_000;
            expect(await service.status()).toEqual({ available: true });

            expect(rememberedUntil('busy', now + 60 * 60_000, now)).toBe(now + 5 * 60_000);
            expect(rememberedUntil('busy', now + 30_000, now)).toBe(now + 30_000);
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
                lastNotAnswered: null,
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
                lastNotAnswered: null,
            });
        });

        it('the last request Ever AI did not answer: when, why, and whether the own keys answered it', async () => {
            const { service } = build();
            service.notAnswered({ reason: 'refused', code: 'model_timeout', ownKeys: true });
            expect(await service.view(null)).toMatchObject({
                lastNotAnswered: {
                    at: new Date(now).toISOString(),
                    reason: 'refused',
                    ownKeys: true,
                    credits: null,
                },
            });

            now += 60_000;
            service.notAnswered({
                reason: 'refused',
                code: 'model_upstream',
                ownKeys: false,
                credits: 7,
            });
            expect(await service.view(null)).toMatchObject({
                lastNotAnswered: {
                    at: new Date(now).toISOString(),
                    ownKeys: false,
                    credits: 7,
                },
            });
            // Kept for Settings only: Ever AI stays available.
            expect(await service.status()).toEqual({ available: true });
        });
    });

    describe('the plugin runtime', () => {
        it('hands the plugin four bound functions, never itself: no token or key signer is reachable', async () => {
            const { service, contexts, keys } = build();
            service.onModuleInit();
            const given = (
                contexts.injectServices.mock.calls[0] as unknown as [{ everAi: object }]
            )[0].everAi as Record<string, unknown>;
            expect(given).not.toBe(service);
            expect(Object.isFrozen(given)).toBe(true);
            expect(Object.keys(given).sort()).toEqual(['notAnswered', 'refused', 'send', 'status']);
            for (const value of Object.values(given)) expect(typeof value).toBe('function');
            expect(Object.getPrototypeOf(given)).toBe(Object.prototype);

            // They act on the service.
            await (given.send as EverAiService['send'])({ body: BODY, stream: true });
            expect(fetchSpy).toHaveBeenCalledTimes(1);
            expect(JSON.stringify(given)).not.toContain(TOKEN);
            expect(keys.signer).toHaveBeenCalledTimes(1);
            (given.refused as EverAiService['refused'])('credits_exhausted');
            expect(await (given.status as EverAiService['status'])()).toEqual({
                available: false,
                reason: 'credits_exhausted',
            });
            (given.notAnswered as EverAiService['notAnswered'])({
                reason: 'credits_exhausted',
                ownKeys: true,
            });
            expect(await service.view(null)).toMatchObject({
                lastNotAnswered: { reason: 'credits_exhausted', ownKeys: true },
            });
        });

        it('only an admin of the installation may enable Ever AI', async () => {
            const { service } = build();
            service.onModuleInit();
            const call = jest.mocked(setPluginEnableGate).mock.calls[0];
            expect(call?.[0]).toBe('ever-ai');
            const mayEnable = call?.[1] as (userId: string) => Promise<boolean>;
            expect(await mayEnable('admin-1')).toBe(true);
            expect(await mayEnable('member-1')).toBe(false);
            expect(await mayEnable('nobody')).toBe(false);
            expect(await mayEnable('')).toBe(false);

            service.onModuleDestroy();
            expect(setPluginEnableGate).toHaveBeenLastCalledWith('ever-ai', null);
        });

        it('lists Ever AI only while offered', async () => {
            const { service, row } = build();
            service.onModuleInit();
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
