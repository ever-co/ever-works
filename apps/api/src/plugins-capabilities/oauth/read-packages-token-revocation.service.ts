import { Injectable, Logger, Optional } from '@nestjs/common';
import { AuthAccountRepository } from '@ever-works/agent/database';
import {
    PluginRepository,
    PluginSecretEncService,
    UserPluginRepository,
    WorkPluginRepository,
} from '@ever-works/agent/plugins';

/** The only plugin with a read-packages Connect token (`readPackagesPat`). */
const GITHUB_PLUGIN_ID = 'github';
const READ_PACKAGES_TOKEN_KEY = 'readPackagesPat';
/** GitHub's REST host; the OAuth app that issued the token is a github.com app. */
const GITHUB_API_URL = 'https://api.github.com';
const REQUEST_TIMEOUT_MS = 5000;
/**
 * Personal access tokens (classic `ghp_`, fine-grained `github_pat_`): the
 * field also takes a pasted PAT, which no OAuth app can revoke.
 */
const PERSONAL_ACCESS_TOKEN_PREFIXES = ['ghp_', 'github_pat_'];

/** The operator switch of {@link ReadPackagesTokenRevocationService}. */
export const REVOKE_REPLACED_READ_PACKAGES_TOKEN_ENV = 'GITHUB_REVOKE_REPLACED_READ_PACKAGES_TOKEN';

/**
 * Operator switch: `GITHUB_REVOKE_REPLACED_READ_PACKAGES_TOKEN=true` (any case)
 * revokes, on GitHub, the read-packages token a member's Connect replaced.
 * Anything else, including unset, keeps it valid.
 *
 * Off by default: a deploy copies the token into each k8s site's image-pull
 * Secret and the website repository's `REGISTRY_*` secrets, and the old one
 * stays there until that site deploys again. Revoked at reconnect, the next
 * pull of a private image with it (a pod moved to another node, a restart of
 * an image not pinned to a digest) fails until that redeploy.
 */
export function revokeReplacedReadPackagesTokenEnabled(
    env: NodeJS.ProcessEnv = process.env,
): boolean {
    return (env[REVOKE_REPLACED_READ_PACKAGES_TOKEN_ENV] ?? '').trim().toLowerCase() === 'true';
}

/** The one HTTP call this needs; the real `fetch` satisfies it. */
export type TokenRevokeFetch = (
    url: string,
    init: {
        readonly method: string;
        readonly headers: Record<string, string>;
        readonly body: string;
        readonly redirect: 'manual';
        readonly signal?: AbortSignal;
    },
) => Promise<{ readonly status: number }>;

/**
 * What became of a replaced read-packages token:
 *
 * - `revoked`: GitHub revoked it (or no longer knew it: 404).
 * - `kept`: the switch is off ({@link revokeReplacedReadPackagesTokenEnabled},
 *   the default), so it stays valid on GitHub; logged at debug.
 * - `in-use`: another stored record holds the same token, so it was kept.
 * - `skipped`: nothing to revoke (no previous token, the same token, not the
 *   GitHub plugin, no OAuth app credentials, or a pasted personal access
 *   token, which no OAuth app can revoke).
 * - `failed`: the revoke (or the in-use check) did not succeed; logged, the
 *   token stays valid on GitHub.
 */
export type ReadPackagesTokenRevocation = 'revoked' | 'kept' | 'in-use' | 'skipped' | 'failed';

