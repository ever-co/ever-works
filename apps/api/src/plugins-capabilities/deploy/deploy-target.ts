import {
    CLOUDFLARE_DEPLOY_PROVIDER_ID,
    type EffectiveDeploymentContext,
} from '@ever-works/agent/deployment-context';

/** `work_deployments.deployTarget` is a `varchar(64)`. */
export const DEPLOY_TARGET_MAX_LENGTH = 64;

const EVER_WORKS_DEPLOY_PROVIDER_ID = 'ever-works';

/**
 * Where a website deploy goes, as `work_deployments.deployTarget` records it:
 * the deployment plugin's id, plus the place inside that provider when the
 * provider has more than one.
 *
 * | Deploy | Target |
 * | --- | --- |
 * | the managed `ever-works` provider (the platform's cluster) | `k8s:ever-works` |
 * | `k8s` on the internal cluster | `k8s:k8s-works` |
 * | `k8s` on the shared customer cluster | `k8s:k8s-works-shared` |
 * | `k8s` on the member's own cluster (pasted kubeconfig) | `k8s:custom-kubeconfig` |
 * | Cloudflare with the platform's account | `cloudflare:platform` |
 * | Cloudflare with the member's own account | `cloudflare:own` |
 * | any other provider (Vercel, ...) | the plugin id, e.g. `vercel` |
 *
 * The provider part always equals the row's `provider` column. The string is
 * compared, never parsed, so a provider may add a place later; a changed
 * string reads as a target change once (the site's next rebuild waits for
 * the member's next deploy). It never holds a credential, a host or a URL.
 * Two custom clusters (one kubeconfig replaced by another) share
 * `k8s:custom-kubeconfig`: this does not tell them apart.
 *
 * `context` is the one the deploy resolved
 * (`resolveEffectiveDeploymentContext`), so the target is the cluster source
 * the deploy actually used, after the managed alias and the default
 * (`custom-kubeconfig`) are applied.
 */
export function deployTargetOf(
    deployProvider: string | null | undefined,
    pluginId: string,
    context: Pick<EffectiveDeploymentContext, 'clusterSource' | 'settings'>,
): string {
    let place: string | undefined;
    if (deployProvider === EVER_WORKS_DEPLOY_PROVIDER_ID) {
        place = EVER_WORKS_DEPLOY_PROVIDER_ID;
    } else if (context.clusterSource) {
        place = context.clusterSource;
    } else if (
        pluginId === CLOUDFLARE_DEPLOY_PROVIDER_ID &&
        typeof context.settings?.platformManaged === 'boolean'
    ) {
        place = context.settings.platformManaged ? 'platform' : 'own';
    }
    const target = place ? `${pluginId}:${place}` : pluginId;
    return target.slice(0, DEPLOY_TARGET_MAX_LENGTH);
}
