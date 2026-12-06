jest.mock('@ever-works/agent/database', () => ({
    WorkRepository: class {},
    WorkCustomDomainRepository: class {},
}));
jest.mock('@ever-works/agent/entities', () => ({
    Work: class {},
    User: class {},
    DeploymentEnvironment: { PRODUCTION: 'production', PREVIEW: 'preview' },
    DeploymentTriggerSource: {
        MANUAL: 'manual',
        SCHEDULED: 'scheduled',
    },
}));
jest.mock('@ever-works/agent/plugins', () => ({ PluginRegistryService: class {} }));
jest.mock('@ever-works/agent/services', () => ({
    PlatformSyncSecretService: class {},
    ZeroFrictionFunnelService: class {},
}));
jest.mock('@ever-works/agent/facades', () => ({
    DeployFacadeService: class {},
    GitFacadeService: class {},
}));
jest.mock('@ever-works/agent/generators', () => ({
    isWebTemplate: (t?: { id?: string; repo?: string }) =>
        t?.id === 'web' || t?.repo === 'web-template',
    WebsiteUpdateService: class {},
    getWebsiteTemplateBranch: () => 'main',
    getWebsiteTemplateConfig: () => ({ branch: 'main' }),
}));
jest.mock('@ever-works/agent/events', () => ({
    DeploymentDispatchedEvent: class {
        static EVENT_NAME = 'deployment.dispatched';
        constructor(public readonly payload: unknown) {}
    },
}));

import { createHash } from 'crypto';
import { DeployService } from './deploy.service';
import { customClusterFingerprint } from './deploy-target';

/** The platform pull-token variables these specs set; restored one by one, never by replacing `process.env`. */
const PULL_TOKEN_ENV = [
    'EVER_WORKS_CUSTOMERS_GHCR_PULL_TOKEN',
    'EVER_WORKS_CUSTOMERS_GITHUB_PAT',
    'EVER_WORKS_CUSTOMERS_GITHUB_PAT_CLASSIC',
] as const;

/** Records these variables now; the returned function puts each back (or removes it again). */
function snapshotEnv(keys: readonly string[]): () => void {
    const saved = keys.map((key) => [key, process.env[key]] as const);
    return () => {
        for (const [key, value] of saved) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    };
}

/**
 * Tests focused on the capability-driven contract changes:
 *
 *  - DeployService now calls `plugin.getWorkflowFilenames()` instead of
 *    using a hardcoded list, so each plugin owns its own dispatch surface.
 *  - DeployService now calls `plugin.getDeploymentSecrets(settings)` after
 *    pushing the standard secrets, so plugins (k8s especially) can
 *    contribute extra GitHub Actions secrets without touching this service.
 *
 * The non-network methods (`setActionSecret`, `setActionVariable`,
 * `dispatchWorkflow`, `getRepositoryPublicKey`, `enableDeploymentWorkflows`)
 * are stubbed via the `pluginRegistry` mock so we never touch a real GitHub.
 */
/**
 * EW — server-side deploy for platform-managed cluster tiers.
 *
 * The GitHub Actions deploy path cannot reach a platform-managed cluster
 * (ARC runner pods have no egress to the cluster APIs; customer repos run on
 * GitHub-hosted runners that can never reach a private RFC1918 endpoint), so
 * DeployService now applies manifests server-side via
 * KubernetesPlugin.deploy() when the work targets `k8s-works` /
 * `k8s-works-shared` — and, critically, STOPS writing the platform
 * kubeconfig to the website repo, honouring the documented contract for the
 * customer default: "No cluster credentials to manage; the platform runs it
 * for you." `custom-kubeconfig` (bring-your-own cluster, incl. forks) keeps
 * the workflow-dispatch path byte-identical.
 *
 * The DI harness below is the one from deploy.service.spec.ts, copied
 * verbatim so constructor-arg order can never drift between the two files.
 */
