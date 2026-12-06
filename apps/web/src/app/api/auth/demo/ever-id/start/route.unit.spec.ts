import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Demo mode — the link a demo.ever.co visitor follows into this demo
 * (`GET /api/auth/demo/ever-id/start`).
 *
 * Pinned:
 *
 *  - **off** (the default): `404`, nothing read and nothing called; the same for a request
 *    that is not a top-level navigation, any other method, a web that is not a demo, and an
 *    API without the demo sign-in;
 *  - **on, signed out**: one `authorize` call, the sealed transaction in the demo's own cookie
 *    (HttpOnly, `__Host-`, Lax, 600 s), then the door's address as the API built it;
 *  - **on, signed in**: the dashboard, no authorization;
 *  - a refusal lands on the auth error page with a code only, never the transaction.
 *
 * The cookie module is the real one, over an in-memory jar that records the attributes.
 */

const jar = vi.hoisted(() => {
    const values = new Map<string, string>();
    const options = new Map<string, Record<string, unknown>>();
    return {
        values,
        options,
        reset() {
            values.clear();
            options.clear();
        },
        store: {
            get: (name: string) =>
                values.has(name) ? { name, value: values.get(name)! } : undefined,
            set: (name: string, value: string, attributes: Record<string, unknown> = {}) => {
                values.set(name, value);
                options.set(name, attributes);
            },
            delete: (arg: string | { name: string }) => {
                values.delete(typeof arg === 'string' ? arg : arg.name);
            },
        },
    };
});

const { authorizeMock, signedInMock, demoConfigMock } = vi.hoisted(() => ({
    authorizeMock: vi.fn(),
    signedInMock: vi.fn(),
    demoConfigMock: vi.fn(),
}));

vi.mock('next/headers', () => ({
    cookies: async () => jar.store,
    headers: async () => new Headers(),
}));
vi.mock('next-intl/server', () => ({
    getLocale: async () => 'en',
    getTranslations: async () => (key: string) => key,
}));
vi.mock('@/i18n/navigation', () => ({
    getPathname: ({ href }: { href: string }) => href,
}));
vi.mock('@/lib/auth', () => ({ getAuthFromCookie: signedInMock }));
vi.mock('@/lib/feature-flags/demo', () => ({ getDemoConfig: demoConfigMock }));
vi.mock('@/lib/api/demo-ever-id', () => ({ demoEverIdAPI: { authorize: authorizeMock } }));

const DOOR_URL =
    'https://demo.ever.co/auth/demo/login?client_id=402700000000000001&state=state-SECRET&code_challenge=challenge&code_challenge_method=S256';
const TRANSACTION = 'sealed-demo-transaction-SECRET';
const COOKIE = '__Host-ew_demo_everid_txn';
const NAVIGATION = { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };

function request(
    init: { headers?: Record<string, string>; method?: string } = {},
): import('next/server').NextRequest {
    return {
        method: init.method ?? 'GET',
        headers: new Headers(init.headers ?? { ...NAVIGATION, 'Sec-Fetch-Site': 'cross-site' }),
        nextUrl: new URL('https://demo.ever.works/api/auth/demo/ever-id/start'),
    } as unknown as import('next/server').NextRequest;
}

async function run(init?: Parameters<typeof request>[0]): Promise<Response> {
    const { GET } = await import('./route');
    return GET(request(init));
}

function expectRouteHeaders(response: Response) {
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
}

function expectNotFound(response: Response) {
    expect(response.status).toBe(404);
    expect(response.headers.get('Location')).toBeNull();
    expect(response.body).toBeNull();
    expectRouteHeaders(response);
    expect(jar.values.size).toBe(0);
}

function expectRedirect(response: Response, location: string) {
    expect(response.status).toBe(307);
    expect(response.headers.get('Location')).toBe(location);
    expectRouteHeaders(response);
}

/** The auth error page's address, read back. */
function errorOf(response: Response): { path: string; error: string | null; wait: string | null } {
    const url = new URL(response.headers.get('Location')!, 'https://demo.ever.works');
    return {
        path: url.pathname,
        error: url.searchParams.get('error'),
        wait: url.searchParams.get('retryAfter'),
    };
}

const ORIGINAL_ENV = { ...process.env };

