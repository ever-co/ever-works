import {
    resolveEffectiveDeploymentContext,
    type EffectiveDeploymentContextInput,
} from '@ever-works/agent/deployment-context';
import { DEPLOY_TARGET_MAX_LENGTH, deployTargetOf } from './deploy-target';

/**
 * `deployTargetOf` reads the context `resolveEffectiveDeploymentContext`
 * produced (the real resolver here), so the cluster source it records is the
 * one the deploy used: aliases, the legacy name and the default applied.
 */
describe('deployTargetOf', () => {
    const resolved = (overrides: Partial<EffectiveDeploymentContextInput>) =>
        resolveEffectiveDeploymentContext({
            resolvedToken: 'member-kubeconfig',
            settings: {},
            websiteOwner: 'acme',
            workId: 'work-1',
            workSlug: 'my-site',
            ownerUserId: 'user-1',
            env: {
                EVER_WORKS_K8S_WORKS_KUBECONFIG: 'internal-kubeconfig',
                EVER_WORKS_K8S_WORKS_SHARED_KUBECONFIG: 'shared-kubeconfig',
            },
            ...overrides,
        });
    const targetOf = (overrides: Partial<EffectiveDeploymentContextInput>) =>
        deployTargetOf(
            overrides.deployProvider,
            overrides.pluginId ?? 'k8s',
            resolved({ pluginId: 'k8s', ...overrides }),
        );

    it.each([
        ['the managed ever-works provider', { deployProvider: 'ever-works' }, 'k8s:ever-works'],
        [
            'the managed alias whatever cluster source is saved',
            { deployProvider: 'ever-works', settings: { clusterSource: 'custom-kubeconfig' } },
            'k8s:ever-works',
        ],
        [
            'the internal cluster',
            {
                deployProvider: 'k8s',
                websiteOwner: 'ever-works',
                isPlatformAdmin: true,
                settings: { clusterSource: 'k8s-works' },
            },
            'k8s:k8s-works',
        ],
        [
            'the legacy k8s-gauzy name (read as k8s-works)',
            {
                deployProvider: 'k8s',
                websiteOwner: 'ever-works',
                isPlatformAdmin: true,
                settings: { clusterSource: 'k8s-gauzy' },
            },
            'k8s:k8s-works',
        ],
        [
            'the shared customer cluster',
            { deployProvider: 'k8s', settings: { clusterSource: 'k8s-works-shared' } },
            'k8s:k8s-works-shared',
        ],
        [
            "the member's own cluster",
            { deployProvider: 'k8s', settings: { clusterSource: 'custom-kubeconfig' } },
            'k8s:custom-kubeconfig',
        ],
        [
            'no cluster source saved (the default)',
            { deployProvider: 'k8s' },
            'k8s:custom-kubeconfig',
        ],
    ])('%s → %s', (_name, overrides, expected) => {
        expect(targetOf(overrides as Partial<EffectiveDeploymentContextInput>)).toBe(expected);
    });

    it.each([
        ['the member’s own account', 'ever-works', {}, 'cloudflare:own'],
        ['the platform account', 'ever-works', { apiToken: 'env' }, 'cloudflare:platform'],
    ])('Cloudflare on %s → %s', (_name, websiteOwner, settingSources, expected) => {
        const context = resolveEffectiveDeploymentContext({
            deployProvider: 'cloudflare',
            pluginId: 'cloudflare',
            resolvedToken: 'cf-token',
            settings: {},
            settingSources: settingSources as EffectiveDeploymentContextInput['settingSources'],
            websiteOwner,
            workId: 'work-1',
            env: {},
        });

        expect(deployTargetOf('cloudflare', 'cloudflare', context)).toBe(expected);
    });

    it('a provider with one place is its plugin id', () => {
        const context = resolveEffectiveDeploymentContext({
            deployProvider: 'vercel',
            pluginId: 'vercel',
            resolvedToken: 'vercel-token',
            settings: { teamId: 'team-1' },
            websiteOwner: 'acme',
            workId: 'work-1',
        });

        expect(deployTargetOf('vercel', 'vercel', context)).toBe('vercel');
    });

    it('never holds a credential: the kubeconfig is not in it', () => {
        const target = targetOf({
            deployProvider: 'k8s',
            resolvedToken: 'apiVersion: v1\nclusters: [secret-server]',
        });

        expect(target).toBe('k8s:custom-kubeconfig');
    });

    it('fits the column', () => {
        const target = deployTargetOf('some-provider', 'p'.repeat(80), {
            settings: {},
            clusterSource: undefined,
        });

        expect(target).toHaveLength(DEPLOY_TARGET_MAX_LENGTH);
    });
});
