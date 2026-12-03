import 'server-only';
import { createHash } from 'node:crypto';
import { serverFetch, ApiResponseError } from '@/lib/api/server-api';
import { getAuthAccessCookie } from '@/lib/auth/cookies';

/**
 * AI-relay credential, slice (b) — see `docs/specs/security/ai-relay-credential-design.md`.
 *
 * The in-app assistant calls the API with the person's own session. When the API offers the
 * exchange (`POST /auth/relay-token`, off unless the operator enabled it), the assistant swaps
 * that session for a short-lived `assistant` relay token and sends the token instead. The API then
 * classifies the call as an AI acting for the person, so it can never answer a gate.
 *
 * **When it exchanges: once per session, reused until shortly before expiry — not per tool call.**
 * One assistant turn runs several tool calls, often at once, and a turn spans no single request
 * object a cache could hang on. An exchange per call would add a round trip to every tool call and
 * write one audit row per call. Instead the token is remembered in this server process, and
 * overlapping calls of one session share one exchange, so a turn costs at most one.
 *
 * **Why no identity can mix:** the cache key is a SHA-256 of the session token the relay token was
 * minted from. `callApi` passes the CURRENT request's session token in on every call, so a token is
 * only ever handed back to a request holding that very session. The only state shared between
 * people is a server fact ("the exchange is off", "the API is unreachable"); one person's refusal
 * (401/403/422) is never remembered. A token and a session are never logged.
 *
 * Every failure answers `null`, and the caller sends the session plus the `x-ever-works-relay`
 * marker, which is exactly what it sent before this slice.
 */

export const RELAY_TOKEN_EXCHANGE_ENDPOINT = '/auth/relay-token';
/** Every relay token the API signs starts with this; anything else in a 200 is not a token. */
export const RELAY_TOKEN_PREFIX = 'ew_rly_';

/** A cached token is dropped this long before it expires, so a call never starts with a dying token. */
const REFRESH_MARGIN_MS = 30_000;
/** The API answered 404: the exchange is off there. Do not ask again for this long. */
const OFF_BACKOFF_MS = 5 * 60_000;
/** The API could not be reached or answered 5xx. Use the session for this long before asking again. */
const TRANSIENT_BACKOFF_MS = 30_000;
/** Whatever the API says, never hold a token longer than this (the API's own maximum is an hour). */
const MAX_CACHE_MS = 60 * 60_000;
/** Upper bound on sessions remembered at once; the oldest entry goes first. */
const MAX_CACHED_SESSIONS = 500;

interface CachedToken {
    token: string;
    /** Epoch milliseconds. */
    expiresAt: number;
}

const cache = new Map<string, CachedToken>();
const inflight = new Map<string, Promise<string | null>>();
let unavailableUntil = 0;
let loggedFallback = false;

function fingerprint(sessionToken: string): string {
    return createHash('sha256').update(sessionToken, 'utf8').digest('hex');
}

/** One debug line per process, however often the fallback is taken. */
function noteFallback(reason: string): void {
    if (loggedFallback) return;
    loggedFallback = true;
    console.debug(
        `Assistant relay token not used (${reason}); sending the session with the relay marker instead.`,
    );
}

/** `fetch` itself failed (DNS, refused connection, reset, timeout): the API could not be reached. */
function isNetworkFailure(err: unknown): boolean {
    return (
        err instanceof TypeError ||
        (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'))
    );
}

function back(ms: number, reason: string): void {
    unavailableUntil = Date.now() + ms;
    noteFallback(reason);
}

function readIssued(data: unknown): CachedToken | null {
    if (!data || typeof data !== 'object') return null;
    const { token, expiresAt, expiresIn } = data as Record<string, unknown>;
    if (typeof token !== 'string' || !token.startsWith(RELAY_TOKEN_PREFIX)) return null;
    let expiry = typeof expiresAt === 'string' ? Date.parse(expiresAt) : Number.NaN;
    if (!Number.isFinite(expiry) && typeof expiresIn === 'number' && Number.isFinite(expiresIn)) {
        expiry = Date.now() + expiresIn * 1000;
    }
    return Number.isFinite(expiry) ? { token, expiresAt: expiry } : null;
}

function remember(key: string, issued: CachedToken): void {
    const now = Date.now();
    const expiresAt = Math.min(issued.expiresAt, now + MAX_CACHE_MS);
    if (expiresAt - REFRESH_MARGIN_MS <= now) return; // too short to be worth keeping
    for (const [k, v] of cache) {
        if (v.expiresAt <= now) cache.delete(k);
    }
    while (cache.size >= MAX_CACHED_SESSIONS) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
    }
    cache.set(key, { token: issued.token, expiresAt });
}