function setUp(env: Record<string, string> = { DEMO_EVER_ID_ENABLED: 'true' }) {
    jar.reset();
    authorizeMock.mockReset();
    signedInMock.mockReset();
    demoConfigMock.mockReset();

    authorizeMock.mockResolvedValue({ authorizationUrl: DOOR_URL, transaction: TRANSACTION });
    signedInMock.mockResolvedValue(null);
    demoConfigMock.mockResolvedValue({ enabled: true, signUpUrl: 'x', sandboxTtlHours: 24 });

    const base = { ...ORIGINAL_ENV };
    delete base.DEMO_EVER_ID_ENABLED;
    process.env = {
        ...base,
        COOKIE_SECRET: 'k'.repeat(48),
        WEB_URL: 'https://demo.ever.works',
        ...env,
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
}

function tearDown() {
    vi.resetModules();
    vi.restoreAllMocks();
    process.env = { ...ORIGINAL_ENV };
}

describe('GET /api/auth/demo/ever-id/start — off: the address does not exist', () => {
    afterEach(tearDown);

    it.each([
        ['unset', {}],
        ['false', { DEMO_EVER_ID_ENABLED: 'false' }],
        ['1', { DEMO_EVER_ID_ENABLED: '1' }],
        ['yes', { DEMO_EVER_ID_ENABLED: 'yes' }],
        ['empty', { DEMO_EVER_ID_ENABLED: '' }],
    ])('answers 404 with the switch %s, and reads and calls nothing', async (_label, env) => {
        setUp(env);
        expectNotFound(await run());
        expect(demoConfigMock).not.toHaveBeenCalled();
        expect(signedInMock).not.toHaveBeenCalled();
        expect(authorizeMock).not.toHaveBeenCalled();
    });

    it('answers 404 on a web that is not a demo', async () => {
        setUp();
        demoConfigMock.mockResolvedValue({ enabled: false, signUpUrl: 'x', sandboxTtlHours: 24 });
        expectNotFound(await run());
        expect(authorizeMock).not.toHaveBeenCalled();
    });

    it('answers 404 when the API has no demo sign-in, and keeps no cookie', async () => {
        setUp();
        const { EverIdRequestError } = await import('@/lib/api/ever-id');
        authorizeMock.mockRejectedValue(new EverIdRequestError(404, null));
        expectNotFound(await run());
    });
});

describe('GET /api/auth/demo/ever-id/start — only a person following a link starts a sign-in', () => {
    beforeEach(() => setUp());
    afterEach(tearDown);

    it.each([
        ['a fetch', { 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' }],
        ['an image', { 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'image' }],
        ['a frame', { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'iframe' }],
    ])('answers 404 to %s', async (_label, headers) => {
        expectNotFound(await run({ headers }));
        expect(authorizeMock).not.toHaveBeenCalled();
    });

    it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const)(
        'answers 404 to %s',
        async (method) => {
            const route = await import('./route');
            const response = await route[method]();
            expectNotFound(response);
            expect(authorizeMock).not.toHaveBeenCalled();
        },
    );
});

describe('GET /api/auth/demo/ever-id/start — on', () => {
    beforeEach(() => setUp());
    afterEach(tearDown);

    it('sends a signed-out visitor to the door, with the transaction in its own cookie', async () => {
        const response = await run();

        expectRedirect(response, new URL(DOOR_URL).href);
        expect(authorizeMock).toHaveBeenCalledTimes(1);
        expect(jar.values.get(COOKIE)).toBe(TRANSACTION);
        expect(jar.options.get(COOKIE)).toEqual({
            httpOnly: true,
            secure: true,
            sameSite: 'lax',
            path: '/',
            maxAge: 600,
        });
        // Nothing else: the regular Ever ID sign-in's cookies are not written.
        expect([...jar.values.keys()]).toEqual([COOKIE]);
        expect(response.headers.get('Location')).not.toContain(TRANSACTION);
    });

    it('sends a signed-in visitor to the dashboard, and starts nothing', async () => {
        signedInMock.mockResolvedValue({ user: { id: 'u-1' } });
        expectRedirect(await run(), '/');
        expect(authorizeMock).not.toHaveBeenCalled();
        expect(jar.values.size).toBe(0);
    });

    it('treats a failed session check as signed out', async () => {
        signedInMock.mockRejectedValue(new Error('API down'));
        expectRedirect(await run(), new URL(DOOR_URL).href);
    });

    it('refuses a door that is not https, and keeps no cookie', async () => {
        authorizeMock.mockResolvedValue({
            authorizationUrl: 'http://demo.ever.co/auth/demo/login?state=s',
            transaction: TRANSACTION,
        });
        const response = await run();
        expect(response.status).toBe(307);
        expect(errorOf(response)).toEqual({
            path: '/auth/error',
            error: 'ever_id_provider_unavailable',
            wait: null,
        });
        expect(jar.values.size).toBe(0);
    });

    it('lands a rate-limited start on the error page with the wait', async () => {
        const { EverIdRequestError } = await import('@/lib/api/ever-id');
        authorizeMock.mockRejectedValue(new EverIdRequestError(429, null, 42));
        expect(errorOf(await run())).toEqual({
            path: '/auth/error',
            error: 'ever_id_rate_limited',
            wait: '42',
        });
        expect(jar.values.size).toBe(0);
    });

    it.each([
        [
            'an outage',
            async () => new (await import('@/lib/api/ever-id')).EverIdRequestError(503, null),
        ],
        ['a network failure', async () => new TypeError('fetch failed')],
    ])('lands %s on the error page as provider_unavailable', async (_label, makeError) => {
        authorizeMock.mockRejectedValue(await makeError());
        const response = await run();
        expect(errorOf(response)).toEqual({
            path: '/auth/error',
            error: 'ever_id_provider_unavailable',
            wait: null,
        });
        expect(response.headers.get('Location')).not.toContain(TRANSACTION);
    });
});