describe('DeployService — server-side deploy for managed cluster tiers', () => {
    const buildService = (overrides: {
        plugin: Record<string, unknown>;
        token?: string;
        settings?: Record<string, unknown>;
        settingSources?: Record<string, string>;
        deployProvider?: string;
        /** Owner returned by `work.getRepoOwner('website')`. Defaults to
         *  the customer-owned org `'acme'` so most tests run on the
         *  permissive EW-616 cell. Tests that exercise the platform-owned
         *  orgs override this. */
        websiteOwner?: string;
        /** Settings returned by deployFacade.getOtherPluginSettings('github', ...).
         *  Defaults to an empty object (no PAT saved). Tests for the GHCR PAT
         *  flow override this with `{ readPackagesPat: '...' }`. */
        githubPluginSettings?: Record<string, unknown>;
        /** EW-120 dual-mode Activity Feed sync. Defaults to `push` to keep
         *  pre-dual-mode tests behaving as before. */
        activitySyncMode?: 'pull' | 'push' | 'disabled';
        githubPluginOverrides?: Record<string, unknown>;
        /** Work's public `website` URL — drives the per-Work k8s Ingress host. */
        website?: string;
        /** Whether the Work owner is a platform admin — gates `k8s-works`. */
        isPlatformAdmin?: boolean;
        /** Site git-token broker double (`siteEnvFor`). Absent = not wired. */
        siteGitTokenService?: { siteEnvFor: jest.Mock };
        /** Read-packages token scope check double. Absent = not checked. */
        readPackagesTokenScope?: { check: jest.Mock };
    }) => {
        const websiteOwner = overrides.websiteOwner ?? 'acme';
        const work = {
            id: 'work-1',
            slug: 'my-site',
            website: overrides.website,
            deployProvider: overrides.deployProvider ?? 'k8s',
            gitProvider: 'github',
            websiteTemplateId: 'directory-web-template',
            activitySyncMode: overrides.activitySyncMode ?? 'push',
            user: { id: 'user-1', isPlatformAdmin: overrides.isPlatformAdmin ?? false },
            getRepoOwner: () => websiteOwner,
            getDataRepo: () => `${websiteOwner}/data`,
            getWebsiteRepo: () => `${websiteOwner}-site`,
            resolveCommitter: () => ({ name: 'a', email: 'a@b' }),
        };

        const deployFacade = {
            getPluginAndTokenAndSettings: jest.fn().mockResolvedValue({
                plugin: overrides.plugin,
                token: overrides.token ?? 'kubeconfig:::yaml',
                work,
                settings: overrides.settings ?? {},
                settingSources: overrides.settingSources,
            }),
            getOtherPluginSettings: jest
                .fn()
                .mockResolvedValue(overrides.githubPluginSettings ?? {}),
            refreshKubernetesDeployTarget: jest.fn().mockResolvedValue(true),
        };

        const gitFacade = {
            getAccessToken: jest.fn().mockResolvedValue('gh-token'),
        };

        const workRepository = {
            findById: jest.fn().mockResolvedValue(work),
            update: jest.fn().mockResolvedValue(undefined),
        };
        const deploymentRepository = {
            create: jest.fn().mockResolvedValue({ id: 'deployment-1' }),
            markTerminal: jest.fn().mockResolvedValue(undefined),
        };

        // Single shared GitHub plugin stub returned by every
        // pluginRegistry.get('github') call. Capturing its call history is
        // what tests assert against.
        const githubPlugin = {
            setActionSecret: jest.fn().mockResolvedValue(undefined),
            setActionVariable: jest.fn().mockResolvedValue(undefined),
            deleteActionVariable: jest.fn().mockResolvedValue(false),
            dispatchWorkflow: jest.fn().mockResolvedValue(undefined),
            getRepositoryPublicKey: jest.fn().mockResolvedValue({ key_id: 'k', key: 'pubkey' }),
            enableDeploymentWorkflows: jest.fn().mockResolvedValue(undefined),
            ...(overrides.githubPluginOverrides ?? {}),
        };

        const pluginRegistry = {
            get: jest.fn(() => ({
                plugin: githubPlugin,
                state: 'loaded',
                manifest: { capabilities: ['git-provider'] },
            })),
        };

        const websiteUpdateService = {
            updateRepository: jest.fn().mockResolvedValue(undefined),
        };

        const websiteTemplateResolver = {
            resolveForWork: jest.fn().mockResolvedValue({ branch: 'main' }),
        };

        const eventEmitter = {
            emit: jest.fn(),
        };

        const platformSyncSecretService = {
            getOrGenerate: jest.fn().mockResolvedValue('hex'.repeat(21) + 'h'), // 64 hex chars
        };

        // Same per-Work-persistent shape as PlatformSyncSecretService.
        const webhookSecretService = {
            getOrGenerate: jest.fn().mockResolvedValue('webhook'.repeat(9) + 'a'), // 64 chars
        };

        const workRuntimeEnvService = {
            getOrGenerateAuthSecret: jest.fn().mockResolvedValue('auth-secret-base64'),
            getOrGenerateCookieSecret: jest.fn().mockResolvedValue('cookie-secret-base64'),
            getDatabaseUrl: jest.fn().mockResolvedValue(null),
            // Allow-listed per-Work env (Stripe keys & co.). Default = none.
            getRuntimeEnvVars: jest.fn().mockResolvedValue({}),
        };

        // EW-617 G5: DNS automation no-ops in tests (no env vars). The
        // dns service still needs to be present so the constructor wires
        // — `getProvider` returns null and `ensureWorkSubdomain` is a
        // safe stub.
        const dnsService = {
            getProvider: jest.fn(() => null),
            ingressHostFor: jest.fn((slug: string) => `${slug}.ever.works`),
            ensureWorkSubdomain: jest.fn().mockResolvedValue(undefined),
            removeWorkSubdomain: jest.fn().mockResolvedValue(undefined),
        };

        // EW-617 G8: funnel emit sink — no-op stub by default.
        const funnel = { emit: jest.fn() };

        // EW-734 / EW-737 — collision-safe allocator. Tests that exercise the
        // gated managed-subdomain path stub `allocate`; the default no-op
        // keeps the legacy + EW-741 paths working without forcing every test
        // to wire it explicitly.
        const subdomainAllocator = {
            allocate: jest.fn().mockResolvedValue({
                subdomain: 'allocated',
                fqdn: 'allocated.ever.works',
                rootDomain: 'ever.works',
                allocated: true,
            }),
        };

        // EW-741 — `WorkCustomDomain` rows for this Work. Default = none, so
        // most tests see no `extraHosts` in the merged settings. Tests that
        // exercise reconciliation override `findByWork` to return rows.
        const customDomainRepository = {
            findByWork: jest.fn().mockResolvedValue([]),
        };

        const service = new DeployService(
            deployFacade as any,
            gitFacade as any,
            workRepository as any,
            deploymentRepository as any,
            pluginRegistry as any,
            websiteUpdateService as any,
            websiteTemplateResolver as any,
            eventEmitter as any,
            platformSyncSecretService as any,
            webhookSecretService as any,
            workRuntimeEnvService as any,
            dnsService as any,
            subdomainAllocator as any,
            funnel as any,
            customDomainRepository as any,
            undefined,
            undefined,
            overrides.siteGitTokenService as any,
            overrides.readPackagesTokenScope as any,
        );

        return {
            service,
            work,
            deployFacade,
            gitFacade,
            deploymentRepository,
            pluginRegistry,
            githubPlugin,
            eventEmitter,
            platformSyncSecretService,
            webhookSecretService,
            dnsService,
            funnel,
            subdomainAllocator,
            customDomainRepository,
            workRuntimeEnvService,
            websiteTemplateResolver,
        };
    };

    const SHARED_KC = 'shared-cluster-kubeconfig-yaml';
    const INTERNAL_KC = 'internal-cluster-kubeconfig-yaml';
    const managedPlugin = () => ({
        id: 'k8s',
        deploy: jest.fn().mockResolvedValue({ status: 'deploying', id: 'd', createdAt: 't' }),
        getWorkflowFilenames: () => ['deploy_k8s.yaml'],
        getDeploymentSecrets: jest.fn().mockResolvedValue({ K8S_NAMESPACE: 'ns' }),
    });

    beforeEach(() => {
        process.env.EVER_WORKS_K8S_WORKS_SHARED_KUBECONFIG = SHARED_KC;
        process.env.EVER_WORKS_K8S_WORKS_KUBECONFIG = INTERNAL_KC;
    });
    afterEach(() => {
        delete process.env.EVER_WORKS_K8S_WORKS_SHARED_KUBECONFIG;
        delete process.env.EVER_WORKS_K8S_WORKS_KUBECONFIG;
    });

    it('managed tier → plugin.deploy applies server-side with the platform kubeconfig', async () => {
        const plugin = managedPlugin();
        const { service, githubPlugin } = buildService({
            plugin,
            settings: {
                clusterSource: 'k8s-works-shared',
                kubeContext: 'tenant-stale-context',
            },
        });

        const result = await service.deploy('work-1', 'user-1');

        expect(result.dispatched).toBe(true);
        expect(plugin.deploy).toHaveBeenCalledTimes(1);
        const [config, kubeconfig] = plugin.deploy.mock.calls[0];
        expect(kubeconfig).toBe(SHARED_KC);
        // The website repo, NOT the work slug. The plugin names every object
        // sanitiseSlug(projectName), and DeploymentVerifierService reads them
        // back with lookupExistingDeployment(work.getWebsiteRepo()). Asserting
        // the slug here is what let the writer/reader mismatch ship: the apply
        // succeeded, verification never found the Deployment, and the deploy
        // ended TIMEOUT — which DeployReadyPollerService cannot rescue.
        expect(config.projectName).toBe('acme-site');
        expect(config.projectName).toBe(config.options.imageName);
        expect(config.options.githubOwner).toBe('acme');
        // A read:packages token must reach the plugin: with registry.visibility
        // 'auto' and an unknown repo visibility it resolves to 'private', mints
        // a pull secret, and throws GITHUB_NOT_CONNECTED on an empty token
        // BEFORE applying anything.
        expect(config.options.githubReadPackagesToken).toBeTruthy();
        expect(config.options.settingsOverride).not.toHaveProperty('kubeContext');
        expect(config.options.kubeContextOverride).toBeNull();
        // No workflow dispatch on the managed path.
        expect(githubPlugin.dispatchWorkflow).not.toHaveBeenCalled();
    });

    describe("the member's stored read-packages token in the pull Secret", () => {
        const deployWith = async (status: string, websiteOwner = 'acme') => {
            const plugin = managedPlugin();
            const readPackagesTokenScope = {
                check: jest.fn().mockResolvedValue({
                    status,
                    extraScopes: status === 'broader' ? ['write:packages'] : [],
                }),
            };
            const { service } = buildService({
                plugin,
                websiteOwner,
                settings: { clusterSource: 'k8s-works-shared' },
                githubPluginSettings: { readPackagesPat: 'gho_member_connect_token' },
                readPackagesTokenScope,
            });
            await service.deploy('work-1', 'user-1');
            return { config: plugin.deploy.mock.calls[0][0], readPackagesTokenScope };
        };

        it('is skipped when GitHub reports it broader than read:packages (as for a member without one)', async () => {
            const { config, readPackagesTokenScope } = await deployWith('broader');

            expect(readPackagesTokenScope.check).toHaveBeenCalledWith('gho_member_connect_token');
            // Not the member's git token either ('gh-token', broader still):
            // no token, so a private image stops with the plugin's
            // "read:packages token required" error instead.
            expect(config.options.githubReadPackagesToken).toBe('');
        });

        it("takes the platform's classic pull token in its place for a platform-org site, never a broader one", async () => {
            const restoreEnv = snapshotEnv(PULL_TOKEN_ENV);
            process.env.EVER_WORKS_CUSTOMERS_GHCR_PULL_TOKEN = 'ghp-platform-read-packages-only';
            process.env.EVER_WORKS_CUSTOMERS_GITHUB_PAT = 'github_pat_platform_broad';
            try {
                const { config } = await deployWith('broader', 'ever-works-cloud');

                expect(config.options.githubReadPackagesToken).toBe(
                    'ghp-platform-read-packages-only',
                );
            } finally {
                restoreEnv();
            }
        });

        it('never stands in the platform fine-grained PAT for it', async () => {
            const restoreEnv = snapshotEnv(PULL_TOKEN_ENV);
            process.env.EVER_WORKS_CUSTOMERS_GITHUB_PAT = 'github_pat_platform_broad';
            try {
                const { config } = await deployWith('broader', 'ever-works-cloud');

                expect(config.options.githubReadPackagesToken).toBe('');
            } finally {
                restoreEnv();
            }
        });

        it.each(['within', 'not-reported', 'unknown'])(
            'is used as before when the check answers %s',
            async (status) => {
                const { config } = await deployWith(status);

                expect(config.options.githubReadPackagesToken).toBe('gho_member_connect_token');
            },
        );
    });

    describe("the member's classic PAT in the pull Secret", () => {
        /** The classic PAT answers `classicStatus`; any other token is read-only. */
        const deployWith = async (
            classicStatus: string,
            githubPluginSettings: Record<string, unknown>,
            websiteOwner = 'acme',
        ) => {
            const plugin = managedPlugin();
            const readPackagesTokenScope = {
                check: jest.fn(async (token: string) =>
                    token === 'ghp_fake_member_classic'
                        ? {
                              status: classicStatus,
                              extraScopes: classicStatus === 'broader' ? ['repo'] : [],
                          }
                        : { status: 'within', extraScopes: [] },
                ),
            };
            const { service } = buildService({
                plugin,
                websiteOwner,
                settings: { clusterSource: 'k8s-works-shared' },
                githubPluginSettings,
                readPackagesTokenScope,
            });
            await service.deploy('work-1', 'user-1');
            return { config: plugin.deploy.mock.calls[0][0], readPackagesTokenScope };
        };

        it('is skipped when broader than read:packages, and never makes way for the git token', async () => {
            const { config, readPackagesTokenScope } = await deployWith('broader', {
                readPackagesPatClassic: 'ghp_fake_member_classic',
            });

            expect(readPackagesTokenScope.check).toHaveBeenCalledWith('ghp_fake_member_classic');
            // Not the member's git token ('gh-token', broader still): no token.
            expect(config.options.githubReadPackagesToken).toBe('');
        });

        it("lets the member's read-only Connect token stand in for it", async () => {
            const { config } = await deployWith('broader', {
                readPackagesPatClassic: 'ghp_fake_member_classic',
                readPackagesPat: 'gho_member_connect_token',
            });

            expect(config.options.githubReadPackagesToken).toBe('gho_member_connect_token');
        });

        it("takes the platform's classic token for a platform-org site, never its fine-grained PAT", async () => {
            const restoreEnv = snapshotEnv(PULL_TOKEN_ENV);
            delete process.env.EVER_WORKS_CUSTOMERS_GHCR_PULL_TOKEN;
            delete process.env.EVER_WORKS_CUSTOMERS_GITHUB_PAT_CLASSIC;
            process.env.EVER_WORKS_CUSTOMERS_GITHUB_PAT = 'github_pat_platform_broad';
            try {
                const without = await deployWith(
                    'broader',
                    { readPackagesPatClassic: 'ghp_fake_member_classic' },
                    'ever-works-cloud',
                );
                expect(without.config.options.githubReadPackagesToken).toBe('');

                // The classic token a deploy with no member token would use.
                process.env.EVER_WORKS_CUSTOMERS_GITHUB_PAT_CLASSIC = 'ghp-platform-classic-fake';
                const withClassic = await deployWith(
                    'broader',
                    { readPackagesPatClassic: 'ghp_fake_member_classic' },
                    'ever-works-cloud',
                );
                expect(withClassic.config.options.githubReadPackagesToken).toBe(
                    'ghp-platform-classic-fake',
                );

                // The dedicated read:packages-only pull token wins over it.
                process.env.EVER_WORKS_CUSTOMERS_GHCR_PULL_TOKEN =
                    'ghp-platform-read-packages-only';
                const withPullToken = await deployWith(
                    'broader',
                    { readPackagesPatClassic: 'ghp_fake_member_classic' },
                    'ever-works-cloud',
                );
                expect(withPullToken.config.options.githubReadPackagesToken).toBe(
                    'ghp-platform-read-packages-only',
                );
            } finally {
                restoreEnv();
            }
        });

        it.each(['within', 'not-reported', 'unknown'])(
            'is used first, as before, when the check answers %s',
            async (status) => {
                const { config } = await deployWith(status, {
                    readPackagesPatClassic: 'ghp_fake_member_classic',
                    readPackagesPat: 'gho_member_connect_token',
                });

                expect(config.options.githubReadPackagesToken).toBe('ghp_fake_member_classic');
            },
        );
    });

    it('managed tier → SITE_URL names the primary host the server-side deploy serves', async () => {
        const plugin = managedPlugin();
        const { service, githubPlugin } = buildService({
            plugin,
            website: 'https://site.example.com',
            settings: { clusterSource: 'k8s-works-shared' },
        });

        await service.deploy('work-1', 'user-1');

        expect(plugin.deploy.mock.calls[0][0].options.hosts[0]).toBe('site.example.com');
        expect(githubPlugin.setActionVariable).toHaveBeenCalledWith(
            expect.objectContaining({ key: 'SITE_URL', value: 'https://site.example.com' }),
            expect.anything(),
        );
        expect(githubPlugin.deleteActionVariable).not.toHaveBeenCalled();
    });

    it('managed tier → a web-template site still gets its data repository URL as a variable (the in-cluster build reads variables only)', async () => {
        const plugin = managedPlugin();
        const { service, githubPlugin, work, websiteTemplateResolver } = buildService({
            plugin,
            settings: { clusterSource: 'k8s-works-shared' },
        });
        work.getDataRepo = () => 'my-site-data';
        websiteTemplateResolver.resolveForWork.mockResolvedValue({
            id: 'web',
            repo: 'web-template',
            branch: 'main',
        });

        await service.deploy('work-1', 'user-1');

        expect(plugin.deploy).toHaveBeenCalledTimes(1);
        const variables = githubPlugin.setActionVariable.mock.calls.map((c: any[]) => c[0]);
        expect(variables).toContainEqual(
            expect.objectContaining({
                key: 'DATA_REPOSITORY_URL',
                value: 'https://github.com/acme/my-site-data',
                owner: 'acme',
                repo: 'acme-site',
            }),
        );
        // The runtime env the server-side path applies names the same URL.
        expect(plugin.deploy.mock.calls[0][0].options.runtimeEnv.DATA_REPOSITORY).toBe(
            'https://github.com/acme/my-site-data',
        );
    });

    it('internal managed tier derives its namespace when ever-works is only the schema default', async () => {
        const plugin = managedPlugin();
        const { service } = buildService({
            plugin,
            token: '__ever-works-platform-managed-kubeconfig__',
            settings: { clusterSource: 'k8s-works', namespace: 'ever-works' },
            settingSources: { clusterSource: 'work', namespace: 'default' },
            websiteOwner: 'ever-works',
            isPlatformAdmin: true,
        });

        await expect(service.deploy('work-1', 'user-1')).resolves.toMatchObject({
            dispatched: true,
        });

        const [config, kubeconfig] = plugin.deploy.mock.calls[0];
        expect(kubeconfig).toBe(INTERNAL_KC);
        expect(config.options.namespaceOverride).toBe('ever-works-my-site-prod');
        expect(config.options.settingsOverride.namespace).toBe('ever-works-my-site-prod');
    });

    it('managed tier → the platform kubeconfig is NEVER written to the repo', async () => {
        const plugin = managedPlugin();
        const { service, githubPlugin } = buildService({
            plugin,
            settings: { clusterSource: 'k8s-works-shared' },
        });

        await service.deploy('work-1', 'user-1');

        // setActionSecret({ key, value, owner, repo }, publicKey, token) — the
        // secret NAME is a field of the first argument, not a positional arg.
        const pushedNames = githubPlugin.setActionSecret.mock.calls.map(
            (c: unknown[]) => (c[0] as { key: string }).key,
        );
        const pushedPairs = githubPlugin.setActionSecret.mock.calls.map((c: unknown[]) =>
            JSON.stringify(c),
        );
        expect(pushedPairs.join(' | ')).not.toContain(SHARED_KC);
        expect(pushedNames).not.toContain('K8S_TOKEN');
        expect(pushedNames).not.toContain('DEPLOY_TOKEN');
        // Everything non-credential still pushes (CI builds keep working).
        expect(pushedNames).toContain('WORK_ID');
    });

    it('managed tier → allow-listed per-Work env is merged into the runtime env; managed keys win', async () => {
        const plugin = managedPlugin();
        const { service, githubPlugin, workRuntimeEnvService } = buildService({
            plugin,
            settings: { clusterSource: 'k8s-works-shared' },
        });
        workRuntimeEnvService.getRuntimeEnvVars.mockResolvedValue({
            STRIPE_SECRET_KEY: 'sk_live_abc',
            NEXT_PUBLIC_PAYMENT_PROVIDER: 'stripe',
            // Defensive: even if a managed key ever slipped into the stored
            // map, the platform-managed value must win.
            TENANT_ID: 'spoofed-tenant',
        });

        await service.deploy('work-1', 'user-1');

        expect(workRuntimeEnvService.getRuntimeEnvVars).toHaveBeenCalledWith('work-1');
        const [config] = plugin.deploy.mock.calls[0];
        const runtimeEnv = config.options.runtimeEnv as Record<string, string>;
        expect(runtimeEnv.STRIPE_SECRET_KEY).toBe('sk_live_abc');
        expect(runtimeEnv.NEXT_PUBLIC_PAYMENT_PROVIDER).toBe('stripe');
        expect(runtimeEnv.TENANT_ID).toBe('work-1');
        expect(runtimeEnv.AUTH_SECRET).toBe('auth-secret-base64');
        // The workflow-path push also ran (server-side deploys still push
        // non-credential repo secrets so CI builds keep working).
        const pushedNames = githubPlugin.setActionSecret.mock.calls.map(
            (c: unknown[]) => (c[0] as { key: string }).key,
        );
        expect(pushedNames).toContain('STRIPE_SECRET_KEY');
    });

    it('managed tier → a failing per-Work env lookup does not block the deploy', async () => {
        const plugin = managedPlugin();
        const { service, workRuntimeEnvService } = buildService({
            plugin,
            settings: { clusterSource: 'k8s-works-shared' },
        });
        workRuntimeEnvService.getRuntimeEnvVars.mockRejectedValue(
            new Error('deploy runtime-env map is malformed.'),
        );

        const result = await service.deploy('work-1', 'user-1');

        expect(result.dispatched).toBe(true);
        const [config] = plugin.deploy.mock.calls[0];
        const runtimeEnv = config.options.runtimeEnv as Record<string, string>;
        expect(runtimeEnv.TENANT_ID).toBe('work-1');
        expect(runtimeEnv.STRIPE_SECRET_KEY).toBeUndefined();
    });

    describe('site GH_TOKEN and GHCR pull credential (least privilege)', () => {
        const ENV_KEYS = [
            'EVER_WORKS_SITES_GIT_TOKEN',
            'EVER_WORKS_CUSTOMERS_SITES_GIT_TOKEN',
            'TENANT_USER_GIT_TOKEN_ENABLED',
            'EVER_WORKS_GHCR_PULL_TOKEN',
            'EVER_WORKS_GITHUB_PAT_CLASSIC',
        ];
        afterEach(() => {
            for (const key of ENV_KEYS) delete process.env[key];
        });

        const deployEverWorksSite = async (siteGitTokenService?: { siteEnvFor: jest.Mock }) => {
            const plugin = managedPlugin();
            const built = buildService({
                plugin,
                settings: { clusterSource: 'k8s-works', namespace: 'ever-works' },
                settingSources: { clusterSource: 'work', namespace: 'default' },
                websiteOwner: 'ever-works',
                isPlatformAdmin: true,
                siteGitTokenService,
            });
            await built.service.deploy('work-1', 'user-1');
            const [config] = plugin.deploy.mock.calls[0];
            const pushed = new Map<string, string>(
                built.githubPlugin.setActionSecret.mock.calls.map((c: unknown[]) => {
                    const s = c[0] as { key: string; value: string };
                    return [s.key, s.value] as [string, string];
                }),
            );
            return {
                config,
                runtimeEnv: config.options.runtimeEnv as Record<string, string>,
                pushed,
            };
        };

        it("uses the platform site token, not the user's OAuth token, for the data repo's org", async () => {
            process.env.EVER_WORKS_SITES_GIT_TOKEN = 'site-contents-only-token';

            const { runtimeEnv, pushed } = await deployEverWorksSite();

            expect(runtimeEnv.GH_TOKEN).toBe('site-contents-only-token');
            // The website repo's GH_TOKEN Actions secret gets the same token.
            expect(pushed.get('GH_TOKEN')).toBe('site-contents-only-token');
        });

        it("keeps the user's token when no platform site token exists (default, unchanged)", async () => {
            const { runtimeEnv } = await deployEverWorksSite();

            expect(runtimeEnv.GH_TOKEN).toBe('gh-token');
        });

        it("TENANT_USER_GIT_TOKEN_ENABLED=false never hands the user's token to the site", async () => {
            process.env.TENANT_USER_GIT_TOKEN_ENABLED = 'false';

            const { runtimeEnv, pushed, config } = await deployEverWorksSite();

            expect(runtimeEnv.GH_TOKEN).toBeUndefined();
            expect(pushed.has('GH_TOKEN')).toBe(false);
            // Nor as the GHCR pull-secret fallback.
            expect(config.options.githubReadPackagesToken).not.toBe('gh-token');
        });

        it("a site token for another org does not apply to this Work's data repo", async () => {
            process.env.EVER_WORKS_CUSTOMERS_SITES_GIT_TOKEN = 'customers-site-token';

            const { runtimeEnv } = await deployEverWorksSite();

            expect(runtimeEnv.GH_TOKEN).toBe('gh-token');
        });

        describe('site git-token broker (per-site, one-repo, short-lived)', () => {
            const BROKER_URL = 'https://api.ever.works/api/sites/work-1/git-token';
            const SITE_SECRET = 'ewsgt_' + 'a'.repeat(64);
            const brokered = (bootstrap: { token: string } | null) => ({
                siteEnvFor: jest.fn().mockResolvedValue({
                    url: BROKER_URL,
                    secret: SITE_SECRET,
                    bootstrap: bootstrap && {
                        ...bootstrap,
                        expiresAt: '2026-11-07T12:00:00.000Z',
                        repository: 'ever-works/my-site-data',
                    },
                }),
            });

            it('hands the site the broker URL, its secret and a one-repo bootstrap token', async () => {
                // Even with the org-wide site token configured, the broker wins.
                process.env.EVER_WORKS_SITES_GIT_TOKEN = 'org-wide-site-token';
                const broker = brokered({ token: 'ghs_one_repo' });

                const { runtimeEnv, pushed } = await deployEverWorksSite(broker);

                expect(runtimeEnv.EVER_WORKS_SITE_GIT_TOKEN_URL).toBe(BROKER_URL);
                expect(runtimeEnv.EVER_WORKS_SITE_GIT_TOKEN_SECRET).toBe(SITE_SECRET);
                expect(runtimeEnv.GH_TOKEN).toBe('ghs_one_repo');
                // The website repo's Actions secrets carry the same values.
                expect(pushed.get('EVER_WORKS_SITE_GIT_TOKEN_URL')).toBe(BROKER_URL);
                expect(pushed.get('EVER_WORKS_SITE_GIT_TOKEN_SECRET')).toBe(SITE_SECRET);
                expect(pushed.get('GH_TOKEN')).toBe('ghs_one_repo');
                expect([...pushed.values()]).not.toContain('org-wide-site-token');
            });

            it('overwrites GH_TOKEN with an inert placeholder when the bootstrap mint failed', async () => {
                // Never omitted: an omitted key would leave an earlier deploy's
                // broad token in the repo secret and the runtime-env Secret.
                process.env.EVER_WORKS_SITES_GIT_TOKEN = 'org-wide-site-token';

                const { runtimeEnv, pushed } = await deployEverWorksSite(brokered(null));

                expect(runtimeEnv.GH_TOKEN).toBe('ever-works-site-git-token-broker');
                expect(runtimeEnv.EVER_WORKS_SITE_GIT_TOKEN_URL).toBe(BROKER_URL);
                expect(pushed.get('GH_TOKEN')).toBe('ever-works-site-git-token-broker');
                expect([...pushed.values()]).not.toContain('org-wide-site-token');
            });

            it('fails the deploy when the broker secrets cannot be pushed', async () => {
                const plugin = managedPlugin();
                const built = buildService({
                    plugin,
                    settings: { clusterSource: 'k8s-works', namespace: 'ever-works' },
                    settingSources: { clusterSource: 'work', namespace: 'default' },
                    websiteOwner: 'ever-works',
                    isPlatformAdmin: true,
                    siteGitTokenService: brokered({ token: 'ghs_one_repo' }),
                });
                built.githubPlugin.setActionSecret.mockImplementation(
                    async (data: { key: string }) => {
                        if (data.key === 'EVER_WORKS_SITE_GIT_TOKEN_SECRET') throw new Error('422');
                    },
                );

                await expect(built.service.deploy('work-1', 'user-1')).rejects.toThrow('422');
                expect(plugin.deploy).not.toHaveBeenCalled();
            });

            it('keeps the env-token path when the broker does not apply', async () => {
                process.env.EVER_WORKS_SITES_GIT_TOKEN = 'org-wide-site-token';
                const broker = { siteEnvFor: jest.fn().mockResolvedValue(null) };

                const { runtimeEnv, pushed } = await deployEverWorksSite(broker);

                expect(runtimeEnv.GH_TOKEN).toBe('org-wide-site-token');
                expect(runtimeEnv.EVER_WORKS_SITE_GIT_TOKEN_URL).toBeUndefined();
                expect(pushed.has('EVER_WORKS_SITE_GIT_TOKEN_SECRET')).toBe(false);
            });

            it('keeps the env-token path when the broker throws (a deploy never fails on it)', async () => {
                process.env.EVER_WORKS_SITES_GIT_TOKEN = 'org-wide-site-token';
                const broker = { siteEnvFor: jest.fn().mockRejectedValue(new Error('db down')) };

                const { runtimeEnv } = await deployEverWorksSite(broker);

                expect(runtimeEnv.GH_TOKEN).toBe('org-wide-site-token');
            });
        });

        it('prefers the read:packages-only GHCR pull token over the broad classic PAT', async () => {
            process.env.EVER_WORKS_GITHUB_PAT_CLASSIC = 'ghp-repo-workflow-write-packages';
            process.env.EVER_WORKS_GHCR_PULL_TOKEN = 'ghp-read-packages-only';

            const { config } = await deployEverWorksSite();

            expect(config.options.githubReadPackagesToken).toBe('ghp-read-packages-only');
        });

        it('falls back to the classic PAT for pulls when no pull token is configured', async () => {
            process.env.EVER_WORKS_GITHUB_PAT_CLASSIC = 'ghp-repo-workflow-write-packages';

            const { config } = await deployEverWorksSite();

            expect(config.options.githubReadPackagesToken).toBe('ghp-repo-workflow-write-packages');
        });
    });

    it('managed tier → branch alias image tag (main → prod)', async () => {
        const plugin = managedPlugin();
        const { service } = buildService({
            plugin,
            settings: { clusterSource: 'k8s-works-shared' },
        });

        await service.deploy('work-1', 'user-1');

        const [config] = plugin.deploy.mock.calls[0];
        expect(config.options.gitSha).toBe('prod');
    });

    it('managed tier → alias even when a commit SHA is supplied (tag must exist)', async () => {
        // Regression guard. `k8s-build.yml` publishes only `:<alias>` and
        // `:sha-<full-sha>`; the bare short-SHA tag came from `deploy_k8s.yaml`,
        // which is now gated off. Pinning a short SHA here would reference a
        // tag that does not exist and park the pod in ImagePullBackOff.
        const plugin = managedPlugin();
        const { service } = buildService({
            plugin,
            settings: { clusterSource: 'k8s-works-shared' },
        });

        await service.deploy('work-1', 'user-1', {
            commitSha: 'abcdef1234567890abcdef1234567890abcdef12',
        });

        const [config] = plugin.deploy.mock.calls[0];
        expect(config.options.gitSha).toBe('prod');
        expect(config.options.gitSha).not.toContain('abcdef');
    });

    it('managed tier → plugin error marks the deployment terminal and reports failure', async () => {
        const plugin = managedPlugin();
        plugin.deploy.mockResolvedValue({
            status: 'error',
            error: 'boom',
            id: 'd',
            createdAt: 't',
        });
        const { service, deploymentRepository } = buildService({
            plugin,
            settings: { clusterSource: 'k8s-works-shared' },
        });

        const result = await service.deploy('work-1', 'user-1');

        expect(result.dispatched).toBe(false);
        expect(deploymentRepository.markTerminal).toHaveBeenCalledWith(
            'deployment-1',
            'ERROR',
            expect.objectContaining({ lastError: 'boom' }),
        );
    });

    describe('who deployed: the Work and environment labels, and the cached deploy target', () => {
        const savedSuffix = process.env.EVER_WORKS_K8S_WORKS_NAMESPACE_SUFFIX;
        afterEach(() => {
            if (savedSuffix === undefined) delete process.env.EVER_WORKS_K8S_WORKS_NAMESPACE_SUFFIX;
            else process.env.EVER_WORKS_K8S_WORKS_NAMESPACE_SUFFIX = savedSuffix;
        });

        it('hands the plugin the Work id and this environment to label every object with', async () => {
            delete process.env.EVER_WORKS_K8S_WORKS_NAMESPACE_SUFFIX;
            const plugin = managedPlugin();
            const { service } = buildService({
                plugin,
                settings: { clusterSource: 'k8s-works-shared' },
            });

            await service.deploy('work-1', 'user-1');

            const [config] = plugin.deploy.mock.calls[0];
            // `prod` when EVER_WORKS_K8S_WORKS_NAMESPACE_SUFFIX is unset: the
            // value the Work-delete teardown compares the label with.
            expect(config.options.workUuid).toBe('work-1');
            expect(config.options.environment).toBe('prod');
        });

        it('names the environment by EVER_WORKS_K8S_WORKS_NAMESPACE_SUFFIX', async () => {
            process.env.EVER_WORKS_K8S_WORKS_NAMESPACE_SUFFIX = 'dev';
            const plugin = managedPlugin();
            const { service } = buildService({
                plugin,
                settings: { clusterSource: 'k8s-works-shared' },
            });

            await service.deploy('work-1', 'user-1');

            expect(plugin.deploy.mock.calls[0][0].options.environment).toBe('dev');
        });

        it('refreshes the cached deploy target with the namespace/name the deploy applied', async () => {
            const plugin = managedPlugin();
            plugin.deploy.mockResolvedValue({
                status: 'deploying',
                id: 'ever-works-tenants-user-1/acme-site',
                createdAt: 't',
            });
            const { service, deployFacade, work } = buildService({
                plugin,
                settings: { clusterSource: 'k8s-works-shared' },
            });

            await expect(service.deploy('work-1', 'user-1')).resolves.toMatchObject({
                dispatched: true,
            });

            expect(deployFacade.refreshKubernetesDeployTarget).toHaveBeenCalledTimes(1);
            expect(deployFacade.refreshKubernetesDeployTarget).toHaveBeenCalledWith(
                work,
                'ever-works-tenants-user-1/acme-site',
            );
        });

        it('leaves the cached deploy target alone when the deploy failed', async () => {
            const plugin = managedPlugin();
            plugin.deploy.mockResolvedValue({
                status: 'error',
                error: 'boom',
                id: 'ever-works-tenants-user-1/acme-site',
                createdAt: 't',
            });
            const { service, deployFacade } = buildService({
                plugin,
                settings: { clusterSource: 'k8s-works-shared' },
            });

            await service.deploy('work-1', 'user-1');

            expect(deployFacade.refreshKubernetesDeployTarget).not.toHaveBeenCalled();
        });

        it('does not fail an applied deploy when the cache cannot be written', async () => {
            const plugin = managedPlugin();
            const { service, deployFacade, deploymentRepository } = buildService({
                plugin,
                settings: { clusterSource: 'k8s-works-shared' },
            });
            deployFacade.refreshKubernetesDeployTarget.mockRejectedValue(new Error('db down'));

            await expect(service.deploy('work-1', 'user-1')).resolves.toMatchObject({
                dispatched: true,
            });
            expect(deploymentRepository.markTerminal).not.toHaveBeenCalled();
        });

        it('custom-kubeconfig (workflow dispatch) → nothing is refreshed here', async () => {
            const plugin = managedPlugin();
            const { service, deployFacade } = buildService({
                plugin,
                settings: { clusterSource: 'custom-kubeconfig' },
            });

            await service.deploy('work-1', 'user-1');

            expect(deployFacade.refreshKubernetesDeployTarget).not.toHaveBeenCalled();
        });
    });

    it('custom-kubeconfig → workflow dispatch unchanged, plugin.deploy never called', async () => {
        const plugin = managedPlugin();
        const { service, githubPlugin } = buildService({
            plugin,
            settings: { clusterSource: 'custom-kubeconfig' },
        });

        await service.deploy('work-1', 'user-1');

        expect(plugin.deploy).not.toHaveBeenCalled();
        expect(githubPlugin.dispatchWorkflow).toHaveBeenCalled();
        // setActionSecret({ key, value, owner, repo }, publicKey, token) — the
        // secret NAME is a field of the first argument, not a positional arg.
        const pushedNames = githubPlugin.setActionSecret.mock.calls.map(
            (c: unknown[]) => (c[0] as { key: string }).key,
        );
        expect(pushedNames).toContain('K8S_TOKEN');
    });

    describe('describeDeploy (resolved as deploy() resolves it, with no side effect)', () => {
        it.each([
            [
                'the managed shared tier',
                'k8s',
                { clusterSource: 'k8s-works-shared' },
                true,
                'k8s:k8s-works-shared',
            ],
            [
                'custom-kubeconfig',
                'k8s',
                { clusterSource: 'custom-kubeconfig' },
                false,
                'k8s:custom-kubeconfig',
            ],
            ['the managed ever-works provider', 'ever-works', {}, true, 'k8s:ever-works'],
        ])('%s → %s', async (_name, deployProvider, settings, expected, target) => {
            const plugin = managedPlugin();
            const { service, githubPlugin, deploymentRepository } = buildService({
                plugin,
                deployProvider,
                settings,
            });

            await expect(service.describeDeploy('work-1', 'user-1')).resolves.toEqual({
                pluginId: 'k8s',
                prebuiltImage: expected,
                target,
            });

            expect(plugin.deploy).not.toHaveBeenCalled();
            expect(githubPlugin.setActionSecret).not.toHaveBeenCalled();
            expect(githubPlugin.setActionVariable).not.toHaveBeenCalled();
            expect(githubPlugin.enableDeploymentWorkflows).not.toHaveBeenCalled();
            expect(githubPlugin.dispatchWorkflow).not.toHaveBeenCalled();
            expect(deploymentRepository.create).not.toHaveBeenCalled();
        });

        it('a workflow-built provider (Vercel) → no prebuilt image', async () => {
            const { service } = buildService({
                plugin: { id: 'vercel', getWorkflowFilenames: () => ['deploy_vercel.yaml'] },
                deployProvider: 'vercel',
                token: 'vercel-token',
            });

            await expect(service.describeDeploy('work-1', 'user-1')).resolves.toEqual({
                pluginId: 'vercel',
                prebuiltImage: false,
                target: 'vercel',
            });
        });
    });

    describe('the deployment row records where the deploy goes (deployTarget)', () => {
        it.each([
            ['the managed ever-works provider', 'ever-works', {}, 'k8s:ever-works'],
            [
                'the shared customer cluster',
                'k8s',
                { clusterSource: 'k8s-works-shared' },
                'k8s:k8s-works-shared',
            ],
            [
                "the member's own cluster",
                'k8s',
                { clusterSource: 'custom-kubeconfig' },
                'k8s:custom-kubeconfig',
            ],
            // No source saved: the deploy defaults to the member's own cluster, and so does the row.
            ['no cluster source saved', 'k8s', {}, 'k8s:custom-kubeconfig'],
        ])('%s → %s', async (_name, deployProvider, settings, target) => {
            const { service, deploymentRepository } = buildService({
                plugin: managedPlugin(),
                deployProvider,
                settings,
            });

            await service.deploy('work-1', 'user-1');

            expect(deploymentRepository.create).toHaveBeenCalledWith(
                expect.objectContaining({ provider: 'k8s', deployTarget: target }),
            );
            // What the rebuild check compares the row with: the same string.
            await expect(service.describeDeploy('work-1', 'user-1')).resolves.toMatchObject({
                target,
            });
        });

        it('a workflow-built provider (Vercel) records its plugin id', async () => {
            const { service, deploymentRepository } = buildService({
                plugin: { id: 'vercel', getWorkflowFilenames: () => ['deploy_vercel.yaml'] },
                deployProvider: 'vercel',
                token: 'vercel-token',
            });

            await service.deploy('work-1', 'user-1');

            expect(deploymentRepository.create).toHaveBeenCalledWith(
                expect.objectContaining({ provider: 'vercel', deployTarget: 'vercel' }),
            );
        });

        describe("the member's own cluster, from a readable kubeconfig", () => {
            // Fake cluster: no credential is read, and none is real.
            const KUBECONFIG = [
                'apiVersion: v1',
                'current-context: kind-kind',
                'contexts:',
                '  - name: kind-kind',
                '    context: { cluster: kind-kind, user: kind-kind }',
                'clusters:',
                '  - name: kind-kind',
                '    cluster: { server: "https://127.0.0.1:6443" }',
                'users:',
                '  - name: kind-kind',
                '    user: { token: fake-kube-token }',
            ].join('\n');
            let savedAuthSecret: string | undefined;

            beforeEach(() => {
                savedAuthSecret = process.env.AUTH_SECRET;
                process.env.AUTH_SECRET = 'fake-auth-secret-for-deploy-service-spec-0123456789';
            });

            afterEach(() => {
                if (savedAuthSecret === undefined) delete process.env.AUTH_SECRET;
                else process.env.AUTH_SECRET = savedAuthSecret;
            });

            it('records the keyed fingerprint, and describes the target the row had before (legacy)', async () => {
                const { service, deploymentRepository } = buildService({
                    plugin: managedPlugin(),
                    deployProvider: 'k8s',
                    token: KUBECONFIG,
                    settings: { clusterSource: 'custom-kubeconfig' },
                });
                const keyed = `k8s:custom-kubeconfig:${customClusterFingerprint(KUBECONFIG)}`;
                const legacy = `k8s:custom-kubeconfig:${createHash('sha256')
                    .update('https://127.0.0.1:6443\nkind-kind')
                    .digest('hex')
                    .slice(0, 12)}`;
                expect(keyed).toMatch(/^k8s:custom-kubeconfig:[0-9a-f]{16}$/);

                await service.deploy('work-1', 'user-1');

                expect(deploymentRepository.create).toHaveBeenCalledWith(
                    expect.objectContaining({ provider: 'k8s', deployTarget: keyed }),
                );
                await expect(service.describeDeploy('work-1', 'user-1')).resolves.toEqual({
                    pluginId: 'k8s',
                    prebuiltImage: false,
                    target: keyed,
                    legacyTarget: legacy,
                });
            });
        });
    });
});
