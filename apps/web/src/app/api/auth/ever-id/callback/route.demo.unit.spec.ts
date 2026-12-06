import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Demo mode — the Ever ID callback route finishing a demo.ever.co visitor's sign-in
 * (`lib/auth/demo-ever-id-callback.ts`).
 *
 * Pinned:
 *
 *  - with the demo switch off (the default), or without the demo's own transaction cookie, the
 *    route is the regular Ever ID callback: the demo API is never called;
 *  - with both, the demo API gets the provider's answer and the demo transaction, the session
 *    it answers is kept, and the visitor lands in their sandbox;
 *  - every demo path clears the demo cookie and the regular sign-in's cookies;
 *  - a refusal (anyone outside ever-demo, a replay, a full demo) lands on the auth error page
 *    with a code only, and no session is kept;
 *  - no address carries the code, the state, the transaction or the session.
 *
 * The cookie modules are the real ones, over an in-memory jar.
 */

const jar = vi.hoisted(() => {
    const values = new Map<string, string>();
    const deletes: string[] = [];
    return {
        values,
        deletes,
        reset() {
            values.clear();
            deletes.length = 0;
        },
        store: {
            get: (name: string) =>
                values.has(name) ? { name, value: values.get(name)! } : undefined,
            set: (name: string, value: string, options?: { maxAge?: number }) => {
                if (options?.maxAge === 0) values.delete(name);
                else values.set(name, value);
            },
            delete: (arg: string | { name: string }) => {
                const name = typeof arg === 'string' ? arg : arg.name;
                deletes.push(name);
                values.delete(name);
            },
        },
    };
});

const { regularCallbackMock, demoCallbackMock, setAuthCookiesMock, redirectMock, landingMock } =
    vi.hoisted(() => ({
        regularCallbackMock: vi.fn(),
        demoCallbackMock: vi.fn(),
        setAuthCookiesMock: vi.fn(),
        redirectMock: vi.fn(),
        landingMock: vi.fn(),
    }));

vi.mock('next/headers', () => ({
    cookies: async () => jar.store,
    headers: async () => new Headers(),
}));
vi.mock('next-intl/server', () => ({
    getLocale: async () => 'en',
    getTranslations: async () => (key: string) => key,
}));
vi.mock('@/i18n/navigation', () => ({ redirect: redirectMock }));
vi.mock('@/lib/auth', () => ({ setAuthCookies: setAuthCookiesMock }));
vi.mock('@/lib/api/ever-id', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/api/ever-id')>();
    return { ...actual, everIdAPI: { ...actual.everIdAPI, callback: regularCallbackMock } };
});
vi.mock('@/lib/api/demo-ever-id', () => ({ demoEverIdAPI: { callback: demoCallbackMock } }));
vi.mock('@/lib/api/server-api', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/api/server-api')>();
    return { ...actual, getLoginDefaultWorkspaceHref: landingMock };
});

const SECRETS = {
    code: 'auth-code-SECRET',
    state: 'state-SECRET',
    demoTransaction: 'sealed-demo-transaction-SECRET',
    regularTransaction: 'sealed-regular-transaction-SECRET',
    accessToken: 'sandbox-session-SECRET',
};
const ISSUER = 'https://auth-stage.ever.co';
const DEMO_COOKIE = '__Host-ew_demo_everid_txn';
const REGULAR_COOKIES = ['__Host-ew_everid_txn', '__Host-ew_everid_intent'];
const PROVIDER_ANSWER = { code: SECRETS.code, state: SECRETS.state, iss: ISSUER };
const SIGNED_IN = {
    access_token: SECRETS.accessToken,
    user: { id: 'u-1', username: 'demo-abcd1234', isDemo: true },
    expiresAt: '2026-12-07T00:00:00.000Z',
};

function request(params: Record<string, string>) {
    const url = new URL('https://demo.ever.works/api/auth/ever-id/callback');
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return { nextUrl: url } as unknown as import('next/server').NextRequest;
}

