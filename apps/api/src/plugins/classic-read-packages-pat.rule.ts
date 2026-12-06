import { BadRequestException, Logger } from '@nestjs/common';
import type { ReadPackagesTokenScopeService } from '../plugins-capabilities/oauth/read-packages-token-scope.service';

/** The GitHub plugin's classic GHCR pull PAT (`packages/plugins/github/src/github.plugin.ts`). */
export const CLASSIC_READ_PACKAGES_PAT_KEY = 'readPackagesPatClassic';

/** `PluginSettingsService`'s masked secret placeholder (stripped before a save). */
const MASKED_SECRET_PLACEHOLDER = '********';

const logger = new Logger('ClassicReadPackagesPatRule');

/**
 * Refuses a classic PAT for the GitHub plugin's `readPackagesPatClassic` that
 * GitHub reports with more than `read:packages` (`X-OAuth-Scopes` of
 * `GET /user`, through the shared {@link ReadPackagesTokenScopeService}, so the
 * deploys and this check share one cache).
 *
 * Works only ever pulls site images with that PAT, and a deploy puts it in the
 * website repository's `REGISTRY_PASSWORD` and in each site's image-pull
 * Secret, where anyone who can read that namespace's Secrets has it. Older
 * guidance asked for `repo`, `write:packages` and `delete:packages`; such a
 * token is refused here with a 400 saying which scopes to drop, and a deploy
 * skips one saved before (`DeployService.usableReadPackagesToken`).
 *
 * Every bag the write carries is judged (`settings`, `secretSettings`): a
 * masked placeholder (`••••` or `********`, an unchanged secret sent back), `null` (cleared)
 * and an empty value are not a new token and are not checked. A token GitHub
 * reports no scopes for (not a classic PAT) passes as before, and so does one
 * the check could not answer for (GitHub down, a token GitHub refuses): the
 * deploy-time check asks again. Nothing is sent anywhere for another plugin.
 */
export async function assertClassicReadPackagesPatScope(
    scopeService: ReadPackagesTokenScopeService | undefined,
    pluginId: string,
    ...bags: Array<Record<string, unknown> | null | undefined>
): Promise<void> {
    if (pluginId !== 'github' || !scopeService) return;
    const tokens = new Set<string>();
    for (const bag of bags) {
        const value =
            bag && typeof bag === 'object' ? bag[CLASSIC_READ_PACKAGES_PAT_KEY] : undefined;
        if (typeof value !== 'string') continue;
        const token = value.trim();
        if (token && !token.includes('••••') && token !== MASKED_SECRET_PLACEHOLDER) {
            tokens.add(token);
        }
    }
    for (const token of tokens) {
        const scope = await scopeService.check(token);
        if (scope.status === 'broader') {
            throw new BadRequestException({
                message: 'Invalid plugin settings',
                errors: [
                    `GitHub reports this classic PAT with more than read:packages (${scope.extraScopes.join(', ')}), ` +
                        'so it was not saved. Works only pulls site images with it, and it ends up in each ' +
                        "site's image-pull Secret: create a classic PAT with only the read:packages scope and " +
                        'paste that instead.',
                ],
            });
        }
        if (scope.status === 'unknown') {
            logger.warn(
                'Could not check the scopes of a classic read-packages PAT being saved; saved as before, ' +
                    'and each deploy checks it again',
            );
        }
    }
}
