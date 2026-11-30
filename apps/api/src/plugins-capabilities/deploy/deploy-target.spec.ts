import {
    resolveEffectiveDeploymentContext,
    type EffectiveDeploymentContextInput,
} from '@ever-works/agent/deployment-context';
import { createHash } from 'crypto';
import {
    CUSTOM_KUBECONFIG_TARGET,
    DEPLOY_TARGET_MAX_LENGTH,
    customClusterFingerprint,
    deployTargetOf,
    isCustomClusterTarget,
} from './deploy-target';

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

    describe("the member's own cluster: a fingerprint of the kubeconfig's server and context", () => {
        const kubeconfig = (opts: { server?: string; token?: string; current?: string } = {}) =>
            [
                'apiVersion: v1',
                'kind: Config',
                `current-context: ${opts.current ?? 'prod'}`,
                'clusters:',
                '  - name: prod-cluster',
                '    cluster:',
                `      server: ${opts.server ?? 'https://k8s.acme.example:6443'}`,
                '      certificate-authority-data: Q0VSVElGSUNBVEU=',
                '  - name: staging-cluster',
                '    cluster:',
                '      server: https://staging.acme.example:6443',
                'contexts:',
                '  - name: prod',
                '    context: { cluster: prod-cluster, user: deployer }',
                '  - name: staging',
                '    context: { cluster: staging-cluster, user: deployer }',
                'users:',
                '  - name: deployer',
                `    user: { token: ${opts.token ?? 'super-secret-token'} }`,
            ].join('\n');
        const customTarget = (kc: string, kubeContext?: string) =>
            targetOf({
                deployProvider: 'k8s',
                resolvedToken: kc,
                settings: {
                    clusterSource: 'custom-kubeconfig',
                    ...(kubeContext ? { kubeContext } : {}),
                },
            });

        it('is the first 12 hex of SHA-256(server, newline, context)', () => {
            const expected = createHash('sha256')
                .update('https://k8s.acme.example:6443\nprod')
                .digest('hex')
                .slice(0, 12);

            expect(customTarget(kubeconfig())).toBe(`k8s:custom-kubeconfig:${expected}`);
        });

        it('holds no credential and no host', () => {
            const target = customTarget(kubeconfig());

            expect(target).not.toContain('acme');
            expect(target).not.toContain('super-secret-token');
            expect(target).not.toContain('Q0VSVElGSUNBVEU');
            expect(target.length).toBeLessThanOrEqual(DEPLOY_TARGET_MAX_LENGTH);
        });

        it('changes with the cluster, not with the credential', () => {
            const first = customTarget(kubeconfig());

            expect(customTarget(kubeconfig({ server: 'https://other.example:6443' }))).not.toBe(
                first,
            );
            expect(customTarget(kubeconfig({ token: 'rotated-token' }))).toBe(first);
        });

        it('follows the context the deploy selects (kubeContext, else current-context)', () => {
            const prod = customTarget(kubeconfig());

            expect(customTarget(kubeconfig(), 'staging')).not.toBe(prod);
            expect(customTarget(kubeconfig({ current: 'staging' }))).toBe(
                customTarget(kubeconfig(), 'staging'),
            );
        });

        it('is not added for a platform-managed cluster', () => {
            expect(
                targetOf({
                    deployProvider: 'k8s',
                    resolvedToken: kubeconfig(),
                    settings: { clusterSource: 'k8s-works-shared' },
                }),
            ).toBe('k8s:k8s-works-shared');
        });

        it('has no fingerprint without a kubeconfig (a deploy refuses that before)', () => {
            expect(customClusterFingerprint('')).toBeNull();
            expect(customClusterFingerprint(undefined)).toBeNull();
        });

        it.each([
            ['an unparsable kubeconfig', 'clusters: [unclosed'],
            ['no current context', 'apiVersion: v1\nclusters: []'],
            ['a context that is not there', kubeconfig({ current: 'missing' })],
            [
                'a cluster without a server',
                'current-context: a\ncontexts:\n  - name: a\n    context: { cluster: c }\nclusters:\n  - name: c\n    cluster: {}',
            ],
        ])('is left out (an unknown cluster) for %s', (_name, kc) => {
            expect(customClusterFingerprint(kc)).toBeNull();
            expect(customTarget(kc)).toBe(CUSTOM_KUBECONFIG_TARGET);
        });

        it('never lets the YAML parser print a line of the kubeconfig (it may hold a credential)', () => {
            const emitWarning = jest
                .spyOn(process, 'emitWarning')
                .mockImplementation(() => undefined);
            const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
            try {
                const fingerprint = customClusterFingerprint(
                    kubeconfig({ token: '!secret SUPERSECRETTOKEN123' }),
                );

                expect(fingerprint).toMatch(/^[0-9a-f]{12}$/);
                expect(emitWarning).not.toHaveBeenCalled();
                expect(consoleWarn).not.toHaveBeenCalled();
            } finally {
                emitWarning.mockRestore();
                consoleWarn.mockRestore();
            }
        });

        it('reads a JSON kubeconfig, merge keys and numeric names as kubectl does', () => {
            const json = JSON.stringify({
                'current-context': 'prod',
                clusters: [
                    { name: 'prod-cluster', cluster: { server: 'https://k8s.acme.example:6443' } },
                ],
                contexts: [
                    { name: 'prod', context: { cluster: 'prod-cluster', user: 'deployer' } },
                ],
            });
            expect(customClusterFingerprint(json)).toBe(customClusterFingerprint(kubeconfig()));

            const merged = [
                'base: &base { server: https://k8s.acme.example:6443 }',
                'current-context: prod',
                'clusters:',
                '  - name: prod-cluster',
                '    cluster: { <<: *base }',
                'contexts:',
                '  - name: prod',
                '    context: { cluster: prod-cluster }',
            ].join('\n');
            expect(customClusterFingerprint(merged)).toBe(customClusterFingerprint(kubeconfig()));

            const numeric = [
                'current-context: 1',
                'clusters:',
                '  - name: 2',
                '    cluster: { server: https://k8s.acme.example:6443 }',
                'contexts:',
                '  - name: 1',
                '    context: { cluster: 2 }',
            ].join('\n');
            expect(customClusterFingerprint(numeric)).toMatch(/^[0-9a-f]{12}$/);
        });

        it('isCustomClusterTarget tells the member-cluster targets apart', () => {
            expect(isCustomClusterTarget(customTarget(kubeconfig()))).toBe(true);
            expect(isCustomClusterTarget(CUSTOM_KUBECONFIG_TARGET)).toBe(true);
            expect(isCustomClusterTarget('k8s:k8s-works-shared')).toBe(false);
            expect(isCustomClusterTarget('k8s:custom-kubeconfigX')).toBe(false);
            expect(isCustomClusterTarget(null)).toBe(false);
        });
    });

    it('fits the column', () => {
        const target = deployTargetOf('some-provider', 'p'.repeat(80), {
            settings: {},
            clusterSource: undefined,
            token: 'provider-token',
        });

        expect(target).toHaveLength(DEPLOY_TARGET_MAX_LENGTH);
    });
});