/**
 * Revokes the GitHub plugin's read-packages Connect token a member replaced,
 * when the operator turned that on
 * (`GITHUB_REVOKE_REPLACED_READ_PACKAGES_TOKEN=true`,
 * {@link revokeReplacedReadPackagesTokenEnabled}). Off, the default, nothing
 * is revoked: see the last paragraph for why.
 *
 * Clicking Connect again stores a new token as the member's `readPackagesPat`
 * (`OAuthService.handleReadPackagesOAuthCallback`), but GitHub keeps the old
 * one valid until it is revoked; a Connect token from before 2026-11-30 can
 * also write packages. So, after the new token is stored, the old one is
 * revoked with `DELETE /applications/{client_id}/token` (basic auth with the
 * OAuth app's client id and secret, body `{ access_token }`), which revokes
 * that one token and nothing else of the member's authorization.
 *
 * Only a token that was replaced: it was this member's own stored
 * `readPackagesPat` ({@link storedToken}) and differs from the new one. And
 * never one another stored record still holds ({@link isStillStored}): the
 * member's sign-in / connection accounts (an OAuth token GitHub handed out
 * twice), and any GitHub plugin record (platform, any member, any Work) that
 * has the same value, under any key.
 *
 * Best effort: nothing here throws, a failure is logged and the reconnect
 * stands. Logs carry the member id and GitHub's status, never the token.
 *
 * What is not a stored record: the website repositories' `REGISTRY_*` secrets
 * and the image-pull Secrets a deploy minted from the old token. A running
 * site keeps the image it pulled, but any new pull of a private image with
 * the old token (a pod moved to a node without the image, or restarted with
 * pull policy `Always` where the image is not pinned to a digest) fails until
 * that site's next deploy writes the new token.
 */
@Injectable()
export class ReadPackagesTokenRevocationService {
    private readonly logger = new Logger(ReadPackagesTokenRevocationService.name);

    /** Test seam; the real `fetch` otherwise. */
    protected fetchImpl: TokenRevokeFetch = (url, init) => fetch(url, init);

    constructor(
        private readonly authAccountRepository: AuthAccountRepository,
        private readonly pluginRepository: PluginRepository,
        private readonly userPluginRepository: UserPluginRepository,
        private readonly workPluginRepository: WorkPluginRepository,
        // C-08: secret settings are encrypted at rest when a key is set.
        @Optional() private readonly secretEnc?: PluginSecretEncService,
    ) {}

    /**
     * The read-packages token stored in this member's own GitHub plugin
     * record (the value a Connect would replace), or `''`. Read from that one
     * record, not the resolved settings, so a platform-level value is never
     * taken for the member's. `''` when it cannot be read (nothing is then
     * revoked).
     */
    async storedToken(userId: string, providerId: string): Promise<string> {
        if (providerId !== GITHUB_PLUGIN_ID) return '';
        try {
            const record = await this.userPluginRepository.findByUserAndPlugin(userId, providerId);
            const value = this.decrypt(record?.secretSettings)[READ_PACKAGES_TOKEN_KEY];
            return typeof value === 'string' ? value.trim() : '';
        } catch (error: unknown) {
            this.logger.warn(
                `Could not read the stored read-packages token of user ${userId}; a replaced one is not revoked: ${errorName(error)}`,
            );
            return '';
        }
    }

