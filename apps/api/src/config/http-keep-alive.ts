/**
 * Keep-alive timeouts for the API's `http.Server`.
 *
 * The API sits behind an nginx ingress that keeps idle upstream connections for
 * 60 s (`upstream-keepalive-timeout`). Node closes an idle socket after
 * `keepAliveTimeout`, 5 s by default. When nginx reuses a socket Node is just
 * closing, a non-idempotent request (a POST) is not retried and the client
 * gets an intermittent HTTP 502 ("Connection reset by peer" / "upstream
 * prematurely closed connection"). The server's keep-alive must stay ABOVE the
 * proxy's, so the proxy is always the side that closes an idle connection.
 *
 * Operator overrides: `HTTP_KEEP_ALIVE_TIMEOUT_MS`, `HTTP_HEADERS_TIMEOUT_MS`.
 * Both must be positive integers and the headers timeout must exceed the
 * keep-alive timeout (Node's own requirement); anything else is ignored with a
 * warning and the default is used.
 */

/** Must exceed the ingress's 60 s upstream keep-alive. */
export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 65_000;
/** Must exceed the keep-alive timeout. */
export const DEFAULT_HEADERS_TIMEOUT_MS = 66_000;
/** Upper bound for either value (10 minutes): a typo cannot pin sockets open for hours. */
export const MAX_HTTP_TIMEOUT_MS = 600_000;

export interface HttpKeepAliveTimeouts {
    keepAliveTimeout: number;
    headersTimeout: number;
}

/** The slice of `http.Server` this helper touches. */
export interface KeepAliveServer {
    keepAliveTimeout: number;
    headersTimeout: number;
}

type Env = NodeJS.ProcessEnv | Record<string, string | undefined>;
type Warn = (message: string) => void;

function parsePositiveInt(name: string, raw: string | undefined, warn: Warn): number | undefined {
    if (raw === undefined || raw.trim() === '') return undefined;
    const trimmed = raw.trim();
    const value = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
    if (!Number.isSafeInteger(value) || value < 1 || value > MAX_HTTP_TIMEOUT_MS) {
        warn(
            `${name}="${raw}" is not a positive integer up to ${MAX_HTTP_TIMEOUT_MS} (ms); ignoring it.`,
        );
        return undefined;
    }
    return value;
}

/**
 * Resolve the two timeouts from the environment. Invalid values fall back to
 * the defaults; the result always has `headersTimeout > keepAliveTimeout`.
 */
export function resolveHttpKeepAliveTimeouts(
    env: Env = process.env,
    warn: Warn = (message) => console.warn(`[bootstrap] ${message}`),
): HttpKeepAliveTimeouts {
    const keepAliveOverride = parsePositiveInt(
        'HTTP_KEEP_ALIVE_TIMEOUT_MS',
        env.HTTP_KEEP_ALIVE_TIMEOUT_MS,
        warn,
    );
    const headersOverride = parsePositiveInt(
        'HTTP_HEADERS_TIMEOUT_MS',
        env.HTTP_HEADERS_TIMEOUT_MS,
        warn,
    );

    const keepAliveTimeout = keepAliveOverride ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS;
    let headersTimeout = headersOverride ?? DEFAULT_HEADERS_TIMEOUT_MS;

    if (headersTimeout <= keepAliveTimeout) {
        if (headersOverride !== undefined) {
            warn(
                `HTTP_HEADERS_TIMEOUT_MS (${headersTimeout}) must be greater than the keep-alive timeout (${keepAliveTimeout}); using ${keepAliveTimeout + 1000}.`,
            );
        }
        headersTimeout = keepAliveTimeout + 1000;
    }

    return { keepAliveTimeout, headersTimeout };
}

/** Apply the resolved timeouts to the HTTP server; returns what was set. */
export function applyHttpKeepAliveTimeouts(
    server: KeepAliveServer,
    env: Env = process.env,
    warn?: Warn,
): HttpKeepAliveTimeouts {
    const timeouts = resolveHttpKeepAliveTimeouts(env, warn);
    server.keepAliveTimeout = timeouts.keepAliveTimeout;
    server.headersTimeout = timeouts.headersTimeout;
    return timeouts;
}
