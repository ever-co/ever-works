import { createHash } from 'crypto';
import { parse as parseYaml } from 'yaml';
import {
    CLOUDFLARE_DEPLOY_PROVIDER_ID,
    type EffectiveDeploymentContext,
} from '@ever-works/agent/deployment-context';

/** `work_deployments.deployTarget` is a `varchar(64)`. */
export const DEPLOY_TARGET_MAX_LENGTH = 64;

const EVER_WORKS_DEPLOY_PROVIDER_ID = 'ever-works';
const CUSTOM_KUBECONFIG_SOURCE = 'custom-kubeconfig';

/**
 * The target of a deploy to the member's own cluster when its kubeconfig
 * gave no fingerprint, and of every such row written before fingerprints
 * (2026-11-30): which cluster it went to is not known.
 */
export const CUSTOM_KUBECONFIG_TARGET = `k8s:${CUSTOM_KUBECONFIG_SOURCE}`;
/** Hex characters of the cluster fingerprint kept in the target. */
const CLUSTER_FINGERPRINT_LENGTH = 12;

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
 * | `k8s` on the member's own cluster (pasted kubeconfig) | `k8s:custom-kubeconfig:<fingerprint>` |
 * | Cloudflare with the platform's account | `cloudflare:platform` |
 * | Cloudflare with the member's own account | `cloudflare:own` |
 * | any other provider (Vercel, ...) | the plugin id, e.g. `vercel` |
 *
 * The provider part always equals the row's `provider` column. The string is
 * compared, never parsed, so a provider may add a place later; a changed
 * string reads as a target change once (the site's next rebuild waits for
 * the member's next deploy). It never holds a credential, a host or a URL.
 *
 * The member's own cluster carries a fingerprint
 * ({@link customClusterFingerprint}: the cluster's server URL and the context
 * name, hashed), so a switch from one kubeconfig to another reads as a target
 * change. A kubeconfig that gives none (unparsable, no server for the
 * context), and every row written before fingerprints, has the bare
 * {@link CUSTOM_KUBECONFIG_TARGET}: an unknown cluster.
 *
 * `context` is the one the deploy resolved
 * (`resolveEffectiveDeploymentContext`), so the target is the cluster source
 * the deploy actually used, after the managed alias and the default
 * (`custom-kubeconfig`) are applied.
 */
export function deployTargetOf(
    deployProvider: string | null | undefined,
    pluginId: string,
    context: Pick<
        EffectiveDeploymentContext,
        'clusterSource' | 'settings' | 'token' | 'lookupContext'
    >,
): string {
    let place: string | undefined;
    if (deployProvider === EVER_WORKS_DEPLOY_PROVIDER_ID) {
        place = EVER_WORKS_DEPLOY_PROVIDER_ID;
    } else if (context.clusterSource === CUSTOM_KUBECONFIG_SOURCE) {
        const fingerprint = customClusterFingerprint(
            context.token,
            context.lookupContext?.kubeContextOverride,
        );
        place = fingerprint
            ? `${CUSTOM_KUBECONFIG_SOURCE}:${fingerprint}`
            : CUSTOM_KUBECONFIG_SOURCE;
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

/**
 * Whether a recorded target says which of the member's clusters a deploy went
 * to: `false` for the bare {@link CUSTOM_KUBECONFIG_TARGET}.
 */
export function isCustomClusterTarget(target: string | null | undefined): boolean {
    return (
        typeof target === 'string' &&
        (target === CUSTOM_KUBECONFIG_TARGET || target.startsWith(`${CUSTOM_KUBECONFIG_TARGET}:`))
    );
}

/**
 * A short, non-secret name for the cluster a member's kubeconfig points at:
 * the first {@link CLUSTER_FINGERPRINT_LENGTH} hex characters of
 * SHA-256(`<server URL>` + newline + `<context name>`), for the context the
 * deploy uses (`kubeContext`, else the kubeconfig's `current-context`).
 *
 * Only those two strings are read; no credential (token, certificate, key,
 * password, exec command) goes into it, and the server URL itself is never
 * stored. `null` when the kubeconfig cannot be read or names no server for
 * that context.
 */
export function customClusterFingerprint(
    kubeconfig: string | null | undefined,
    kubeContext?: string | null,
): string | null {
    if (typeof kubeconfig !== 'string' || !kubeconfig.trim()) return null;
    let doc: unknown;
    try {
        // Silent: the parser's warnings quote the source line, which may
        // hold a credential. `merge`: kubectl reads `<<` merge keys too.
        doc = parseYaml(kubeconfig, { logLevel: 'silent', prettyErrors: false, merge: true });
    } catch {
        return null;
    }
    if (!isRecord(doc)) return null;
    const current = doc['current-context'];
    const contextName =
        (typeof kubeContext === 'string' && kubeContext.trim()) ||
        (typeof current === 'string' || typeof current === 'number' ? String(current).trim() : '');
    if (!contextName) return null;
    const contextEntry = namedEntry(doc.contexts, contextName);
    const clusterName = isRecord(contextEntry?.context) ? contextEntry.context.cluster : undefined;
    if (
        (typeof clusterName !== 'string' && typeof clusterName !== 'number') ||
        clusterName === ''
    ) {
        return null;
    }
    const clusterEntry = namedEntry(doc.clusters, String(clusterName));
    const server = isRecord(clusterEntry?.cluster) ? clusterEntry.cluster.server : undefined;
    if (typeof server !== 'string' || !server.trim()) return null;
    return createHash('sha256')
        .update(`${server.trim()}\n${contextName}`)
        .digest('hex')
        .slice(0, CLUSTER_FINGERPRINT_LENGTH);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The kubeconfig list entry (`contexts`, `clusters`) with this `name`. */
function namedEntry(list: unknown, name: string): Record<string, unknown> | undefined {
    if (!Array.isArray(list)) return undefined;
    return list.find(
        (entry): entry is Record<string, unknown> =>
            isRecord(entry) &&
            (typeof entry.name === 'string' || typeof entry.name === 'number') &&
            String(entry.name) === name,
    );
}