    /**
     * Revoke `oldToken` on GitHub once `newToken` has replaced it, if the
     * switch is on (`kept` otherwise). Call after the new token is stored.
     * Never throws.
     */
    async revokeReplaced(input: {
        readonly userId: string;
        readonly providerId: string;
        readonly oldToken: string;
        readonly newToken: string;
        readonly clientId?: string;
        readonly clientSecret?: string;
    }): Promise<ReadPackagesTokenRevocation> {
        const { userId, providerId, clientId, clientSecret } = input;
        const oldToken = String(input.oldToken ?? '').trim();
        const newToken = String(input.newToken ?? '').trim();
        if (providerId !== GITHUB_PLUGIN_ID || !oldToken || oldToken === newToken) {
            return 'skipped';
        }
        if (!revokeReplacedReadPackagesTokenEnabled()) {
            this.logger.debug(
                `Kept the replaced read-packages token of user ${userId} valid on GitHub: ` +
                    `${REVOKE_REPLACED_READ_PACKAGES_TOKEN_ENV} is not true (sites may still pull with it)`,
            );
            return 'kept';
        }
        if (PERSONAL_ACCESS_TOKEN_PREFIXES.some((prefix) => oldToken.startsWith(prefix))) {
            this.logger.log(
                `Not revoking the replaced read-packages token of user ${userId}: it is a pasted personal access ` +
                    'token, which only its owner can revoke on GitHub',
            );
            return 'skipped';
        }
        if (!clientId || !clientSecret) {
            this.logger.warn(
                `Not revoking the replaced read-packages token of user ${userId}: the GitHub OAuth app credentials are not configured`,
            );
            return 'skipped';
        }

        let stillStored: boolean;
        try {
            stillStored = await this.isStillStored(userId, oldToken);
        } catch (error: unknown) {
            this.logger.warn(
                `Not revoking the replaced read-packages token of user ${userId}: could not check whether another ` +
                    `record still holds it: ${errorName(error)}`,
            );
            return 'failed';
        }
        if (stillStored) {
            this.logger.log(
                `Kept the replaced read-packages token of user ${userId} valid on GitHub: another stored record still holds it`,
            );
            return 'in-use';
        }

        try {
            const response = await this.fetchImpl(
                `${GITHUB_API_URL}/applications/${encodeURIComponent(clientId)}/token`,
                {
                    method: 'DELETE',
                    headers: {
                        authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
                        accept: 'application/vnd.github+json',
                        'content-type': 'application/json',
                        'x-github-api-version': '2022-11-28',
                    },
                    body: JSON.stringify({ access_token: oldToken }),
                    redirect: 'manual',
                    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                },
            );
            if (response.status === 204) {
                this.logger.log(
                    `Revoked the replaced read-packages token of user ${userId} on GitHub`,
                );
                return 'revoked';
            }
            if (response.status === 404) {
                // Not a live token of this OAuth app: revoked or expired already,
                // or issued by another app.
                this.logger.log(
                    `GitHub reports the replaced read-packages token of user ${userId} as no live token of this ` +
                        'OAuth app (already revoked or expired); nothing to revoke',
                );
                return 'revoked';
            }
            this.logger.warn(
                `Could not revoke the replaced read-packages token of user ${userId}: GitHub answered ${response.status}`,
            );
            return 'failed';
        } catch (error: unknown) {
            this.logger.warn(
                `Could not revoke the replaced read-packages token of user ${userId}: ${errorName(error)}`,
            );
            return 'failed';
        }
    }

    /**
     * Whether a stored record other than the replaced value still holds this
     * token: one of the member's sign-in / connection accounts, or any GitHub
     * plugin record (platform, any member, any Work), under any key, secret
     * or not. Throws when a lookup fails (the caller then keeps the token).
     */
    private async isStillStored(userId: string, token: string): Promise<boolean> {
        const accounts = await this.authAccountRepository.findProviderAccountsByUserId(userId);
        if (
            accounts.some(
                (account) => account.accessToken === token || account.refreshToken === token,
            )
        ) {
            return true;
        }
        const [platform, members, works] = await Promise.all([
            this.pluginRepository.findByPluginId(GITHUB_PLUGIN_ID),
            this.userPluginRepository.findByPlugin(GITHUB_PLUGIN_ID),
            this.workPluginRepository.findByPlugin(GITHUB_PLUGIN_ID),
        ]);
        const records: Array<{
            settings?: Record<string, unknown> | null;
            secretSettings?: Record<string, unknown> | null;
        } | null> = [platform, ...members, ...works];
        return records.some(
            (record) =>
                !!record &&
                (holds(record.settings, token) ||
                    holds(this.decrypt(record.secretSettings), token)),
        );
    }

    private decrypt(record: Record<string, unknown> | null | undefined): Record<string, unknown> {
        if (!record) return {};
        return this.secretEnc ? this.secretEnc.decryptRecord(record) : { ...record };
    }
}

function holds(values: Record<string, unknown> | null | undefined, token: string): boolean {
    return (
        !!values &&
        Object.values(values).some((value) => typeof value === 'string' && value.trim() === token)
    );
}

/** An error's class name only: a message could quote a request detail. */
function errorName(error: unknown): string {
    return error instanceof Error ? error.name : 'request failed';
}