async function run(params: Record<string, string>) {
    const { GET } = await import('./route');
    await GET(request(params));
    expect(redirectMock).toHaveBeenCalledTimes(1);
    const href: string = redirectMock.mock.calls[0][0].href;
    const url = new URL(href, 'https://demo.ever.works');
    const decoded = decodeURIComponent(href);
    for (const secret of Object.values(SECRETS)) {
        expect(decoded).not.toContain(secret);
    }
    return { href, path: url.pathname, error: url.searchParams.get('error'), url };
}

function demoStarted() {
    jar.values.set(DEMO_COOKIE, SECRETS.demoTransaction);
}

function regularStarted() {
    jar.values.set('__Host-ew_everid_txn', SECRETS.regularTransaction);
    jar.values.set('__Host-ew_everid_intent', 'sign-in');
}

/** The demo cookie and the regular sign-in's cookies are all gone. */
function expectAllCleared() {
    expect(jar.values.has(DEMO_COOKIE)).toBe(false);
    for (const name of REGULAR_COOKIES) expect(jar.values.has(name)).toBe(false);
    expect(jar.deletes).toEqual(expect.arrayContaining([DEMO_COOKIE]));
}

const ORIGINAL_ENV = { ...process.env };

function setUp(env: Record<string, string> = { DEMO_EVER_ID_ENABLED: 'true' }) {
    jar.reset();
    regularCallbackMock.mockReset();
    demoCallbackMock.mockReset();
    setAuthCookiesMock.mockReset();
    redirectMock.mockReset();
    landingMock.mockReset();

    demoCallbackMock.mockResolvedValue(SIGNED_IN);
    landingMock.mockResolvedValue('/o/demo-sandbox');
    regularCallbackMock.mockResolvedValue({
        outcome: 'signedIn',
        access_token: 'regular-session',
        returnTo: null,
    });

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

describe('GET /api/auth/ever-id/callback — the demo switch off: the regular callback only', () => {
    afterEach(tearDown);

    it.each([
        ['unset', {}],
        ['false', { DEMO_EVER_ID_ENABLED: 'false' }],
        ['1', { DEMO_EVER_ID_ENABLED: '1' }],
    ])('with the switch %s, a demo cookie is not even read', async (_label, env) => {
        setUp(env);
        demoStarted();
        regularStarted();

        await run(PROVIDER_ANSWER);

        expect(demoCallbackMock).not.toHaveBeenCalled();
        expect(regularCallbackMock).toHaveBeenCalledWith({
            ...PROVIDER_ANSWER,
            transaction: SECRETS.regularTransaction,
        });
        expect(jar.values.get(DEMO_COOKIE)).toBe(SECRETS.demoTransaction);
    });

    it('with the switch off and no regular transaction, refuses as before', async () => {
        setUp({});
        demoStarted();
        const { path, error } = await run(PROVIDER_ANSWER);
        expect([path, error]).toEqual(['/auth/error', 'ever_id_transaction_invalid']);
        expect(demoCallbackMock).not.toHaveBeenCalled();
        expect(regularCallbackMock).not.toHaveBeenCalled();
        expect(setAuthCookiesMock).not.toHaveBeenCalled();
    });

    it('with the switch on and no demo cookie, runs the regular callback', async () => {
        setUp();
        regularStarted();
        await run(PROVIDER_ANSWER);
        expect(demoCallbackMock).not.toHaveBeenCalled();
        expect(regularCallbackMock).toHaveBeenCalledTimes(1);
        expect(setAuthCookiesMock).toHaveBeenCalledWith('regular-session');
    });
});

describe('GET /api/auth/ever-id/callback — a demo.ever.co visitor', () => {
    beforeEach(() => setUp());
    afterEach(tearDown);

    it('signs the visitor in to their sandbox and lands on its organization', async () => {
        demoStarted();
        regularStarted();

        const { href } = await run(PROVIDER_ANSWER);

        expect(demoCallbackMock).toHaveBeenCalledWith({
            ...PROVIDER_ANSWER,
            transaction: SECRETS.demoTransaction,
        });
        expect(regularCallbackMock).not.toHaveBeenCalled();
        expect(setAuthCookiesMock).toHaveBeenCalledWith(SECRETS.accessToken);
        expect(href).toBe('/o/demo-sandbox');
        expectAllCleared();
    });

    it('sends no iss when the provider sent none', async () => {
        demoStarted();
        await run({ code: SECRETS.code, state: SECRETS.state });
        expect(demoCallbackMock).toHaveBeenCalledWith({
            code: SECRETS.code,
            state: SECRETS.state,
            transaction: SECRETS.demoTransaction,
        });
    });

    it('lands on the dashboard when the landing scope cannot be read', async () => {
        demoStarted();
        landingMock.mockRejectedValue(new Error('scope lookup failed'));
        const { href } = await run(PROVIDER_ANSWER);
        expect(href).toBe('/');
        expect(setAuthCookiesMock).toHaveBeenCalledWith(SECRETS.accessToken);
    });

    it('sends a visitor who declined at the door back to the sign-in page', async () => {
        demoStarted();
        const { href } = await run({ error: 'access_denied', state: SECRETS.state });
        expect(href).toBe('/login');
        expect(demoCallbackMock).not.toHaveBeenCalled();
        expectAllCleared();
    });

    it.each([
        ['another provider error', { error: 'server_error', state: SECRETS.state }],
        ['no code', { state: SECRETS.state }],
        ['no state', { code: SECRETS.code }],
    ])('refuses %s without asking the API', async (_label, params) => {
        demoStarted();
        const { path, error } = await run(params);
        expect([path, error]).toEqual(['/auth/error', 'ever_id_transaction_invalid']);
        expect(demoCallbackMock).not.toHaveBeenCalled();
        expect(setAuthCookiesMock).not.toHaveBeenCalled();
        expectAllCleared();
    });

    it.each([
        ['anyone outside ever-demo', 403, 'transaction_invalid', 'ever_id_transaction_invalid'],
        ['a replayed sign-in', 400, 'transaction_invalid', 'ever_id_transaction_invalid'],
        ['a link to a real account', 403, 'account_disabled', 'ever_id_account_disabled'],
        ['Ever ID unreachable', 503, 'provider_unavailable', 'ever_id_provider_unavailable'],
        ['a full demo', 503, 'DEMO_FULL', 'ever_id_provider_unavailable'],
    ])('lands %s on the error page, with no session', async (_label, status, code, expected) => {
        const { EverIdRequestError } = await import('@/lib/api/ever-id');
        demoStarted();
        demoCallbackMock.mockRejectedValue(new EverIdRequestError(status, code));

        const { path, error } = await run(PROVIDER_ANSWER);

        expect([path, error]).toEqual(['/auth/error', expected]);
        expect(setAuthCookiesMock).not.toHaveBeenCalled();
        expectAllCleared();
    });

    it('lands a rate-limited sign-in on the error page with the wait', async () => {
        const { EverIdRequestError } = await import('@/lib/api/ever-id');
        demoStarted();
        demoCallbackMock.mockRejectedValue(new EverIdRequestError(429, null, 30));
        const { url } = await run(PROVIDER_ANSWER);
        expect(url.searchParams.get('error')).toBe('ever_id_rate_limited');
        expect(url.searchParams.get('retryAfter')).toBe('30');
    });

    it('keeps no session from an answer without one', async () => {
        demoStarted();
        demoCallbackMock.mockResolvedValue({ user: { id: 'u-1' } });
        const { path } = await run(PROVIDER_ANSWER);
        expect(path).toBe('/auth/error');
        expect(setAuthCookiesMock).not.toHaveBeenCalled();
    });
});