async function exchange(key: string): Promise<string | null> {
    let issued: CachedToken | null;
    try {
        // `serverFetch` sends the person's own session and, deliberately, NO relay marker: the API
        // refuses to mint a token for a request that already says an AI relay made it.
        const data = await serverFetch<unknown>(RELAY_TOKEN_EXCHANGE_ENDPOINT, {
            method: 'POST',
            body: JSON.stringify({ relay: 'assistant' }),
        });
        issued = readIssued(data);
    } catch (err) {
        const status = err instanceof ApiResponseError ? err.statusCode : undefined;
        if (status === 404) {
            back(OFF_BACKOFF_MS, 'the exchange is not enabled on the API (404)');
        } else if ((status !== undefined && status >= 500) || isNetworkFailure(err)) {
            back(TRANSIENT_BACKOFF_MS, 'the API could not be reached or failed');
        } else if (status === undefined) {
            // Thrown before any answer, by THIS request's own state (for one, `serverFetch` refuses
            // a malformed `x-ever-workspace` header, which the browser sends): not a server fact,
            // so it is not remembered for anyone else.
            noteFallback('the exchange could not be sent for this request');
        } else {
            // 401 / 403 / 422 ...: about THIS person, so it is not remembered for anyone else.
            noteFallback(`the API refused the exchange (${status})`);
        }
        return null;
    }
    if (!issued) {
        back(TRANSIENT_BACKOFF_MS, 'the API answered 200 without a usable relay token');
        return null;
    }
    remember(key, issued);
    return issued.token;
}

/**
 * The relay token for the CURRENT request's session, or `null` to use the session as before:
 * no session at all, the exchange off, or any failure. Never throws.
 */
export async function getAssistantRelayToken(): Promise<{
    token: string;
    sessionKey: string;
} | null> {
    const now = Date.now();

    let sessionToken: string | undefined;
    try {
        sessionToken = await getAuthAccessCookie();
    } catch {
        return null;
    }
    if (!sessionToken) return null;

    const key = fingerprint(sessionToken);
    const cached = cache.get(key);
    if (cached) {
        if (cached.expiresAt - REFRESH_MARGIN_MS > now)
            return { token: cached.token, sessionKey: key };
        cache.delete(key);
    }
    // A back-off (exchange off, API failing) stops new exchanges; it never discards a token already
    // cached for this session, which the API either still accepts or refuses with a 401 that
    // `callApi` answers by forgetting it and repeating the call with the session.
    if (now < unavailableUntil) return null;

    // Overlapping tool calls of the SAME session share one exchange; another session has another key.
    let pending = inflight.get(key);
    if (!pending) {
        pending = exchange(key).finally(() => inflight.delete(key));
        inflight.set(key, pending);
    }
    const token = await pending;
    return token ? { token, sessionKey: key } : null;
}

/** Drop a session's token (the API refused it): the next call asks again. */
export function forgetAssistantRelayToken(sessionKey: string): void {
    cache.delete(sessionKey);
}

/** Test seam: forget everything, including the "exchange is off" memory. */
export function resetAssistantRelayTokensForTests(): void {
    cache.clear();
    inflight.clear();
    unavailableUntil = 0;
    loggedFallback = false;
}
