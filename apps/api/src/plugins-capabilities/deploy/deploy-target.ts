import { createHash, createHmac } from 'crypto';
import { parse as parseYaml } from 'yaml';
import {
    CLOUDFLARE_DEPLOY_PROVIDER_ID,
    type EffectiveDeploymentContext,
} from '@ever-works/agent/deployment-context';
import { config } from '../../config/constants';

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
/** Hex characters of the (keyed) cluster fingerprint kept in the target. */
const CLUSTER_FINGERPRINT_LENGTH = 16;
/**
 * Hex characters of the unkeyed fingerprint rows written from 2026-11-30 until
 * fingerprints were keyed carry ({@link legacyCustomClusterFingerprint}). The
 * lengths differ, so a keyed fingerprint never equals a legacy one.
 */
const LEGACY_CLUSTER_FINGERPRINT_LENGTH = 12;
/** Domain separation: no other signer derives this key from the same secret. */
const CLUSTER_FINGERPRINT_KEY_LABEL = 'ever-works:deploy-target:cluster-fingerprint:v1';

type DeployTargetContext = Pick<
    EffectiveDeploymentContext,
    'clusterSource' | 'settings' | 'token' | 'lookupContext'
>;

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
 * name, under a keyed hash), so a switch from one kubeconfig to another reads
 * as a target change. A kubeconfig that gives none (unparsable, no server for
 * the context), and every row written before fingerprints, has the bare
 * {@link CUSTOM_KUBECONFIG_TARGET}: an unknown cluster. A row written before
 * fingerprints were keyed carries the unkeyed one; compare with
 * {@link isSameDeployTarget}, which still accepts it.
 *
 * `context` is the one the deploy resolved
 * (`resolveEffectiveDeploymentContext`), so the target is the cluster source
 * the deploy actually used, after the managed alias and the default
 * (`custom-kubeconfig`) are applied.
 */
export function deployTargetOf(
    deployProvider: string | null | undefined,
    pluginId: string,
    context: DeployTargetContext,
): string {
    return targetWith(deployProvider, pluginId, context, customClusterFingerprint);
}

/**
 * The target a deploy recorded for the same place before cluster fingerprints
 * were keyed: `k8s:custom-kubeconfig:<12 hex>` ({@link legacyCustomClusterFingerprint}),
 * or `null` when the deploy does not go to a member's own cluster with a
 * fingerprint (every other target was written the same way then).
 *
 * Only for reading rows written before: a deploy records {@link deployTargetOf}.
 */
export function legacyDeployTargetOf(
    deployProvider: string | null | undefined,
    pluginId: string,
    context: DeployTargetContext,
): string | null {
    if (
        deployProvider === EVER_WORKS_DEPLOY_PROVIDER_ID ||
        context.clusterSource !== CUSTOM_KUBECONFIG_SOURCE
    ) {
        return null;
    }
    const legacy = targetWith(deployProvider, pluginId, context, legacyCustomClusterFingerprint);
    return isCustomClusterTarget(legacy) && legacy !== CUSTOM_KUBECONFIG_TARGET ? legacy : null;
}

/**
 * Whether a recorded `deployTarget` names the place a deploy goes now: equal to
 * its target, or, for a row written before cluster fingerprints were keyed,
 * equal to the target that deploy would have recorded then (`legacyTarget`,
 * {@link legacyDeployTargetOf}). So a member's site already live on their own
 * cluster still matches after the change; its next deploy records the keyed
 * fingerprint.
 */
export function isSameDeployTarget(
    recorded: string,
    next: { readonly target: string; readonly legacyTarget?: string | null },
): boolean {
    return recorded === next.target || (!!next.legacyTarget && recorded === next.legacyTarget);
}

function targetWith(
    deployProvider: string | null | undefined,
    pluginId: string,
    context: DeployTargetContext,
    fingerprintOf: (
        kubeconfig: string | null | undefined,
        kubeContext?: string | null,
    ) => string | null,
): string {
    let place: string | undefined;
    if (deployProvider === EVER_WORKS_DEPLOY_PROVIDER_ID) {
        place = EVER_WORKS_DEPLOY_PROVIDER_ID;
    } else if (context.clusterSource === CUSTOM_KUBECONFIG_SOURCE) {
        const fingerprint = fingerprintOf(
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
 * HMAC-SHA-256(`<server URL>` + newline + `<context name>`), for the context
 * the deploy uses (`kubeContext`, else the kubeconfig's `current-context`).
 *
 * Only those two strings are read; no credential (token, certificate, key,
 * password, exec command) goes into it, and the server URL itself is never
 * stored. `null` when the kubeconfig cannot be read or names no server for
 * that context, or when there is no key.
 *
 * Keyed ({@link clusterFingerprintKey}, from the API's `AUTH_SECRET`): the
 * unkeyed hash written before (2026-11-30, {@link legacyCustomClusterFingerprint})
 * let anyone who can read a Work's deployments confirm a guessed server and
 * context (`https://127.0.0.1:6443` / `kind-kind`) offline. Without the key no
 * guess can be checked. Changing `AUTH_SECRET` changes every fingerprint: each
 * site on a member's own cluster then waits for its next deploy before its
 * data is rebuilt again (`SiteRebuildService`, `target-changed`), once.
 *
 * @param key - tests only; the key derived from `AUTH_SECRET` otherwise.
 */
export function customClusterFingerprint(
    kubeconfig: string | null | undefined,
    kubeContext?: string | null,
    key: Buffer | null = clusterFingerprintKey(),
): string | null {
    if (!key) return null;
    const cluster = clusterOf(kubeconfig, kubeContext);
    if (!cluster) return null;
    return createHmac('sha256', key)
        .update(`${cluster.server}\n${cluster.contextName}`)
        .digest('hex')
        .slice(0, CLUSTER_FINGERPRINT_LENGTH);
}

/**
 * The unkeyed fingerprint deploys recorded from 2026-11-30 until fingerprints
 * were keyed: the first {@link LEGACY_CLUSTER_FINGERPRINT_LENGTH} hex
 * characters of SHA-256(`<server URL>` + newline + `<context name>`). Only to
 * recognise those rows ({@link legacyDeployTargetOf}); never written again.
 */
export function legacyCustomClusterFingerprint(
    kubeconfig: string | null | undefined,
    kubeContext?: string | null,
): string | null {
    const cluster = clusterOf(kubeconfig, kubeContext);
    if (!cluster) return null;
    return createHash('sha256')
        .update(`${cluster.server}\n${cluster.contextName}`)
        .digest('hex')
        .slice(0, LEGACY_CLUSTER_FINGERPRINT_LENGTH);
}

/**
 * The key of {@link customClusterFingerprint}: HMAC-SHA-256 of a fixed label
 * under the API's `AUTH_SECRET` (`config.auth.secret()`, which the API
 * requires at boot), so it needs no setting of its own and no other use of
 * that secret can produce it. `null` when the secret is missing or too short
 * (tests, a misconfigured dev API): a fingerprint is then left out, never
 * written unkeyed.
 */
export function clusterFingerprintKey(): Buffer | null {
    let secret: string;
    try {
        secret = config.auth.secret();
    } catch {
        return null;
    }
    return createHmac('sha256', secret).update(CLUSTER_FINGERPRINT_KEY_LABEL).digest();
}

/** The server URL and context name a kubeconfig's selected context points at. */
function clusterOf(
    kubeconfig: string | null | undefined,
    kubeContext?: string | null,
): { server: string; contextName: string } | null {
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
    return { server: server.trim(), contextName };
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
