import { createHash } from 'node:crypto';
import { Logger } from '@nestjs/common';

/** Path of the API's exchange endpoint, relative to `EVER_WORKS_API_URL` (which ends in `/api`). */
export const RELAY_TOKEN_EXCHANGE_PATH = '/auth/relay-token';
/** Every relay token the API signs starts with this; anything else in a 200 is not a token. */
export const RELAY_TOKEN_PREFIX = 'ew_rly_';

/** A cached token is dropped this long before it expires, so a call never starts with a dying token. */
const REFRESH_MARGIN_MS = 30_000;
/** The API answered 404: the exchange is switched off there. Do not ask again for this long. */
const OFF_BACKOFF_MS = 5 * 60_000;
/** The API could not be reached or answered 5xx. Use the session for this long before asking again. */
const TRANSIENT_BACKOFF_MS = 30_000;
/** Whatever the API says, never hold a token longer than this (the API's own maximum is an hour). */
const MAX_CACHE_MS = 60 * 60_000;
/**
 * The API refused THIS caller's exchange (401 / 403 / 422). Remembered for this caller's credential
 * only (by its hash, like the cache), so its next calls do not each pay a refused round trip.
 */
const REFUSED_BACKOFF_MS = 5 * 60_000;
const EXCHANGE_TIMEOUT_MS = 10_000;
/** Upper bound on callers remembered at once; the oldest entry goes first. */
const MAX_CACHED_CALLERS = 500;
/**
 * A machine credential (`ew_live_…` personal API key, `ew_run_…` fleet-run token, `ew_int_…`
 * integration key, `ew_rly_…` relay token) is never a person's session, and the API refuses to
 * mint for one. A fleet run's MCP bridge sends its `ew_run_…` token in `x-ever-works-jwt` on every
 * tool call, so without this check each of its calls would first make a refused exchange.
 */
const MACHINE_CREDENTIAL = /^ew_[a-z]+_/;

interface CachedToken {
	token: string;
	/** Epoch milliseconds. */
	expiresAt: number;
}

/**
 * AI-relay credential, slice (b) — see `docs/specs/security/ai-relay-credential-design.md`.
 *
 * Exchanges ONE caller's session JWT for a short-lived `mcp` relay token and remembers it for that
 * caller only, until shortly before it expires. The API classifies a request carrying it as an AI
 * acting for the person, never as the person, so it cannot answer a gate.
 *
 * What keeps identities apart:
 *  - the cache is keyed by a SHA-256 of the session JWT the token was minted from, so a token is
 *    only ever handed back to a caller holding that very JWT (the JWT is passed in by
 *    `ApiClientService` from the per-request caller-context frame on every call; nothing here
 *    reads "the current caller" from shared state);
 *  - the only state shared across callers is a SERVER fact ("the exchange is off" after a 404, or
 *    "the API is unreachable" after a 5xx or a network error), and it never discards a token
 *    already cached for a caller. A rejection of one caller (401, 403, 422) is remembered for that
 *    caller's credential only, so one bad credential cannot push others off the relay token.
 *
 * Any failure answers `null` and the caller falls back to today's behaviour: the session JWT plus
 * the `x-ever-works-relay: mcp` marker. A token and a JWT are never logged.
 */
export class RelayTokenExchange {
	private readonly logger = new Logger('RelayTokenExchange');
	private readonly cache = new Map<string, CachedToken>();
	private readonly inflight = new Map<string, Promise<string | null>>();
	/** Callers whose exchange the API refused, by credential hash: epoch ms until which not to ask. */
	private readonly refused = new Map<string, number>();
	private unavailableUntil = 0;
	private loggedFallback = false;

	constructor(
		private readonly apiUrl: () => string,
		private readonly relay: 'mcp'
	) {}

	/** The relay token for this session JWT, or `null` to use the session as before. Never throws. */
	async tokenFor(sessionJwt: string): Promise<string | null> {
		if (MACHINE_CREDENTIAL.test(sessionJwt)) return null;
		const now = Date.now();

		const key = fingerprint(sessionJwt);
		const cached = this.cache.get(key);
		if (cached) {
			if (cached.expiresAt - REFRESH_MARGIN_MS > now) return cached.token;
			this.cache.delete(key);
		}

		if (now < this.unavailableUntil) return null;
		const refusedUntil = this.refused.get(key);
		if (refusedUntil !== undefined) {
			if (now < refusedUntil) return null;
			this.refused.delete(key);
		}

		// Overlapping calls from the SAME caller share one exchange; a different caller has a
		// different key and its own request.
		const pending = this.inflight.get(key);
		if (pending) return pending;

		const started = this.exchange(sessionJwt, key).finally(() => this.inflight.delete(key));
		this.inflight.set(key, started);
		return started;
	}

