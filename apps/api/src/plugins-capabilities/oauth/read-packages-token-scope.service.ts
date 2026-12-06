import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';

/**
 * The scopes the GitHub plugin's read-packages "Connect" flow asks for: pull
 * only. Its token (`readPackagesPat`) is only ever used to PULL a site image:
 * the `REGISTRY_GHCR_READ_TOKEN` repository secret, which a website template's
 * deploy workflow that reads it puts in the site's image-pull Secret, and the
 * server-side k8s deploy's pull Secret.
 * Both end up readable by anyone who can read Secrets in the site's namespace,
 * so the token must not be able to publish or overwrite the member's packages.
 * Nothing pushes with it: every GHCR push (website templates, App Works builds)
 * logs in with the workflow's own `GITHUB_TOKEN`.
 *
 * It asked for `write:packages` too before (changed 2026-11-30). GitHub keeps
 * a token's scopes for its lifetime, so a member who connected before keeps a
 * write-capable token until they click "Connect" again, which stores a new
 * `read:packages`-only token in its place. Until then deploys skip the old
 * token ({@link ReadPackagesTokenScopeService}, `DeployService.usableReadPackagesToken`)
 * and the plugin settings ask the member to connect again.
 */
export const READ_PACKAGES_OAUTH_SCOPES = ['read:packages'] as const;

/**
 * The scopes in a token's granted-scope list (GitHub: comma separated) that
 * are not in {@link READ_PACKAGES_OAUTH_SCOPES}. Empty when nothing is
 * reported. A name that is not a plain scope id is reported as `unknown`, so
 * nothing the response carries is logged or shown verbatim.
 */
export function scopesBeyondReadPackages(granted: string | undefined): string[] {
    const allowed: readonly string[] = READ_PACKAGES_OAUTH_SCOPES;
    const extra = (granted ?? '')
        .split(/[\s,]+/)
        .filter((scope) => scope.length > 0 && !allowed.includes(scope))
        .map((scope) => (/^[a-z0-9:_-]{1,64}$/i.test(scope) ? scope : 'unknown'));
    return [...new Set(extra)];
}

/**
 * What GitHub says about a stored GHCR pull token (the GitHub plugin's
 * `readPackagesPat`, or its classic PAT `readPackagesPatClassic`):
 *
 * - `within`: GitHub reports its scopes and none goes beyond `read:packages`.
 * - `broader`: GitHub reports more than `read:packages` (`extraScopes`): a
 *   token from the Connect flow before it asked for `read:packages` only
 *   (2026-11-30) also carries `write:packages`; a classic PAT made with the
 *   older guidance carries `repo`, `write:packages`, `delete:packages`.
 * - `not-reported`: GitHub reports no scopes for it (a fine-grained PAT).
 * - `unknown`: the check itself failed (network, rate limit, a token GitHub
 *   no longer accepts, ...).
 */
export type ReadPackagesTokenScopeStatus = 'within' | 'broader' | 'not-reported' | 'unknown';

export interface ReadPackagesTokenScope {
    readonly status: ReadPackagesTokenScopeStatus;
    /** The scopes beyond `read:packages`, as scope ids only; empty unless `broader`. */
    readonly extraScopes: readonly string[];
}

/** The one HTTP call this needs; the real `fetch` satisfies it. */
export type ScopeCheckFetch = (
    url: string,
    init: {
        readonly method: string;
        readonly headers: Record<string, string>;
        readonly redirect: 'manual';
        readonly signal?: AbortSignal;
    },
) => Promise<{ readonly status: number; readonly headers: { get(name: string): string | null } }>;

/** GitHub's REST host; the token goes nowhere else. GHCR is github.com only. */
const GITHUB_USER_URL = 'https://api.github.com/user';
/** A token's scopes only change when its owner edits a classic PAT, so an hour is fresh enough. */
const CACHE_TTL_MS = 60 * 60 * 1000;
/** A failed check is remembered briefly, so a batch of deploys does not wait on GitHub once per Work. */
const FAILED_CHECK_TTL_MS = 60 * 1000;
const CACHE_MAX_ENTRIES = 500;
const REQUEST_TIMEOUT_MS = 5000;

/**
 * Asks GitHub which scopes a stored read-packages token carries, the way the
 * Connect callback reads them (`scopesBeyondReadPackages`), but for a token
 * already stored: `GET /user` and its `X-OAuth-Scopes` header. Only the
 * headers are read, never the body.
 *
 * Definite answers are cached per token for an hour, keyed by the token's
 * SHA-256 (the token itself is never kept, logged or returned); a failed check
 * for a minute only, so a later deploy asks again. Checks of the same token at
 * the same time share one request. Never throws.
 *
 * One instance for the API (`ReadPackagesTokenScopeModule`), so the plugin
 * settings, the save of a classic PAT (`assertClassicReadPackagesPatScope`)
 * and the deploys share the cache.
 */
@Injectable()
export class ReadPackagesTokenScopeService {
    private readonly logger = new Logger(ReadPackagesTokenScopeService.name);
    private readonly cache = new Map<string, { scope: ReadPackagesTokenScope; at: number }>();
    private readonly inFlight = new Map<string, Promise<ReadPackagesTokenScope>>();

    /** Test seam; the real `fetch` otherwise. */
    protected fetchImpl: ScopeCheckFetch = (url, init) => fetch(url, init);
    /** Test seam for the cache clock. */
    protected now: () => number = () => Date.now();

    async check(token: string): Promise<ReadPackagesTokenScope> {
        const key = createHash('sha256').update(token).digest('hex');
        const cached = this.cache.get(key);
        if (cached) {
            const ttl = cached.scope.status === 'unknown' ? FAILED_CHECK_TTL_MS : CACHE_TTL_MS;
            if (this.now() - cached.at < ttl) return cached.scope;
            this.cache.delete(key);
        }
        const pending = this.inFlight.get(key);
        if (pending) return pending;

        const request = this.ask(token).then((scope) => {
            if (this.cache.size >= CACHE_MAX_ENTRIES) {
                // Oldest first: a Map iterates in insertion order.
                const oldest = this.cache.keys().next().value;
                if (oldest !== undefined) this.cache.delete(oldest);
            }
            this.cache.set(key, { scope, at: this.now() });
            return scope;
        });
        this.inFlight.set(key, request);
        try {
            return await request;
        } finally {
            this.inFlight.delete(key);
        }
    }

    private async ask(token: string): Promise<ReadPackagesTokenScope> {
        try {
            const response = await this.fetchImpl(GITHUB_USER_URL, {
                method: 'GET',
                headers: {
                    authorization: `Bearer ${token}`,
                    accept: 'application/vnd.github+json',
                    'x-github-api-version': '2022-11-28',
                },
                redirect: 'manual',
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
            if (response.status !== 200) {
                this.logger.warn(
                    `Could not check a read-packages token's scopes: GitHub answered ${response.status}`,
                );
                return { status: 'unknown', extraScopes: [] };
            }
            const reported = response.headers.get('x-oauth-scopes');
            if (reported === null) return { status: 'not-reported', extraScopes: [] };
            const extraScopes = scopesBeyondReadPackages(reported);
            return extraScopes.length > 0
                ? { status: 'broader', extraScopes }
                : { status: 'within', extraScopes: [] };
        } catch (error: unknown) {
            this.logger.warn(
                `Could not check a read-packages token's scopes: ${
                    error instanceof Error ? error.name : 'request failed'
                }`,
            );
            return { status: 'unknown', extraScopes: [] };
        }
    }
}