	/** Drop a caller's token (the API refused it): the next call asks again. */
	forget(sessionJwt: string): void {
		this.cache.delete(fingerprint(sessionJwt));
	}

	private async exchange(sessionJwt: string, key: string): Promise<string | null> {
		let response: Response;
		try {
			response = await fetch(`${this.apiUrl()}${RELAY_TOKEN_EXCHANGE_PATH}`, {
				method: 'POST',
				// No relay marker here, on purpose: the API refuses to mint a token for a request that
				// already says an AI relay made it. This call is the person's own session asking.
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${sessionJwt}`
				},
				body: JSON.stringify({ relay: this.relay }),
				signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS)
			});
		} catch {
			this.back(TRANSIENT_BACKOFF_MS, 'the API could not be reached');
			return null;
		}

		if (response.status === 404) {
			this.back(OFF_BACKOFF_MS, 'the exchange is not enabled on the API (404)');
			return null;
		}
		if (response.status >= 500) {
			this.back(TRANSIENT_BACKOFF_MS, `the API answered ${response.status}`);
			return null;
		}
		if (!response.ok) {
			// 401 / 403 / 422 ...: about THIS caller, so it is remembered for this caller's credential
			// only, never for anyone else.
			this.refuse(key);
			this.noteFallback(`the API refused the exchange (${response.status})`);
			return null;
		}

		const issued = await readIssued(response);
		if (!issued) {
			this.back(TRANSIENT_BACKOFF_MS, 'the API answered 200 without a usable relay token');
			return null;
		}

		this.remember(key, issued);
		return issued.token;
	}

	private remember(key: string, issued: CachedToken): void {
		const now = Date.now();
		const expiresAt = Math.min(issued.expiresAt, now + MAX_CACHE_MS);
		if (expiresAt - REFRESH_MARGIN_MS <= now) return; // too short to be worth keeping
		for (const [k, v] of this.cache) {
			if (v.expiresAt <= now) this.cache.delete(k);
		}
		while (this.cache.size >= MAX_CACHED_CALLERS) {
			const oldest = this.cache.keys().next().value;
			if (oldest === undefined) break;
			this.cache.delete(oldest);
		}
		this.cache.set(key, { token: issued.token, expiresAt });
	}

	private refuse(key: string): void {
		const now = Date.now();
		for (const [k, until] of this.refused) {
			if (until <= now) this.refused.delete(k);
		}
		while (this.refused.size >= MAX_CACHED_CALLERS) {
			const oldest = this.refused.keys().next().value;
			if (oldest === undefined) break;
			this.refused.delete(oldest);
		}
		this.refused.set(key, now + REFUSED_BACKOFF_MS);
	}

	private back(ms: number, reason: string): void {
		this.unavailableUntil = Date.now() + ms;
		this.noteFallback(reason);
	}

	/** One debug line per process, however often the fallback is taken. */
	private noteFallback(reason: string): void {
		if (this.loggedFallback) return;
		this.loggedFallback = true;
		this.logger.debug(`Relay token not used (${reason}); sending the session with the relay marker instead.`);
	}
}

async function readIssued(response: Response): Promise<CachedToken | null> {
	let data: unknown;
	try {
		data = await response.json();
	} catch {
		return null;
	}
	if (!data || typeof data !== 'object') return null;
	const { token, expiresAt, expiresIn } = data as Record<string, unknown>;
	if (typeof token !== 'string' || !token.startsWith(RELAY_TOKEN_PREFIX)) return null;

	let expiry = typeof expiresAt === 'string' ? Date.parse(expiresAt) : Number.NaN;
	if (!Number.isFinite(expiry) && typeof expiresIn === 'number' && Number.isFinite(expiresIn)) {
		expiry = Date.now() + expiresIn * 1000;
	}
	if (!Number.isFinite(expiry)) return null;
	return { token, expiresAt: expiry };
}

function fingerprint(sessionJwt: string): string {
	return createHash('sha256').update(sessionJwt, 'utf8').digest('hex');
}
