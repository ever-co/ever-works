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

import { Logger } from '@nestjs/common';
import { DeployService } from './deploy.service';
import { DnsRecordConflictError } from '@ever-works/agent/ever-works-providers';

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
describe('DeployService — plugin-driven dispatch + secrets', () => {
    const buildService = (overrides: {
        plugin: Record<string, unknown>;
        token?: string;
        settings?: Record<string, unknown>;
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
        /** Work kind. Defaults to `default`; `repo` (self-build slice D,
         *  EW-766) is the one kind `deploy()` refuses outright. */
        kind?: string;
        /** The read-packages token scope check. Absent by default: the
         *  stored token is used unchecked, as before the check existed. */
        readPackagesTokenScope?: { check: jest.Mock };
        /** The registry secrets the newest deploy row says the platform
         *  wrote, with when (`findLatestPlatformRegistrySecrets`). Defaults to
         *  all four at an unknown time, as if every one had been written by
         *  the platform; an Error makes the lookup fail. */
        registryRecord?: Record<string, string> | null | Error;
    }) => {
        const websiteOwner = overrides.websiteOwner ?? 'acme';
        const work = {
            id: 'work-1',
            slug: 'my-site',
            kind: overrides.kind ?? 'default',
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
            refreshKubernetesDeployTarget: jest.fn().mockResolvedValue(false),
            getPluginAndTokenAndSettings: jest.fn().mockResolvedValue({
                plugin: overrides.plugin,
                token: overrides.token ?? 'kubeconfig:::yaml',
                work,
                settings: overrides.settings ?? {},
            }),
            getOtherPluginSettings: jest
                .fn()
                .mockResolvedValue(overrides.githubPluginSettings ?? {}),
        };

        const gitFacade = {
            getAccessToken: jest.fn().mockResolvedValue('gh-token'),
        };

        const workRepository = {
            findById: jest.fn().mockResolvedValue(work),
            update: jest.fn().mockResolvedValue(undefined),
        };
        const registryRecord =
            overrides.registryRecord === undefined
                ? {
                      REGISTRY_GHCR_READ_TOKEN: '',
                      REGISTRY_PASSWORD: '',
                      REGISTRY_SERVER: '',
                      REGISTRY_USERNAME: '',
                  }
                : overrides.registryRecord;
        const deploymentRepository = {
            create: jest.fn().mockResolvedValue({ id: 'deployment-1' }),
            markTerminal: jest.fn().mockResolvedValue(undefined),
            findLatestPlatformRegistrySecrets:
                registryRecord instanceof Error
                    ? jest.fn().mockRejectedValue(registryRecord)
                    : jest.fn().mockResolvedValue(registryRecord),
        };

        // Single shared GitHub plugin stub returned by every
        // pluginRegistry.get('github') call. Capturing its call history is
        // what tests assert against.
        const githubPlugin = {
            setActionSecret: jest.fn().mockResolvedValue(undefined),
            setActionVariable: jest.fn().mockResolvedValue(undefined),
            deleteActionSecret: jest.fn().mockResolvedValue(true),
            // When a secret was last set; long ago unless a test says otherwise.
            getActionSecretUpdatedAt: jest.fn().mockResolvedValue('2000-01-01T00:00:00Z'),
            // `false` = the repository had no such variable (GitHub's 404).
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
            undefined,
            overrides.readPackagesTokenScope as any,
        );

        return {
            service,
            work,
            workRepository,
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
            websiteUpdateService,
        };
    };

    const captureCalls = (gh: ReturnType<typeof buildService>['githubPlugin']) => ({
        secrets: gh.setActionSecret.mock.calls.map((c: any[]) => c[0]),
        variables: gh.setActionVariable.mock.calls.map((c: any[]) => c[0]),
        dispatches: gh.dispatchWorkflow.mock.calls.map((c: any[]) => c[0]),
    });

    describe('per-Work allow-listed runtime env (Stripe keys & co.) — workflow path', () => {
        it('pushes each configured per-Work env var as a repo secret, for any provider (Vercel here)', async () => {
            const { service, githubPlugin, workRuntimeEnvService } = buildService({
                plugin: { id: 'vercel' },
                deployProvider: 'vercel',
                token: 'vercel-token',
            });
            workRuntimeEnvService.getRuntimeEnvVars.mockResolvedValue({
                STRIPE_SECRET_KEY: 'sk_live_abc',
                NEXT_PUBLIC_PAYMENT_PROVIDER: 'stripe',
            });

            await service.deploy('work-1', 'user-1', {});

            expect(workRuntimeEnvService.getRuntimeEnvVars).toHaveBeenCalledWith('work-1');
            const byKey = Object.fromEntries(
                captureCalls(githubPlugin).secrets.map((s: any) => [s.key, s.value]),
            );
            expect(byKey.STRIPE_SECRET_KEY).toBe('sk_live_abc');
            expect(byKey.NEXT_PUBLIC_PAYMENT_PROVIDER).toBe('stripe');
            // The managed secrets still land alongside.
            expect(byKey.WORK_ID).toBe('work-1');
        });

        it('pushes each configured per-Work env var on the k8s workflow path too', async () => {
            const { service, githubPlugin, workRuntimeEnvService } = buildService({
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                deployProvider: 'k8s',
            });
            workRuntimeEnvService.getRuntimeEnvVars.mockResolvedValue({
                STRIPE_WEBHOOK_SECRET: 'whsec_123',
            });

            await service.deploy('work-1', 'user-1', {});

            const keys = captureCalls(githubPlugin).secrets.map((s: any) => s.key);
            expect(keys).toContain('STRIPE_WEBHOOK_SECRET');
            // Managed runtime env pushed by ensureRuntimeEnv is untouched.
            expect(keys).toContain('AUTH_SECRET');
            expect(keys).toContain('COOKIE_SECRET');
        });

        it('pushes nothing extra when no per-Work env is configured', async () => {
            const { service, githubPlugin } = buildService({
                plugin: { id: 'vercel' },
                deployProvider: 'vercel',
                token: 'vercel-token',
            });

            await service.deploy('work-1', 'user-1', {});

            const keys = captureCalls(githubPlugin).secrets.map((s: any) => s.key);
            expect(keys.some((k: string) => k.startsWith('STRIPE_'))).toBe(false);
        });

        it('does NOT block the deploy when the per-Work env lookup throws', async () => {
            const { service, githubPlugin, workRuntimeEnvService } = buildService({
                plugin: { id: 'vercel' },
                deployProvider: 'vercel',
                token: 'vercel-token',
            });
            workRuntimeEnvService.getRuntimeEnvVars.mockRejectedValueOnce(
                new Error('PLATFORM_ENCRYPTION_KEY is not set'),
            );

            await expect(service.deploy('work-1', 'user-1', {})).resolves.toMatchObject({
                dispatched: true,
            });
            const keys = captureCalls(githubPlugin).secrets.map((s: any) => s.key);
            expect(keys).toContain('WORK_ID');
        });

        it('does NOT block the deploy when pushing one per-Work env secret fails', async () => {
            const { service, githubPlugin, workRuntimeEnvService } = buildService({
                plugin: { id: 'vercel' },
                deployProvider: 'vercel',
                token: 'vercel-token',
            });
            workRuntimeEnvService.getRuntimeEnvVars.mockResolvedValue({
                STRIPE_SECRET_KEY: 'sk_live_abc',
                NEXT_PUBLIC_PAYMENT_PROVIDER: 'stripe',
            });
            githubPlugin.setActionSecret.mockImplementation(async (args: { key: string }) => {
                if (args.key === 'STRIPE_SECRET_KEY') throw new Error('GitHub 502');
            });

            await expect(service.deploy('work-1', 'user-1', {})).resolves.toMatchObject({
                dispatched: true,
            });
            const keys = captureCalls(githubPlugin).secrets.map((s: any) => s.key);
            // The other var was still attempted; the failure is contained.
            expect(keys).toContain('NEXT_PUBLIC_PAYMENT_PROVIDER');
        });
    });

    it('writes the Vercel team scope secret name consumed by template workflows', async () => {
        const { service, githubPlugin } = buildService({
            plugin: { id: 'vercel' },
            deployProvider: 'vercel',
            token: 'vercel-token',
        });

        await service.deploy('work-1', 'user-1', { teamScope: 'team-acme' });

        const secretKeys = captureCalls(githubPlugin).secrets.map((s: any) => s.key);
        expect(secretKeys).toContain('VERCEL_TEAM_SCOPE');
        expect(secretKeys).toContain('DEPLOY_TEAM_SCOPE');
    });

    it('uses plugin.getWorkflowFilenames() for the dispatch list', async () => {
        const { service, githubPlugin } = buildService({
            plugin: {
                id: 'k8s',
                getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                getDeploymentSecrets: jest.fn().mockResolvedValue({}),
            },
        });

        const result = await service.deploy('work-1', 'user-1', {});

        const { dispatches } = captureCalls(githubPlugin);
        const workflows = dispatches.map((d: any) => d.workflow);
        expect(workflows).toEqual(['deploy_k8s.yaml']);
    });

    it('normalizes a Promise-returning getWorkflowFilenames (EW-693 lazy plugin proxy)', async () => {
        // The lazy plugin proxy wraps method calls to return Promises so it can
        // materialize the real plugin on first use. getWorkflowFilenames is
        // declared synchronous, so a raw `for…of` over that Promise previously
        // threw "workflowFiles is not iterable" and blocked every k8s deploy.
        const { service, githubPlugin } = buildService({
            plugin: {
                id: 'k8s',
                getWorkflowFilenames: (() =>
                    Promise.resolve(['deploy_k8s.yaml'])) as unknown as () => string[],
                getDeploymentSecrets: jest.fn().mockResolvedValue({}),
            },
        });

        await service.deploy('work-1', 'user-1', {});

        const { dispatches } = captureCalls(githubPlugin);
        const workflows = dispatches.map((d: any) => d.workflow);
        expect(workflows).toEqual(['deploy_k8s.yaml']);
    });

    it('syncs the website template before dispatch when the required workflow is missing', async () => {
        const notFound = Object.assign(new Error('Not found'), { status: 404 });
        const getFileContent = jest
            .fn()
            .mockRejectedValueOnce(notFound)
            .mockResolvedValueOnce('name: Kubernetes deploy');
        const { service, githubPlugin } = buildService({
            plugin: {
                id: 'k8s',
                getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                getDeploymentSecrets: jest.fn().mockResolvedValue({}),
            },
            githubPluginOverrides: { getFileContent },
        });
        jest.spyOn(service as any, 'delay').mockResolvedValue(undefined);

        const result = await service.deploy('work-1', 'user-1', {});

        expect(result.dispatched).toBe(true);
        expect(getFileContent).toHaveBeenNthCalledWith(
            1,
            'acme',
            'acme-site',
            '.github/workflows/deploy_k8s.yaml',
            'main',
            'gh-token',
        );
        expect(githubPlugin.dispatchWorkflow).toHaveBeenCalledTimes(1);
    });

    describe('workflow-file preflight follows the git-provider getFileContent contract', () => {
        /**
         * A stand-in with the REAL `IGitProviderPlugin.getFileContent`
         * shape — `(owner, repo, path, ref?, token?)` — and the real GitHub
         * plugin's answers: `null` for a file that does not exist, a
         * thrown 401 when the credential is not a token. `present` lists
         * the workflow files the website repository holds on `main`.
         */
        const contractGetFileContent = (present: () => readonly string[]) =>
            jest.fn(
                async (
                    _owner: string,
                    _repo: string,
                    path: string,
                    ref?: string,
                    token?: string,
                ): Promise<{ content: string; encoding: string } | null> => {
                    if (token !== 'gh-token') {
                        throw Object.assign(new Error('Bad credentials'), { status: 401 });
                    }
                    if (ref !== 'main') {
                        return null;
                    }
                    const name = path.replace('.github/workflows/', '');
                    return present().includes(name)
                        ? { content: 'name: deploy', encoding: 'utf-8' }
                        : null;
                },
            );

        it('detects a missing workflow (null answer) and syncs the template before dispatching', async () => {
            let present: readonly string[] = [];
            const getFileContent = contractGetFileContent(() => present);
            const { service, githubPlugin, websiteUpdateService } = buildService({
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                githubPluginOverrides: { getFileContent },
            });
            websiteUpdateService.updateRepository.mockImplementation(async () => {
                present = ['deploy_k8s.yaml'];
            });
            jest.spyOn(service as any, 'delay').mockResolvedValue(undefined);

            const result = await service.deploy('work-1', 'user-1', {});

            expect(result.dispatched).toBe(true);
            // The doomed first dispatch is skipped: the repository is synced
            // first, then the workflow is dispatched exactly once.
            expect(websiteUpdateService.updateRepository).toHaveBeenCalledTimes(1);
            expect(githubPlugin.dispatchWorkflow).toHaveBeenCalledTimes(1);
            expect(websiteUpdateService.updateRepository.mock.invocationCallOrder[0]).toBeLessThan(
                githubPlugin.dispatchWorkflow.mock.invocationCallOrder[0],
            );
            for (const call of getFileContent.mock.calls) {
                expect(call[3]).toBe('main');
                expect(call[4]).toBe('gh-token');
            }
        });

        it('stops without dispatching when the synced repository still lacks every workflow', async () => {
            const getFileContent = contractGetFileContent(() => []);
            const { service, githubPlugin, websiteUpdateService } = buildService({
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                githubPluginOverrides: { getFileContent },
            });
            jest.spyOn(service as any, 'delay').mockResolvedValue(undefined);

            const result = await service.deploy('work-1', 'user-1', {});

            expect(result.dispatched).toBe(false);
            expect(websiteUpdateService.updateRepository).toHaveBeenCalledTimes(1);
            expect(githubPlugin.dispatchWorkflow).not.toHaveBeenCalled();
        });

        it('dispatches straight away when the workflow is present', async () => {
            const getFileContent = contractGetFileContent(() => ['deploy_k8s.yaml']);
            const { service, githubPlugin, websiteUpdateService } = buildService({
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                githubPluginOverrides: { getFileContent },
            });

            const result = await service.deploy('work-1', 'user-1', {});

            expect(result.dispatched).toBe(true);
            expect(websiteUpdateService.updateRepository).not.toHaveBeenCalled();
            expect(githubPlugin.dispatchWorkflow).toHaveBeenCalledTimes(1);
        });

        it('treats an undefined answer (over-reporting lazy proxy) as inconclusive, not missing', async () => {
            const getFileContent = jest.fn().mockResolvedValue(undefined);
            const { service, githubPlugin, websiteUpdateService } = buildService({
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                githubPluginOverrides: { getFileContent },
            });

            const result = await service.deploy('work-1', 'user-1', {});

            expect(result.dispatched).toBe(true);
            expect(websiteUpdateService.updateRepository).not.toHaveBeenCalled();
            expect(githubPlugin.dispatchWorkflow).toHaveBeenCalledTimes(1);
        });

        it.each([401, 403, 500])(
            'treats a thrown %i as inconclusive: dispatch is tried, no template sync first',
            async (status) => {
                const getFileContent = jest
                    .fn()
                    .mockRejectedValue(Object.assign(new Error(`HTTP ${status}`), { status }));
                const { service, githubPlugin, websiteUpdateService } = buildService({
                    plugin: {
                        id: 'k8s',
                        getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                        getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                    },
                    githubPluginOverrides: { getFileContent },
                });

                const result = await service.deploy('work-1', 'user-1', {});

                expect(result.dispatched).toBe(true);
                expect(websiteUpdateService.updateRepository).not.toHaveBeenCalled();
                expect(githubPlugin.dispatchWorkflow).toHaveBeenCalledTimes(1);
            },
        );
    });

    it('falls back to deploy_prod.yaml for plugins without getWorkflowFilenames', async () => {
        const { service, githubPlugin } = buildService({
            plugin: { id: 'legacy' },
        });

        const result = await service.deploy('work-1', 'user-1', {});

        const { dispatches } = captureCalls(githubPlugin);
        expect(dispatches.map((d: any) => d.workflow)).toEqual(['deploy_prod.yaml']);
    });

    it('honours the Vercel plugin override (deploy_vercel.yaml then deploy_prod.yaml)', async () => {
        const { service, githubPlugin } = buildService({
            deployProvider: 'vercel',
            plugin: {
                id: 'vercel',
                getWorkflowFilenames: () => ['deploy_vercel.yaml', 'deploy_prod.yaml'],
                getDeploymentSecrets: jest.fn().mockResolvedValue({}),
            },
        });

        await service.deploy('work-1', 'user-1', {});

        const { dispatches } = captureCalls(githubPlugin);
        const workflows = dispatches.map((d: any) => d.workflow);
        expect(workflows[0]).toBe('deploy_vercel.yaml');
    });

    it('passes rollback commit sha to workflow dispatch inputs', async () => {
        const { service, githubPlugin } = buildService({
            plugin: { id: 'legacy' },
        });

        await service.deploy('work-1', 'user-1', { commitSha: 'abc123' });

        const { dispatches } = captureCalls(githubPlugin);
        expect(dispatches[0].inputs).toEqual(
            expect.objectContaining({ environment: 'production', commit_sha: 'abc123' }),
        );
    });

    it('pushes plugin.getDeploymentSecrets() entries as GitHub Actions secrets', async () => {
        const { service, githubPlugin } = buildService({
            plugin: {
                id: 'k8s',
                getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                getDeploymentSecrets: jest.fn().mockResolvedValue({
                    K8S_NAMESPACE: 'apps',
                    K8S_REGISTRY_KIND: 'github',
                    K8S_INGRESS_HOST: 'tools.example.com',
                }),
            },
            settings: { kubeconfig: 'apiVersion: v1\nkind: Config\n' },
        });

        await service.deploy('work-1', 'user-1', {});

        const { secrets } = captureCalls(githubPlugin);
        const byKey = Object.fromEntries(secrets.map((s: any) => [s.key, s.value]));
        expect(byKey.K8S_NAMESPACE).toBe('apps');
        expect(byKey.K8S_REGISTRY_KIND).toBe('github');
        expect(byKey.K8S_INGRESS_HOST).toBe('tools.example.com');
        // Existing standard secrets are still pushed.
        expect(byKey.TENANT_ID).toBe('work-1');
        expect(byKey.K8S_TOKEN).toBe('kubeconfig:::yaml');
        expect(byKey.DEPLOY_TOKEN).toBe('kubeconfig:::yaml');
    });

    it('pushes nothing extra for plugins without getDeploymentSecrets', async () => {
        const { service, githubPlugin } = buildService({
            plugin: { id: 'legacy' },
        });

        await service.deploy('work-1', 'user-1', {});

        const { secrets } = captureCalls(githubPlugin);
        const keys = secrets.map((s: any) => s.key).sort();
        // Only the 4 standard secrets + CRON_SECRET.
        expect(keys).toEqual(
            expect.arrayContaining([
                'CRON_SECRET',
                'DATA_REPOSITORY',
                'DEPLOY_TOKEN',
                'LEGACY_TOKEN',
                'TENANT_ID',
            ]),
        );
        // No K8S_-prefixed extras (they only come from getDeploymentSecrets).
        expect(keys.filter((k: string) => k.startsWith('K8S_INGRESS'))).toEqual([]);
    });

    describe('cleared plugin settings delete their secret (K8S_KUBE_CONTEXT & co.)', () => {
        const k8sPlugin = (
            secrets: Record<string, string>,
            extra: Record<string, unknown> = {},
        ) => ({
            id: 'k8s',
            getWorkflowFilenames: () => ['deploy_k8s.yaml'],
            getDeploymentSecrets: jest.fn().mockResolvedValue(secrets),
            getOptionalDeploymentSecretNames: () => ['K8S_KUBE_CONTEXT', 'K8S_INGRESS_CLASS'],
            ...extra,
        });
        // The registry secrets follow the registry (their own describe below);
        // these tests are about the plugin's optional secrets.
        const REGISTRY_SECRETS = new Set([
            'REGISTRY_SERVER',
            'REGISTRY_USERNAME',
            'REGISTRY_PASSWORD',
            'REGISTRY_GHCR_READ_TOKEN',
        ]);
        const deletedKeys = (gh: ReturnType<typeof buildService>['githubPlugin']) =>
            gh.deleteActionSecret.mock.calls
                .map((c: any[]) => c[0].key)
                .filter((key: string) => !REGISTRY_SECRETS.has(key))
                .sort();
        const registryDeletedKeys = (gh: ReturnType<typeof buildService>['githubPlugin']) =>
            gh.deleteActionSecret.mock.calls
                .map((c: any[]) => c[0].key)
                .filter((key: string) => REGISTRY_SECRETS.has(key))
                .sort();
        // A GHCR site with no PAT anywhere: the registry step's own deletes,
        // which a host lookup has no say in.
        const GHCR_WITHOUT_PAT_DELETES = [
            'REGISTRY_GHCR_READ_TOKEN',
            'REGISTRY_PASSWORD',
            'REGISTRY_SERVER',
            'REGISTRY_USERNAME',
        ];

        it('deletes K8S_KUBE_CONTEXT from the website repo when the context was cleared', async () => {
            const { service, githubPlugin } = buildService({
                plugin: k8sPlugin({ K8S_NAMESPACE: 'apps', K8S_INGRESS_CLASS: 'nginx' }),
                settings: { kubeconfig: 'apiVersion: v1' },
            });

            await service.deploy('work-1', 'user-1', {});

            expect(deletedKeys(githubPlugin)).toEqual(['K8S_KUBE_CONTEXT']);
            expect(githubPlugin.deleteActionSecret).toHaveBeenCalledWith(
                { key: 'K8S_KUBE_CONTEXT', owner: 'acme', repo: 'acme-site' },
                'gh-token',
            );
            // The pushed optional secret is kept, and never deleted after its push.
            const pushed = captureCalls(githubPlugin).secrets.map((s: any) => s.key);
            expect(pushed).toContain('K8S_INGRESS_CLASS');
            expect(pushed).not.toContain('K8S_KUBE_CONTEXT');
        });

        it('deletes nothing when every optional setting is set', async () => {
            const { service, githubPlugin } = buildService({
                plugin: k8sPlugin({
                    K8S_NAMESPACE: 'apps',
                    K8S_KUBE_CONTEXT: 'member-ctx',
                    K8S_INGRESS_CLASS: 'nginx',
                }),
                settings: { kubeconfig: 'apiVersion: v1' },
            });

            await service.deploy('work-1', 'user-1', {});

            expect(deletedKeys(githubPlugin)).toEqual([]);
            const byKey = Object.fromEntries(
                captureCalls(githubPlugin).secrets.map((s: any) => [s.key, s.value]),
            );
            expect(byKey.K8S_KUBE_CONTEXT).toBe('member-ctx');
        });

        it('treats an already-absent secret (false) as done and a failed delete as non-fatal', async () => {
            const errorSpy = jest
                .spyOn(Logger.prototype, 'error')
                .mockImplementation(() => undefined);
            const { service, githubPlugin } = buildService({
                plugin: k8sPlugin({ K8S_NAMESPACE: 'apps' }),
                settings: { kubeconfig: 'apiVersion: v1' },
            });
            githubPlugin.deleteActionSecret.mockImplementation(async ({ key }: { key: string }) => {
                if (key === 'K8S_INGRESS_CLASS') throw new Error('GitHub 500');
                return false;
            });

            await expect(service.deploy('work-1', 'user-1', {})).resolves.toMatchObject({
                dispatched: true,
            });

            expect(deletedKeys(githubPlugin)).toEqual(['K8S_INGRESS_CLASS', 'K8S_KUBE_CONTEXT']);
            expect(
                errorSpy.mock.calls.some((c) =>
                    String(c[0]).includes('Failed to delete cleared k8s secret K8S_INGRESS_CLASS'),
                ),
            ).toBe(true);
            errorSpy.mockRestore();
        });

        it('deletes nothing when the plugin secrets could not be computed', async () => {
            const errorSpy = jest
                .spyOn(Logger.prototype, 'error')
                .mockImplementation(() => undefined);
            const { service, githubPlugin } = buildService({
                plugin: k8sPlugin(
                    {},
                    {
                        getDeploymentSecrets: jest
                            .fn()
                            .mockRejectedValue(new Error('bad settings')),
                    },
                ),
                settings: { kubeconfig: 'apiVersion: v1' },
            });

            await service.deploy('work-1', 'user-1', {});

            expect(githubPlugin.deleteActionSecret).not.toHaveBeenCalled();
            errorSpy.mockRestore();
        });

        it('a managed tier drops a saved kube context, so its stale secret is deleted', async () => {
            const { service, githubPlugin } = buildService({
                deployProvider: 'ever-works',
                plugin: k8sPlugin(
                    {},
                    {
                        // As the real plugin: K8S_KUBE_CONTEXT only when the
                        // settings it is handed still carry a context.
                        getDeploymentSecrets: jest.fn(async (s: Record<string, unknown>) =>
                            typeof s.kubeContext === 'string' && s.kubeContext
                                ? { K8S_NAMESPACE: 'apps', K8S_KUBE_CONTEXT: s.kubeContext }
                                : { K8S_NAMESPACE: 'apps' },
                        ),
                    },
                ),
                settings: { kubeconfig: 'apiVersion: v1', kubeContext: 'member-ctx' },
            });

            await service.deploy('work-1', 'user-1', {});

            const pushed = captureCalls(githubPlugin).secrets.map((s: any) => s.key);
            expect(pushed).not.toContain('K8S_KUBE_CONTEXT');
            expect(deletedKeys(githubPlugin)).toContain('K8S_KUBE_CONTEXT');
        });

        it('deletes nothing when pushing the plugin secrets failed', async () => {
            const errorSpy = jest
                .spyOn(Logger.prototype, 'error')
                .mockImplementation(() => undefined);
            const { service, githubPlugin } = buildService({
                plugin: k8sPlugin({ K8S_NAMESPACE: 'apps' }),
                settings: { kubeconfig: 'apiVersion: v1' },
            });
            githubPlugin.setActionSecret.mockImplementation(async ({ key }: { key: string }) => {
                if (key === 'K8S_NAMESPACE') throw new Error('GitHub 500');
            });

            await service.deploy('work-1', 'user-1', {});

            expect(deletedKeys(githubPlugin)).toEqual([]);
            errorSpy.mockRestore();
        });

        it('keeps the optional secrets when the custom-domain lookup failed (K8S_EXTRA_HOSTS may still be in use)', async () => {
            const warnSpy = jest
                .spyOn(Logger.prototype, 'warn')
                .mockImplementation(() => undefined);
            const { service, githubPlugin, customDomainRepository } = buildService({
                plugin: k8sPlugin({ K8S_NAMESPACE: 'apps' }),
                settings: { kubeconfig: 'apiVersion: v1' },
            });
            customDomainRepository.findByWork.mockRejectedValueOnce(new Error('db down'));

            await expect(service.deploy('work-1', 'user-1', {})).resolves.toMatchObject({
                dispatched: true,
            });

            expect(deletedKeys(githubPlugin)).toEqual([]);
            expect(registryDeletedKeys(githubPlugin)).toEqual(GHCR_WITHOUT_PAT_DELETES);
            expect(
                warnSpy.mock.calls.some((c) =>
                    String(c[0]).includes("k8s's optional secrets on acme/acme-site are kept"),
                ),
            ).toBe(true);
            warnSpy.mockRestore();
        });

        it('a k8s-works-shared deploy also drops a saved kube context, so its stale secret is deleted', async () => {
            process.env.EVER_WORKS_K8S_WORKS_SHARED_KUBECONFIG = 'shared-yaml';
            try {
                const { service, githubPlugin } = buildService({
                    deployProvider: 'k8s',
                    websiteOwner: 'ever-works-cloud',
                    plugin: k8sPlugin(
                        {},
                        {
                            getDeploymentSecrets: jest.fn(async (s: Record<string, unknown>) =>
                                typeof s.kubeContext === 'string' && s.kubeContext
                                    ? { K8S_NAMESPACE: 'apps', K8S_KUBE_CONTEXT: s.kubeContext }
                                    : { K8S_NAMESPACE: 'apps' },
                            ),
                        },
                    ),
                    settings: { clusterSource: 'k8s-works-shared', kubeContext: 'member-ctx' },
                });

                await service.deploy('work-1', 'user-1', {});

                const pushed = captureCalls(githubPlugin).secrets.map((s: any) => s.key);
                expect(pushed).not.toContain('K8S_KUBE_CONTEXT');
                expect(deletedKeys(githubPlugin)).toContain('K8S_KUBE_CONTEXT');
            } finally {
                delete process.env.EVER_WORKS_K8S_WORKS_SHARED_KUBECONFIG;
            }
        });

        it('keeps the optional secrets when the managed-subdomain allocator failed (flag ON)', async () => {
            process.env.K8S_MANAGED_SUBDOMAIN = 'true';
            process.env.EVER_WORKS_DEPLOY_LB_HOSTNAME = 'lb.ever.works';
            const errorSpy = jest
                .spyOn(Logger.prototype, 'error')
                .mockImplementation(() => undefined);
            try {
                const { service, githubPlugin, dnsService, subdomainAllocator } = buildService({
                    deployProvider: 'k8s',
                    plugin: k8sPlugin({ K8S_NAMESPACE: 'apps' }),
                    settings: { kubeconfig: 'apiVersion: v1' },
                });
                (dnsService.getProvider as jest.Mock).mockReturnValue({
                    ensureRecord: jest.fn().mockResolvedValue(undefined),
                });
                subdomainAllocator.allocate.mockRejectedValueOnce(new Error('db down'));

                await service.deploy('work-1', 'user-1', {});

                expect(subdomainAllocator.allocate).toHaveBeenCalled();
                expect(deletedKeys(githubPlugin)).toEqual([]);
                expect(registryDeletedKeys(githubPlugin)).toEqual(GHCR_WITHOUT_PAT_DELETES);
            } finally {
                errorSpy.mockRestore();
                delete process.env.K8S_MANAGED_SUBDOMAIN;
                delete process.env.EVER_WORKS_DEPLOY_LB_HOSTNAME;
            }
        });

        it('deletes nothing for a plugin that lists no optional secrets', async () => {
            const { service, githubPlugin } = buildService({
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({ K8S_NAMESPACE: 'apps' }),
                },
                settings: { kubeconfig: 'apiVersion: v1' },
            });

            await service.deploy('work-1', 'user-1', {});

            expect(deletedKeys(githubPlugin)).toEqual([]);
        });
    });

    describe('Activity Feed dual-mode sync secrets (EW-120)', () => {
        const originalUrl = process.env.PLATFORM_API_URL;
        const originalToken = process.env.PLATFORM_API_SECRET_TOKEN;

        afterEach(() => {
            process.env.PLATFORM_API_URL = originalUrl;
            process.env.PLATFORM_API_SECRET_TOKEN = originalToken;
        });

        it('always pushes WORK_ID alongside TENANT_ID (regardless of sync mode)', async () => {
            const { service, githubPlugin } = buildService({
                plugin: { id: 'legacy' },
                activitySyncMode: 'disabled',
            });

            await service.deploy('work-1', 'user-1', {});

            const { secrets } = captureCalls(githubPlugin);
            const byKey = Object.fromEntries(secrets.map((s: any) => [s.key, s.value]));
            expect(byKey.TENANT_ID).toBe('work-1');
            expect(byKey.WORK_ID).toBe('work-1');
        });

        describe('push mode', () => {
            it('pushes PLATFORM_API_URL + PLATFORM_API_SECRET_TOKEN when env vars are set', async () => {
                process.env.PLATFORM_API_URL = 'https://api.ever.works';
                process.env.PLATFORM_API_SECRET_TOKEN = 'platform-shared-secret-value-32x';

                const { service, githubPlugin, platformSyncSecretService } = buildService({
                    plugin: { id: 'legacy' },
                    activitySyncMode: 'push',
                });

                await service.deploy('work-1', 'user-1', {});

                const { secrets } = captureCalls(githubPlugin);
                const byKey = Object.fromEntries(secrets.map((s: any) => [s.key, s.value]));
                expect(byKey.PLATFORM_API_URL).toBe('https://api.ever.works');
                expect(byKey.PLATFORM_API_SECRET_TOKEN).toBe('platform-shared-secret-value-32x');
                // Push-mode deploys must never invoke the per-Work HMAC secret service.
                expect(platformSyncSecretService.getOrGenerate).not.toHaveBeenCalled();
            });

            it('skips the PLATFORM_API_* push when env vars are not configured', async () => {
                delete process.env.PLATFORM_API_URL;
                delete process.env.PLATFORM_API_SECRET_TOKEN;

                const { service, githubPlugin } = buildService({
                    plugin: { id: 'legacy' },
                    activitySyncMode: 'push',
                });

                await service.deploy('work-1', 'user-1', {});

                const keys = captureCalls(githubPlugin).secrets.map((s: any) => s.key);
                expect(keys).not.toContain('PLATFORM_API_URL');
                expect(keys).not.toContain('PLATFORM_API_SECRET_TOKEN');
                // Deploy succeeds regardless — WORK_ID + TENANT_ID landed.
                expect(keys).toContain('WORK_ID');
            });
        });

        describe('pull mode', () => {
            it('pushes PLATFORM_SYNC_SECRET (per-Work HMAC) via the secret service', async () => {
                const { service, githubPlugin, platformSyncSecretService } = buildService({
                    plugin: { id: 'legacy' },
                    activitySyncMode: 'pull',
                });

                await service.deploy('work-1', 'user-1', {});

                expect(platformSyncSecretService.getOrGenerate).toHaveBeenCalledWith('work-1');
                const byKey = Object.fromEntries(
                    captureCalls(githubPlugin).secrets.map((s: any) => [s.key, s.value]),
                );
                expect(byKey.PLATFORM_SYNC_SECRET).toBe('hex'.repeat(21) + 'h');
                // Pull-mode deploys must never push the push-mode bearer.
                expect(byKey.PLATFORM_API_SECRET_TOKEN).toBeUndefined();
            });

            it('still completes the deploy when secret service throws', async () => {
                const { service, platformSyncSecretService } = buildService({
                    plugin: { id: 'legacy' },
                    activitySyncMode: 'pull',
                });
                platformSyncSecretService.getOrGenerate.mockRejectedValueOnce(
                    new Error('encryption key missing'),
                );

                await expect(service.deploy('work-1', 'user-1', {})).resolves.toBeDefined();
            });
        });

        describe('disabled mode', () => {
            it('pushes neither PLATFORM_API_* nor PLATFORM_SYNC_SECRET', async () => {
                // Set env vars too — disabled mode must skip regardless of platform config.
                process.env.PLATFORM_API_URL = 'https://api.ever.works';
                process.env.PLATFORM_API_SECRET_TOKEN = 'platform-shared-secret-value-32x';

                const { service, githubPlugin, platformSyncSecretService } = buildService({
                    plugin: { id: 'legacy' },
                    activitySyncMode: 'disabled',
                });

                await service.deploy('work-1', 'user-1', {});

                const keys = captureCalls(githubPlugin).secrets.map((s: any) => s.key);
                expect(keys).not.toContain('PLATFORM_API_URL');
                expect(keys).not.toContain('PLATFORM_API_SECRET_TOKEN');
                expect(keys).not.toContain('PLATFORM_SYNC_SECRET');
                expect(platformSyncSecretService.getOrGenerate).not.toHaveBeenCalled();
            });
        });
    });

    it('does not leak the plugin token (kubeconfig) into pushed secret values from getDeploymentSecrets', async () => {
        const kubeconfigYaml = 'apiVersion: v1\nkind: Config\nusers:\n  - token: leaked-12345';
        const { service, githubPlugin } = buildService({
            plugin: {
                id: 'k8s',
                getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                // Hostile plugin returns the token by mistake — the deploy
                // service still pushes it (this is on the plugin, not us)
                // but our standard secrets path should never include it
                // anywhere unexpected. This test pins the boundary.
                getDeploymentSecrets: jest.fn().mockResolvedValue({ K8S_NAMESPACE: 'apps' }),
            },
            settings: { kubeconfig: kubeconfigYaml },
            token: kubeconfigYaml,
        });

        await service.deploy('work-1', 'user-1', {});

        const { secrets, variables } = captureCalls(githubPlugin);
        const namespaceSecret = secrets.find((s: any) => s.key === 'K8S_NAMESPACE');
        expect(namespaceSecret?.value).toBe('apps');
        // Vars never carry the kubeconfig.
        const allVarValues = variables.map((v: any) => v.value).join('\n');
        expect(allVarValues).not.toContain('leaked-12345');
    });

    describe('Kubernetes GHCR pull token (bug D)', () => {
        it('pushes REGISTRY_GHCR_READ_TOKEN when deployProvider=k8s and the user has saved a PAT', async () => {
            const { service, githubPlugin, deployFacade } = buildService({
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                githubPluginSettings: { readPackagesPat: 'ghp_fine_grained_pat_value' },
            });

            await service.deploy('work-1', 'user-1', {});

            // The facade was asked for the GitHub plugin's settings, not just
            // the deploy plugin's — that's the cross-plugin read this flow
            // requires.
            expect(deployFacade.getOtherPluginSettings).toHaveBeenCalledWith('github', {
                userId: 'user-1',
                workId: 'work-1',
            });

            const { secrets } = captureCalls(githubPlugin);
            const pat = secrets.find((s: any) => s.key === 'REGISTRY_GHCR_READ_TOKEN');
            expect(pat?.value).toBe('ghp_fine_grained_pat_value');
        });

        it('does NOT push REGISTRY_GHCR_READ_TOKEN when no PAT is saved', async () => {
            const { service, githubPlugin, deployFacade } = buildService({
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                githubPluginSettings: {},
            });

            await service.deploy('work-1', 'user-1', {});

            expect(deployFacade.getOtherPluginSettings).toHaveBeenCalledTimes(1);
            const { secrets } = captureCalls(githubPlugin);
            expect(secrets.find((s: any) => s.key === 'REGISTRY_GHCR_READ_TOKEN')).toBeUndefined();
        });

        it('skips the cross-plugin read entirely for non-k8s providers', async () => {
            const { service, githubPlugin, deployFacade } = buildService({
                deployProvider: 'vercel',
                plugin: {
                    id: 'vercel',
                    getWorkflowFilenames: () => ['deploy_vercel.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                githubPluginSettings: { readPackagesPat: 'should-not-be-pushed' },
            });

            await service.deploy('work-1', 'user-1', {});

            // Vercel doesn't need a packages PAT — the cross-plugin read is
            // a no-op for non-k8s flows so we don't even ask.
            expect(deployFacade.getOtherPluginSettings).not.toHaveBeenCalled();
            const { secrets } = captureCalls(githubPlugin);
            expect(secrets.find((s: any) => s.key === 'REGISTRY_GHCR_READ_TOKEN')).toBeUndefined();
        });

        it('does not block the deploy when the GitHub plugin settings lookup throws', async () => {
            const { service, githubPlugin, deployFacade } = buildService({
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
            });
            deployFacade.getOtherPluginSettings.mockRejectedValueOnce(new Error('boom'));

            await expect(service.deploy('work-1', 'user-1', {})).resolves.toMatchObject({
                dispatched: true,
                deploymentId: 'deployment-1',
            });

            // Deploy still ran — the standard k8s secrets were pushed.
            const { secrets } = captureCalls(githubPlugin);
            expect(secrets.find((s: any) => s.key === 'K8S_TOKEN')).toBeDefined();
        });

        it('trims whitespace and treats blank/whitespace-only PATs as missing', async () => {
            const { service, githubPlugin } = buildService({
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                githubPluginSettings: { readPackagesPat: '   \n\t ' },
            });

            await service.deploy('work-1', 'user-1', {});

            const { secrets } = captureCalls(githubPlugin);
            expect(secrets.find((s: any) => s.key === 'REGISTRY_GHCR_READ_TOKEN')).toBeUndefined();
        });

        it('uses readPackagesPatOwner as REGISTRY_USERNAME when a user classic PAT is saved', async () => {
            const { service, githubPlugin } = buildService({
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                githubPluginSettings: {
                    readPackagesPatClassic: 'ghp_classic_user_pat',
                    readPackagesPatOwner: 'octocat',
                },
            });

            await service.deploy('work-1', 'user-1', {});

            const { secrets } = captureCalls(githubPlugin);
            const byKey = Object.fromEntries(secrets.map((s: any) => [s.key, s.value]));
            expect(byKey.REGISTRY_PASSWORD).toBe('ghp_classic_user_pat');
            expect(byKey.REGISTRY_USERNAME).toBe('octocat');
        });

        it('falls back to x-access-token instead of a blank platform username for user classic PATs', async () => {
            const { service, githubPlugin } = buildService({
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                githubPluginSettings: { readPackagesPatClassic: 'ghp_classic_user_pat' },
            });

            await service.deploy('work-1', 'user-1', {});

            const { secrets } = captureCalls(githubPlugin);
            const byKey = Object.fromEntries(secrets.map((s: any) => [s.key, s.value]));
            expect(byKey.REGISTRY_PASSWORD).toBe('ghp_classic_user_pat');
            expect(byKey.REGISTRY_USERNAME).toBe('x-access-token');
        });
    });

    describe('registry secrets follow the current registry (REGISTRY_* + REGISTRY_GHCR_READ_TOKEN)', () => {
        const k8sWithRegistry = (secrets: Record<string, string>) => ({
            id: 'k8s',
            getWorkflowFilenames: () => ['deploy_k8s.yaml'],
            getDeploymentSecrets: jest
                .fn()
                .mockResolvedValue({ K8S_NAMESPACE: 'apps', ...secrets }),
        });
        const DOCKERHUB = {
            K8S_REGISTRY_KIND: 'dockerhub',
            REGISTRY_USERNAME: 'acme',
            REGISTRY_PASSWORD: 'dockerhub-password',
        };
        const GENERIC = {
            K8S_REGISTRY_KIND: 'generic',
            REGISTRY_SERVER: 'registry.example.com',
            REGISTRY_USERNAME: 'acme',
            REGISTRY_PASSWORD: 'generic-password',
        };
        const pushedValues = (gh: ReturnType<typeof buildService>['githubPlugin'], key: string) =>
            gh.setActionSecret.mock.calls
                .map((c: any[]) => c[0])
                .filter((s: any) => s.key === key)
                .map((s: any) => s.value);
        const deletedKeys = (gh: ReturnType<typeof buildService>['githubPlugin']) =>
            gh.deleteActionSecret.mock.calls.map((c: any[]) => c[0].key).sort();

        it('keeps a Docker Hub login: a saved GHCR PAT no longer overwrites it', async () => {
            const { service, githubPlugin, deployFacade } = buildService({
                plugin: k8sWithRegistry(DOCKERHUB),
                settings: { kubeconfig: 'apiVersion: v1' },
                githubPluginSettings: {
                    readPackagesPatClassic: 'ghp_classic_user_pat',
                    readPackagesPatOwner: 'octocat',
                    readPackagesPat: 'github_pat_fine',
                },
            });

            await service.deploy('work-1', 'user-1', {});

            expect(pushedValues(githubPlugin, 'REGISTRY_PASSWORD')).toEqual(['dockerhub-password']);
            expect(pushedValues(githubPlugin, 'REGISTRY_USERNAME')).toEqual(['acme']);
            expect(pushedValues(githubPlugin, 'REGISTRY_GHCR_READ_TOKEN')).toEqual([]);
            // A Docker Hub registry has no server and no use for the GHCR token.
            expect(deletedKeys(githubPlugin)).toEqual([
                'REGISTRY_GHCR_READ_TOKEN',
                'REGISTRY_SERVER',
            ]);
            // Nothing GHCR to resolve, so the GitHub settings are not read.
            expect(deployFacade.getOtherPluginSettings).not.toHaveBeenCalled();
        });

        it("keeps a generic registry's server and login, and drops only the GHCR token", async () => {
            const { service, githubPlugin } = buildService({
                plugin: k8sWithRegistry(GENERIC),
                settings: { kubeconfig: 'apiVersion: v1' },
                githubPluginSettings: { readPackagesPatClassic: 'ghp_classic_user_pat' },
            });

            await service.deploy('work-1', 'user-1', {});

            expect(pushedValues(githubPlugin, 'REGISTRY_SERVER')).toEqual(['registry.example.com']);
            expect(pushedValues(githubPlugin, 'REGISTRY_PASSWORD')).toEqual(['generic-password']);
            expect(deletedKeys(githubPlugin)).toEqual(['REGISTRY_GHCR_READ_TOKEN']);
        });

        it('after a switch to GHCR: the GHCR PAT replaces the old login and the old server goes', async () => {
            const { service, githubPlugin } = buildService({
                plugin: k8sWithRegistry({ K8S_REGISTRY_KIND: 'github' }),
                settings: { kubeconfig: 'apiVersion: v1' },
                githubPluginSettings: {
                    readPackagesPatClassic: 'ghp_classic_user_pat',
                    readPackagesPatOwner: 'octocat',
                },
            });

            await service.deploy('work-1', 'user-1', {});

            expect(pushedValues(githubPlugin, 'REGISTRY_PASSWORD')).toEqual([
                'ghp_classic_user_pat',
            ]);
            expect(pushedValues(githubPlugin, 'REGISTRY_USERNAME')).toEqual(['octocat']);
            expect(deletedKeys(githubPlugin)).toEqual([
                'REGISTRY_GHCR_READ_TOKEN',
                'REGISTRY_SERVER',
            ]);
        });

        it('GHCR with no PAT anywhere deletes the login, so the workflow pulls with its own GITHUB_TOKEN', async () => {
            const { service, githubPlugin } = buildService({
                // No K8S_REGISTRY_KIND: the plugin's default, GHCR.
                plugin: k8sWithRegistry({}),
                settings: { kubeconfig: 'apiVersion: v1' },
                githubPluginSettings: {},
            });

            await service.deploy('work-1', 'user-1', {});

            expect(pushedValues(githubPlugin, 'REGISTRY_PASSWORD')).toEqual([]);
            expect(deletedKeys(githubPlugin)).toEqual([
                'REGISTRY_GHCR_READ_TOKEN',
                'REGISTRY_PASSWORD',
                'REGISTRY_SERVER',
                'REGISTRY_USERNAME',
            ]);
        });

        it('GHCR with only a fine-grained PAT writes REGISTRY_GHCR_READ_TOKEN and drops a stale login', async () => {
            const { service, githubPlugin } = buildService({
                plugin: k8sWithRegistry({ K8S_REGISTRY_KIND: 'github' }),
                settings: { kubeconfig: 'apiVersion: v1' },
                githubPluginSettings: { readPackagesPat: 'github_pat_fine' },
            });

            await service.deploy('work-1', 'user-1', {});

            expect(pushedValues(githubPlugin, 'REGISTRY_GHCR_READ_TOKEN')).toEqual([
                'github_pat_fine',
            ]);
            expect(deletedKeys(githubPlugin)).toEqual([
                'REGISTRY_PASSWORD',
                'REGISTRY_SERVER',
                'REGISTRY_USERNAME',
            ]);
        });

        it('never pushes a secret name GitHub refuses (GITHUB_ prefix)', async () => {
            const { service, githubPlugin } = buildService({
                plugin: k8sWithRegistry({ K8S_REGISTRY_KIND: 'github' }),
                settings: { kubeconfig: 'apiVersion: v1' },
                githubPluginSettings: { readPackagesPat: 'gho_oauth_read_packages' },
            });

            await service.deploy('work-1', 'user-1', {});

            const names = githubPlugin.setActionSecret.mock.calls.map((c: any[]) => c[0].key);
            expect(names.filter((name: string) => name.startsWith('GITHUB_'))).toEqual([]);
            expect(names).toContain('REGISTRY_GHCR_READ_TOKEN');
        });

        describe('only registry secrets the platform wrote are deleted', () => {
            const recordOnRow = (repo: ReturnType<typeof buildService>['deploymentRepository']) =>
                repo.create.mock.calls[0][0].platformRegistrySecrets;
            const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

            it('for a Work with no record yet deletes only the read token (a platform-only name), and records what it writes', async () => {
                const { service, githubPlugin, deploymentRepository } = buildService({
                    plugin: k8sWithRegistry({ K8S_REGISTRY_KIND: 'github' }),
                    settings: { kubeconfig: 'apiVersion: v1' },
                    githubPluginSettings: {
                        readPackagesPatClassic: 'ghp_classic_user_pat',
                        readPackagesPatOwner: 'octocat',
                    },
                    registryRecord: null,
                });

                await service.deploy('work-1', 'user-1', {});

                expect(pushedValues(githubPlugin, 'REGISTRY_PASSWORD')).toEqual([
                    'ghp_classic_user_pat',
                ]);
                // REGISTRY_SERVER may be set by hand: kept. The read token is
                // checked against this deploy's time, so one set by hand later
                // would be kept.
                expect(deletedKeys(githubPlugin)).toEqual(['REGISTRY_GHCR_READ_TOKEN']);
                expect(githubPlugin.getActionSecretUpdatedAt).toHaveBeenCalledWith(
                    expect.objectContaining({ key: 'REGISTRY_GHCR_READ_TOKEN' }),
                    expect.anything(),
                );
                const record = recordOnRow(deploymentRepository);
                expect(Object.keys(record)).toEqual(['REGISTRY_PASSWORD', 'REGISTRY_USERNAME']);
                expect(record.REGISTRY_PASSWORD).toMatch(ISO);
            });

            it('deletes a name the platform wrote and keeps one it did not', async () => {
                const { service, githubPlugin, deploymentRepository } = buildService({
                    // No PAT anywhere: all three GHCR names and the server are unused.
                    plugin: k8sWithRegistry({}),
                    settings: { kubeconfig: 'apiVersion: v1' },
                    githubPluginSettings: {},
                    registryRecord: { REGISTRY_PASSWORD: '', REGISTRY_USERNAME: '' },
                });

                await service.deploy('work-1', 'user-1', {});

                // REGISTRY_SERVER and REGISTRY_GHCR_READ_TOKEN were not the platform's.
                expect(deletedKeys(githubPlugin)).toEqual([
                    'REGISTRY_PASSWORD',
                    'REGISTRY_USERNAME',
                ]);
                expect(recordOnRow(deploymentRepository)).toEqual({});
            });

            describe('a name the platform wrote at a known time', () => {
                const WRITTEN = '2026-11-30T10:00:00.000Z';
                const deployWith = async (updatedAt: string | null | Error) => {
                    const built = buildService({
                        plugin: k8sWithRegistry({}),
                        settings: { kubeconfig: 'apiVersion: v1' },
                        githubPluginSettings: {},
                        registryRecord: { REGISTRY_PASSWORD: WRITTEN },
                    });
                    if (updatedAt instanceof Error) {
                        built.githubPlugin.getActionSecretUpdatedAt.mockRejectedValue(updatedAt);
                    } else {
                        built.githubPlugin.getActionSecretUpdatedAt.mockResolvedValue(updatedAt);
                    }
                    await built.service.deploy('work-1', 'user-1', {});
                    return built;
                };

                it('is deleted when GitHub says it has not changed since', async () => {
                    const { githubPlugin, deploymentRepository } =
                        await deployWith('2026-11-30T10:00:30Z');

                    expect(githubPlugin.getActionSecretUpdatedAt).toHaveBeenCalledWith(
                        expect.objectContaining({ key: 'REGISTRY_PASSWORD' }),
                        expect.anything(),
                    );
                    expect(deletedKeys(githubPlugin)).toEqual(['REGISTRY_PASSWORD']);
                    expect(recordOnRow(deploymentRepository)).toEqual({});
                });

                it('is kept, and leaves the record, when it changed after the platform wrote it (set by hand)', async () => {
                    const { githubPlugin, deploymentRepository } =
                        await deployWith('2026-11-30T12:00:00Z');

                    expect(deletedKeys(githubPlugin)).toEqual([]);
                    expect(recordOnRow(deploymentRepository)).toEqual({});
                });

                it('is kept, and stays recorded, when the check fails', async () => {
                    const { githubPlugin, deploymentRepository } = await deployWith(
                        new Error('GitHub 502'),
                    );

                    expect(deletedKeys(githubPlugin)).toEqual([]);
                    expect(recordOnRow(deploymentRepository)).toEqual({
                        REGISTRY_PASSWORD: WRITTEN,
                    });
                });

                it('is kept, and stays recorded, when GitHub answers a time it cannot read', async () => {
                    const { githubPlugin, deploymentRepository } = await deployWith('not a time');

                    expect(deletedKeys(githubPlugin)).toEqual([]);
                    expect(recordOnRow(deploymentRepository)).toEqual({
                        REGISTRY_PASSWORD: WRITTEN,
                    });
                });

                it('is kept when the loaded GitHub plugin cannot read updated_at (older build)', async () => {
                    const built = buildService({
                        plugin: k8sWithRegistry({}),
                        settings: { kubeconfig: 'apiVersion: v1' },
                        githubPluginSettings: {},
                        registryRecord: { REGISTRY_PASSWORD: WRITTEN },
                    });
                    delete (built.githubPlugin as Record<string, unknown>).getActionSecretUpdatedAt;

                    await built.service.deploy('work-1', 'user-1', {});

                    expect(deletedKeys(built.githubPlugin)).toEqual([]);
                    expect(recordOnRow(built.deploymentRepository)).toEqual({
                        REGISTRY_PASSWORD: WRITTEN,
                    });
                });

                it('leaves the record without a delete when it is already gone', async () => {
                    const { githubPlugin, deploymentRepository } = await deployWith(null);

                    expect(deletedKeys(githubPlugin)).toEqual([]);
                    expect(recordOnRow(deploymentRepository)).toEqual({});
                });
            });

            it('keeps a name in the record when its delete fails, so a later deploy tries again', async () => {
                const { service, githubPlugin, deploymentRepository } = buildService({
                    plugin: k8sWithRegistry({}),
                    settings: { kubeconfig: 'apiVersion: v1' },
                    githubPluginSettings: {},
                    registryRecord: { REGISTRY_PASSWORD: '', REGISTRY_USERNAME: '' },
                });
                githubPlugin.deleteActionSecret.mockImplementation(
                    async (input: { key: string }) => {
                        if (input.key === 'REGISTRY_PASSWORD') throw new Error('GitHub 502');
                        return true;
                    },
                );

                await service.deploy('work-1', 'user-1', {});

                expect(recordOnRow(deploymentRepository)).toEqual({ REGISTRY_PASSWORD: '' });
            });

            it('treats an already-absent secret (404 on delete) as gone', async () => {
                const { service, githubPlugin, deploymentRepository } = buildService({
                    plugin: k8sWithRegistry({}),
                    settings: { kubeconfig: 'apiVersion: v1' },
                    githubPluginSettings: {},
                    registryRecord: { REGISTRY_PASSWORD: '' },
                });
                githubPlugin.deleteActionSecret.mockResolvedValue(false);

                await service.deploy('work-1', 'user-1', {});

                expect(recordOnRow(deploymentRepository)).toEqual({});
            });

            it('does not record a name whose write failed (what is there may be set by hand)', async () => {
                const { service, githubPlugin, deploymentRepository } = buildService({
                    plugin: k8sWithRegistry({ K8S_REGISTRY_KIND: 'github' }),
                    settings: { kubeconfig: 'apiVersion: v1' },
                    githubPluginSettings: {
                        readPackagesPatClassic: 'ghp_classic_user_pat',
                        readPackagesPatOwner: 'octocat',
                    },
                    registryRecord: {},
                });
                githubPlugin.setActionSecret.mockImplementation(async (input: { key: string }) => {
                    if (input.key === 'REGISTRY_USERNAME') throw new Error('GitHub 502');
                });

                await service.deploy('work-1', 'user-1', {});

                expect(Object.keys(recordOnRow(deploymentRepository))).toEqual([
                    'REGISTRY_PASSWORD',
                ]);
            });

            it('deletes nothing and records nothing when the record cannot be read', async () => {
                const { service, githubPlugin, deploymentRepository } = buildService({
                    plugin: k8sWithRegistry({}),
                    settings: { kubeconfig: 'apiVersion: v1' },
                    githubPluginSettings: { readPackagesPatClassic: 'ghp_classic_user_pat' },
                    registryRecord: new Error('db down'),
                });

                await service.deploy('work-1', 'user-1', {});

                // Writes still happen (the platform owns that value now).
                expect(pushedValues(githubPlugin, 'REGISTRY_PASSWORD')).toEqual([
                    'ghp_classic_user_pat',
                ]);
                expect(deletedKeys(githubPlugin)).toEqual([]);
                expect(recordOnRow(deploymentRepository)).toBeNull();
            });

            it('keeps the GHCR names (record carried) when the GitHub settings cannot be read, and still drops a recorded server', async () => {
                const { service, githubPlugin, deploymentRepository, deployFacade } = buildService({
                    plugin: k8sWithRegistry({ K8S_REGISTRY_KIND: 'github' }),
                    settings: { kubeconfig: 'apiVersion: v1' },
                    registryRecord: { REGISTRY_PASSWORD: '', REGISTRY_SERVER: '' },
                });
                deployFacade.getOtherPluginSettings.mockImplementation(async (pluginId: string) => {
                    if (pluginId === 'github') throw new Error('settings down');
                    return {};
                });

                await service.deploy('work-1', 'user-1', {});

                expect(deletedKeys(githubPlugin)).toEqual(['REGISTRY_SERVER']);
                expect(recordOnRow(deploymentRepository)).toEqual({ REGISTRY_PASSWORD: '' });
            });

            it("records a Docker Hub login the plugin pushed, and deletes only the platform's unused names", async () => {
                const { service, githubPlugin, deploymentRepository } = buildService({
                    plugin: k8sWithRegistry(DOCKERHUB),
                    settings: { kubeconfig: 'apiVersion: v1' },
                    githubPluginSettings: {},
                    registryRecord: { REGISTRY_GHCR_READ_TOKEN: '' },
                });

                await service.deploy('work-1', 'user-1', {});

                expect(deletedKeys(githubPlugin)).toEqual(['REGISTRY_GHCR_READ_TOKEN']);
                expect(Object.keys(recordOnRow(deploymentRepository))).toEqual([
                    'REGISTRY_PASSWORD',
                    'REGISTRY_USERNAME',
                ]);
            });

            it('a later GHCR deploy cleans up the login a generic registry deploy recorded', async () => {
                const first = buildService({
                    plugin: k8sWithRegistry(GENERIC),
                    settings: { kubeconfig: 'apiVersion: v1' },
                    githubPluginSettings: {},
                    registryRecord: null,
                });
                await first.service.deploy('work-1', 'user-1', {});
                const afterGeneric = recordOnRow(first.deploymentRepository);
                expect(Object.keys(afterGeneric)).toEqual([
                    'REGISTRY_PASSWORD',
                    'REGISTRY_SERVER',
                    'REGISTRY_USERNAME',
                ]);

                const second = buildService({
                    plugin: k8sWithRegistry({}),
                    settings: { kubeconfig: 'apiVersion: v1' },
                    githubPluginSettings: {},
                    registryRecord: afterGeneric,
                });
                // GitHub's updated_at is the time the platform wrote them.
                second.githubPlugin.getActionSecretUpdatedAt.mockResolvedValue(
                    afterGeneric.REGISTRY_SERVER,
                );
                await second.service.deploy('work-1', 'user-1', {});

                expect(deletedKeys(second.githubPlugin)).toEqual([
                    'REGISTRY_PASSWORD',
                    'REGISTRY_SERVER',
                    'REGISTRY_USERNAME',
                ]);
                expect(recordOnRow(second.deploymentRepository)).toEqual({});
            });

            it('carries the record forward when the plugin secrets failed (registry unknown)', async () => {
                const { service, githubPlugin, deploymentRepository } = buildService({
                    plugin: {
                        ...k8sWithRegistry({}),
                        getDeploymentSecrets: jest
                            .fn()
                            .mockRejectedValue(new Error('bad settings')),
                    },
                    settings: { kubeconfig: 'apiVersion: v1' },
                    githubPluginSettings: {},
                    registryRecord: { REGISTRY_PASSWORD: '' },
                });

                await service.deploy('work-1', 'user-1', {});

                expect(deletedKeys(githubPlugin)).toEqual([]);
                expect(recordOnRow(deploymentRepository)).toEqual({ REGISTRY_PASSWORD: '' });
            });

            it('records the registry names a partly failed plugin push did land, and deletes nothing', async () => {
                const { service, githubPlugin, deploymentRepository } = buildService({
                    plugin: k8sWithRegistry(DOCKERHUB),
                    settings: { kubeconfig: 'apiVersion: v1' },
                    githubPluginSettings: {},
                    registryRecord: { REGISTRY_GHCR_READ_TOKEN: '' },
                });
                githubPlugin.setActionSecret.mockImplementation(async (input: { key: string }) => {
                    if (input.key === 'REGISTRY_USERNAME') throw new Error('GitHub 502');
                });

                await service.deploy('work-1', 'user-1', {});

                expect(deletedKeys(githubPlugin)).toEqual([]);
                expect(Object.keys(recordOnRow(deploymentRepository))).toEqual([
                    'REGISTRY_GHCR_READ_TOKEN',
                    'REGISTRY_PASSWORD',
                ]);
            });

            it('records nothing for a provider other than k8s', async () => {
                const { service, deploymentRepository } = buildService({
                    plugin: { id: 'vercel' },
                    deployProvider: 'vercel',
                });

                await service.deploy('work-1', 'user-1', {});

                expect(recordOnRow(deploymentRepository)).toBeNull();
                expect(
                    deploymentRepository.findLatestPlatformRegistrySecrets,
                ).not.toHaveBeenCalled();
            });
        });

        describe('a read-packages token GitHub reports broader than read:packages', () => {
            const scopeCheck = (status: string, extraScopes: string[] = []) => ({
                check: jest.fn().mockResolvedValue({ status, extraScopes }),
            });

            it('is not pushed: REGISTRY_GHCR_READ_TOKEN is deleted, as for a member without one', async () => {
                const readPackagesTokenScope = scopeCheck('broader', ['write:packages']);
                const { service, githubPlugin } = buildService({
                    plugin: k8sWithRegistry({ K8S_REGISTRY_KIND: 'github' }),
                    settings: { kubeconfig: 'apiVersion: v1' },
                    githubPluginSettings: { readPackagesPat: 'gho_old_connect_token' },
                    readPackagesTokenScope,
                });

                await service.deploy('work-1', 'user-1', {});

                expect(readPackagesTokenScope.check).toHaveBeenCalledWith('gho_old_connect_token');
                expect(pushedValues(githubPlugin, 'REGISTRY_GHCR_READ_TOKEN')).toEqual([]);
                const pushed = githubPlugin.setActionSecret.mock.calls.map(
                    (c: any[]) => c[0].value,
                );
                expect(pushed).not.toContain('gho_old_connect_token');
                expect(deletedKeys(githubPlugin)).toEqual([
                    'REGISTRY_GHCR_READ_TOKEN',
                    'REGISTRY_PASSWORD',
                    'REGISTRY_SERVER',
                    'REGISTRY_USERNAME',
                ]);
            });

            it.each(['within', 'not-reported', 'unknown'])(
                'is pushed as before when the check answers %s',
                async (status) => {
                    const { service, githubPlugin } = buildService({
                        plugin: k8sWithRegistry({ K8S_REGISTRY_KIND: 'github' }),
                        settings: { kubeconfig: 'apiVersion: v1' },
                        githubPluginSettings: { readPackagesPat: 'gho_read_packages_token' },
                        readPackagesTokenScope: scopeCheck(status),
                    });

                    await service.deploy('work-1', 'user-1', {});

                    expect(pushedValues(githubPlugin, 'REGISTRY_GHCR_READ_TOKEN')).toEqual([
                        'gho_read_packages_token',
                    ]);
                },
            );

            it('is not even checked next to a usable classic PAT (it would not be pushed anyway)', async () => {
                const readPackagesTokenScope = {
                    check: jest.fn(async (token: string) =>
                        token === 'ghp_classic_user_pat'
                            ? { status: 'within', extraScopes: [] }
                            : { status: 'broader', extraScopes: ['write:packages'] },
                    ),
                };
                const { service, githubPlugin } = buildService({
                    plugin: k8sWithRegistry({ K8S_REGISTRY_KIND: 'github' }),
                    settings: { kubeconfig: 'apiVersion: v1' },
                    githubPluginSettings: {
                        readPackagesPatClassic: 'ghp_classic_user_pat',
                        readPackagesPat: 'gho_old_connect_token',
                    },
                    readPackagesTokenScope,
                });

                await service.deploy('work-1', 'user-1', {});

                expect(readPackagesTokenScope.check).toHaveBeenCalledTimes(1);
                expect(readPackagesTokenScope.check).toHaveBeenCalledWith('ghp_classic_user_pat');
                expect(pushedValues(githubPlugin, 'REGISTRY_PASSWORD')).toEqual([
                    'ghp_classic_user_pat',
                ]);
            });
        });

        describe('a classic PAT GitHub reports broader than read:packages (older guidance)', () => {
            /** The classic PAT is broad; any other token is read-only. */
            const broadClassic = () => ({
                check: jest.fn(async (token: string) =>
                    token === 'ghp_fake_broad_classic'
                        ? { status: 'broader', extraScopes: ['repo', 'write:packages'] }
                        : { status: 'within', extraScopes: [] },
                ),
            });

            it('is not pushed: the deploy goes on as if none were saved, and says so', async () => {
                const warn = jest.spyOn(Logger.prototype, 'warn');
                const readPackagesTokenScope = broadClassic();
                const { service, githubPlugin } = buildService({
                    plugin: k8sWithRegistry({ K8S_REGISTRY_KIND: 'github' }),
                    settings: { kubeconfig: 'apiVersion: v1' },
                    githubPluginSettings: {
                        readPackagesPatClassic: 'ghp_fake_broad_classic',
                        readPackagesPatOwner: 'octocat',
                    },
                    readPackagesTokenScope,
                });

                await service.deploy('work-1', 'user-1', {});

                expect(readPackagesTokenScope.check).toHaveBeenCalledWith('ghp_fake_broad_classic');
                const pushed = githubPlugin.setActionSecret.mock.calls.map(
                    (c: any[]) => c[0].value,
                );
                expect(pushed).not.toContain('ghp_fake_broad_classic');
                expect(deletedKeys(githubPlugin)).toEqual([
                    'REGISTRY_GHCR_READ_TOKEN',
                    'REGISTRY_PASSWORD',
                    'REGISTRY_SERVER',
                    'REGISTRY_USERNAME',
                ]);
                const logged = JSON.stringify(warn.mock.calls);
                expect(logged).toContain('classic read-packages PAT');
                expect(logged).toContain('repo, write:packages');
                expect(logged).not.toContain('ghp_fake_broad_classic');
            });

            it("lets the member's read-only Connect token stand in, as without a classic PAT", async () => {
                const { service, githubPlugin } = buildService({
                    plugin: k8sWithRegistry({ K8S_REGISTRY_KIND: 'github' }),
                    settings: { kubeconfig: 'apiVersion: v1' },
                    githubPluginSettings: {
                        readPackagesPatClassic: 'ghp_fake_broad_classic',
                        readPackagesPat: 'gho_fake_read_only_connect',
                    },
                    readPackagesTokenScope: broadClassic(),
                });

                await service.deploy('work-1', 'user-1', {});

                expect(pushedValues(githubPlugin, 'REGISTRY_GHCR_READ_TOKEN')).toEqual([
                    'gho_fake_read_only_connect',
                ]);
                expect(pushedValues(githubPlugin, 'REGISTRY_PASSWORD')).toEqual([]);
            });

            it.each(['within', 'not-reported', 'unknown'])(
                'is pushed as before when the check answers %s',
                async (status) => {
                    const { service, githubPlugin } = buildService({
                        plugin: k8sWithRegistry({ K8S_REGISTRY_KIND: 'github' }),
                        settings: { kubeconfig: 'apiVersion: v1' },
                        githubPluginSettings: { readPackagesPatClassic: 'ghp_classic_user_pat' },
                        readPackagesTokenScope: {
                            check: jest.fn().mockResolvedValue({ status, extraScopes: [] }),
                        },
                    });

                    await service.deploy('work-1', 'user-1', {});

                    expect(pushedValues(githubPlugin, 'REGISTRY_PASSWORD')).toEqual([
                        'ghp_classic_user_pat',
                    ]);
                },
            );
        });

        it("does not push the member's read-packages token next to a classic PAT (the workflow would never read it)", async () => {
            const { service, githubPlugin } = buildService({
                plugin: k8sWithRegistry({ K8S_REGISTRY_KIND: 'github' }),
                settings: { kubeconfig: 'apiVersion: v1' },
                githubPluginSettings: {
                    readPackagesPatClassic: 'ghp_classic_user_pat',
                    readPackagesPat: 'gho_oauth_read_packages',
                },
            });

            await service.deploy('work-1', 'user-1', {});

            expect(pushedValues(githubPlugin, 'REGISTRY_PASSWORD')).toEqual([
                'ghp_classic_user_pat',
            ]);
            expect(pushedValues(githubPlugin, 'REGISTRY_GHCR_READ_TOKEN')).toEqual([]);
            expect(deletedKeys(githubPlugin)).toEqual([
                'REGISTRY_GHCR_READ_TOKEN',
                'REGISTRY_SERVER',
            ]);
        });

        it("a platform-org site gets the platform's GHCR pull token, never its broad fine-grained PAT", async () => {
            const saved = { ...process.env };
            process.env.EVER_WORKS_GHCR_PULL_TOKEN = 'ghp_platform_pull_only';
            process.env.EVER_WORKS_GITHUB_PAT_CLASSIC = 'ghp_platform_broad_classic';
            process.env.EVER_WORKS_GITHUB_PAT = 'github_pat_platform_broad';
            process.env.EVER_WORKS_GITHUB_PAT_OWNER = 'ever-works-bot';
            try {
                const { service, githubPlugin } = buildService({
                    deployProvider: 'ever-works',
                    websiteOwner: 'ever-works',
                    plugin: k8sWithRegistry({ K8S_REGISTRY_KIND: 'github' }),
                    settings: {},
                    githubPluginSettings: {},
                });

                await service.deploy('work-1', 'user-1', {});

                expect(pushedValues(githubPlugin, 'REGISTRY_PASSWORD')).toEqual([
                    'ghp_platform_pull_only',
                ]);
                expect(pushedValues(githubPlugin, 'REGISTRY_USERNAME')).toEqual(['ever-works-bot']);
                const values = githubPlugin.setActionSecret.mock.calls.map(
                    (c: any[]) => c[0].value,
                );
                expect(values).not.toContain('github_pat_platform_broad');
                expect(deletedKeys(githubPlugin)).toEqual([
                    'REGISTRY_GHCR_READ_TOKEN',
                    'REGISTRY_SERVER',
                ]);
            } finally {
                process.env = saved;
            }
        });

        it('leaves every registry secret alone for a registry kind it does not know', async () => {
            const { service, githubPlugin, deployFacade } = buildService({
                plugin: k8sWithRegistry({ K8S_REGISTRY_KIND: 'ecr' }),
                settings: { kubeconfig: 'apiVersion: v1' },
                githubPluginSettings: { readPackagesPatClassic: 'ghp_classic_user_pat' },
            });

            await service.deploy('work-1', 'user-1', {});

            expect(githubPlugin.deleteActionSecret).not.toHaveBeenCalled();
            expect(pushedValues(githubPlugin, 'REGISTRY_PASSWORD')).toEqual([]);
            expect(deployFacade.getOtherPluginSettings).not.toHaveBeenCalled();
        });

        it("keeps every registry secret when one of the plugin's pushes failed (the repository's registry is not known)", async () => {
            const errorSpy = jest
                .spyOn(Logger.prototype, 'error')
                .mockImplementation(() => undefined);
            const { service, githubPlugin } = buildService({
                plugin: k8sWithRegistry({ K8S_REGISTRY_KIND: 'github' }),
                settings: { kubeconfig: 'apiVersion: v1' },
                githubPluginSettings: {},
            });
            githubPlugin.setActionSecret.mockImplementation(async ({ key }: { key: string }) => {
                if (key === 'K8S_REGISTRY_KIND') throw new Error('GitHub 500');
            });

            await service.deploy('work-1', 'user-1', {});

            expect(githubPlugin.deleteActionSecret).not.toHaveBeenCalled();
            errorSpy.mockRestore();
        });

        it('never deletes a GHCR secret whose push failed this deploy', async () => {
            const warnSpy = jest
                .spyOn(Logger.prototype, 'warn')
                .mockImplementation(() => undefined);
            const { service, githubPlugin } = buildService({
                plugin: k8sWithRegistry({ K8S_REGISTRY_KIND: 'github' }),
                settings: { kubeconfig: 'apiVersion: v1' },
                githubPluginSettings: {
                    readPackagesPatClassic: 'ghp_classic_user_pat',
                    readPackagesPatOwner: 'octocat',
                },
            });
            githubPlugin.setActionSecret.mockImplementation(async ({ key }: { key: string }) => {
                if (key === 'REGISTRY_PASSWORD') throw new Error('GitHub 502');
            });

            await expect(service.deploy('work-1', 'user-1', {})).resolves.toMatchObject({
                dispatched: true,
            });

            expect(deletedKeys(githubPlugin)).toEqual([
                'REGISTRY_GHCR_READ_TOKEN',
                'REGISTRY_SERVER',
            ]);
            warnSpy.mockRestore();
        });

        it('keeps the GHCR-owned secrets as they are when the GitHub settings lookup failed', async () => {
            const warnSpy = jest
                .spyOn(Logger.prototype, 'warn')
                .mockImplementation(() => undefined);
            const { service, githubPlugin, deployFacade } = buildService({
                plugin: k8sWithRegistry({ K8S_REGISTRY_KIND: 'github' }),
                settings: { kubeconfig: 'apiVersion: v1' },
            });
            deployFacade.getOtherPluginSettings.mockRejectedValueOnce(new Error('boom'));

            await expect(service.deploy('work-1', 'user-1', {})).resolves.toMatchObject({
                dispatched: true,
            });

            // REGISTRY_SERVER is a generic registry's alone: GHCR never uses it.
            expect(deletedKeys(githubPlugin)).toEqual(['REGISTRY_SERVER']);
            expect(pushedValues(githubPlugin, 'REGISTRY_PASSWORD')).toEqual([]);
            expect(
                warnSpy.mock.calls.some((c) =>
                    String(c[0]).includes('GHCR registry secrets are kept as they are'),
                ),
            ).toBe(true);
            warnSpy.mockRestore();
        });

        it('keeps every registry secret when the registry is unknown (the plugin secrets threw)', async () => {
            const errorSpy = jest
                .spyOn(Logger.prototype, 'error')
                .mockImplementation(() => undefined);
            const { service, githubPlugin, deployFacade } = buildService({
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets: jest.fn().mockRejectedValue(new Error('bad settings')),
                },
                settings: { kubeconfig: 'apiVersion: v1' },
                githubPluginSettings: { readPackagesPatClassic: 'ghp_classic_user_pat' },
            });

            await service.deploy('work-1', 'user-1', {});

            expect(githubPlugin.deleteActionSecret).not.toHaveBeenCalled();
            expect(pushedValues(githubPlugin, 'REGISTRY_PASSWORD')).toEqual([]);
            expect(deployFacade.getOtherPluginSettings).not.toHaveBeenCalled();
            errorSpy.mockRestore();
        });

        it('treats an already-absent secret as done and a failed delete as non-fatal', async () => {
            const errorSpy = jest
                .spyOn(Logger.prototype, 'error')
                .mockImplementation(() => undefined);
            const { service, githubPlugin } = buildService({
                plugin: k8sWithRegistry(DOCKERHUB),
                settings: { kubeconfig: 'apiVersion: v1' },
            });
            githubPlugin.deleteActionSecret.mockImplementation(async ({ key }: { key: string }) => {
                if (key === 'REGISTRY_SERVER') throw new Error('GitHub 500');
                return false;
            });

            await expect(service.deploy('work-1', 'user-1', {})).resolves.toMatchObject({
                dispatched: true,
            });

            expect(
                errorSpy.mock.calls.some((c) =>
                    String(c[0]).includes('Failed to delete registry secret REGISTRY_SERVER'),
                ),
            ).toBe(true);
            errorSpy.mockRestore();
        });

        it('touches no registry secret for a non-k8s provider', async () => {
            const { service, githubPlugin } = buildService({
                deployProvider: 'vercel',
                plugin: {
                    id: 'vercel',
                    getWorkflowFilenames: () => ['deploy_vercel.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                githubPluginSettings: { readPackagesPatClassic: 'ghp_classic_user_pat' },
            });

            await service.deploy('work-1', 'user-1', {});

            expect(githubPlugin.deleteActionSecret).not.toHaveBeenCalled();
            expect(pushedValues(githubPlugin, 'REGISTRY_PASSWORD')).toEqual([]);
        });
    });

    it('emits DeploymentDispatchedEvent after a successful dispatch', async () => {
        const { service, eventEmitter } = buildService({
            plugin: {
                id: 'k8s',
                providerName: 'kubernetes',
                getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                getDeploymentSecrets: jest.fn().mockResolvedValue({}),
            },
        });

        await service.deploy('work-1', 'user-1', {});

        const emitCall = eventEmitter.emit.mock.calls.find(
            (c: any[]) => c[0] === 'deployment.dispatched',
        );
        expect(emitCall).toBeDefined();
        const event = emitCall![1];
        expect(event.payload.userId).toBe('user-1');
        expect(event.payload.providerId).toBe('k8s');
        expect(event.payload.providerName).toBe('kubernetes');
    });

    it('does not emit DeploymentDispatchedEvent when dispatch fails entirely', async () => {
        const { service, githubPlugin, eventEmitter } = buildService({
            plugin: {
                id: 'k8s',
                getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                getDeploymentSecrets: jest.fn().mockResolvedValue({}),
            },
        });
        // Make every dispatch attempt throw — neither initial try nor the
        // post-trigger-commit retry succeeds. (websiteUpdateService still
        // resolves so the service's catch path runs cleanly.)
        githubPlugin.dispatchWorkflow.mockRejectedValue(new Error('dispatch failed'));

        const result = await service.deploy('work-1', 'user-1', {});

        const emitted = eventEmitter.emit.mock.calls.find(
            (c: any[]) => c[0] === 'deployment.dispatched',
        );
        expect(result).toMatchObject({ dispatched: false, deploymentId: 'deployment-1' });
        expect(emitted).toBeUndefined();
    });

    it('logs but does not fail the deploy if getDeploymentSecrets throws', async () => {
        const errorSpy = jest
            .spyOn(require('@nestjs/common').Logger.prototype, 'error')
            .mockImplementation(() => {});

        const { service, githubPlugin } = buildService({
            plugin: {
                id: 'k8s',
                getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                getDeploymentSecrets: jest.fn().mockRejectedValue(new Error('boom')),
            },
        });

        const result = await service.deploy('work-1', 'user-1', {});

        // Deploy still went through (workflow dispatched).
        const { dispatches } = captureCalls(githubPlugin);
        expect(dispatches.length).toBeGreaterThan(0);
        expect(result).toMatchObject({ dispatched: true, deploymentId: 'deployment-1' });
        expect(errorSpy).toHaveBeenCalledWith(
            expect.stringContaining('Failed to push plugin-specific secrets for k8s'),
        );

        errorSpy.mockRestore();
    });

    describe('ever-works provider backed by k8s plugin', () => {
        it('keeps DEPLOY_PROVIDER=ever-works but writes the kubeconfig to K8S_TOKEN', async () => {
            const { service, githubPlugin } = buildService({
                deployProvider: 'ever-works',
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                token: 'user-kubeconfig-yaml',
                settings: { clusterSource: 'custom-kubeconfig' },
            });

            await service.deploy('work-1', 'user-1', {});

            const { secrets, variables } = captureCalls(githubPlugin);
            const bySecretKey = Object.fromEntries(secrets.map((s: any) => [s.key, s.value]));
            const byVariableKey = Object.fromEntries(variables.map((v: any) => [v.key, v.value]));

            expect(byVariableKey.DEPLOY_PROVIDER).toBe('ever-works');
            expect(bySecretKey.K8S_TOKEN).toBe('user-kubeconfig-yaml');
            expect(bySecretKey.EVER_WORKS_TOKEN).toBeUndefined();
        });
    });

    describe('EW-617 G5 — ever-works subdomain templating', () => {
        it('overrides ingressHost to ${slug}.ever.works when deployProvider=ever-works and DNS is configured', async () => {
            const getDeploymentSecrets = jest.fn().mockResolvedValue({});
            const { service, githubPlugin, dnsService } = buildService({
                deployProvider: 'ever-works',
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets,
                },
                settings: { kubeconfig: 'apiVersion: v1' },
            });
            // Pretend DNS env is set — service emits a fake provider that
            // does nothing, but signals "active".
            (dnsService.getProvider as jest.Mock).mockReturnValue({});

            await service.deploy('work-1', 'user-1', {});

            // The plugin's getDeploymentSecrets MUST have been called with
            // settings carrying the templated ingressHost.
            expect(getDeploymentSecrets).toHaveBeenCalledTimes(1);
            const settingsArg = getDeploymentSecrets.mock.calls[0][0];
            expect(settingsArg.ingressHost).toBe('my-site.ever.works');
            // Original settings still contain whatever was there.
            expect(settingsArg.kubeconfig).toBe('apiVersion: v1');

            expect(dnsService.ensureWorkSubdomain).toHaveBeenCalledWith('my-site');

            // Tag the variable assertion onto the GA secrets path too —
            // K8S_INGRESS_HOST is what the plugin returns from
            // getDeploymentSecrets when settings.ingressHost is set.
            // (Plugin is mocked here, so we only assert on the call.)
            void githubPlugin; // silence unused
        });

        it('keeps ${slug}.ever.works off the Ingress when DNS refuses it (reserved or another host)', async () => {
            const getDeploymentSecrets = jest.fn().mockResolvedValue({});
            const { service, dnsService } = buildService({
                deployProvider: 'ever-works',
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets,
                },
                settings: { kubeconfig: 'apiVersion: v1' },
            });
            (dnsService.getProvider as jest.Mock).mockReturnValue({});
            (dnsService.ensureWorkSubdomain as jest.Mock).mockResolvedValueOnce(false);

            await expect(service.deploy('work-1', 'user-1', {})).resolves.toMatchObject({
                dispatched: true,
            });

            expect(dnsService.ensureWorkSubdomain).toHaveBeenCalledWith('my-site');
            const settingsArg = getDeploymentSecrets.mock.calls[0][0];
            expect(settingsArg.ingressHost).toBe('');
            expect(settingsArg.kubeconfig).toBe('apiVersion: v1');
        });

        describe('with the zone wildcard (EVER_WORKS_DNS_WILDCARD=true): the name is reserved in the DB', () => {
            const previous = process.env.EVER_WORKS_DNS_WILDCARD;
            beforeEach(() => {
                process.env.EVER_WORKS_DNS_WILDCARD = 'true';
            });
            afterEach(() => {
                if (previous === undefined) delete process.env.EVER_WORKS_DNS_WILDCARD;
                else process.env.EVER_WORKS_DNS_WILDCARD = previous;
            });

            const build = (
                savedSettings: Record<string, unknown> = { kubeconfig: 'apiVersion: v1' },
            ) => {
                const getDeploymentSecrets = jest.fn().mockResolvedValue({});
                const built = buildService({
                    deployProvider: 'ever-works',
                    plugin: {
                        id: 'k8s',
                        getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                        getDeploymentSecrets,
                    },
                    settings: savedSettings,
                });
                (built.dnsService.getProvider as jest.Mock).mockReturnValue({});
                (built.dnsService.ensureWorkSubdomain as jest.Mock).mockResolvedValue(true);
                const repo = built.workRepository as unknown as {
                    update: jest.Mock;
                    findByManagedSubdomain?: jest.Mock;
                };
                repo.findByManagedSubdomain = jest.fn().mockResolvedValue(null);
                return { ...built, repo, getDeploymentSecrets };
            };

            it('claims the slug for this Work, then routes the host', async () => {
                const { service, repo, getDeploymentSecrets } = build();
                await service.deploy('work-1', 'user-1', {});
                expect(repo.findByManagedSubdomain).toHaveBeenCalledWith('my-site');
                expect(repo.update).toHaveBeenCalledWith('work-1', { managedSubdomain: 'my-site' });
                expect(getDeploymentSecrets.mock.calls[0][0].ingressHost).toBe(
                    'my-site.ever.works',
                );
            });

            it('does not route a slug another Work already holds, and claims nothing', async () => {
                const { service, repo, getDeploymentSecrets } = build({
                    kubeconfig: 'apiVersion: v1',
                    ingressHost: 'member-host.example.com',
                });
                repo.findByManagedSubdomain!.mockResolvedValue({ id: 'other-work' });
                await service.deploy('work-1', 'user-1', {});
                expect(repo.update).not.toHaveBeenCalledWith('work-1', {
                    managedSubdomain: 'my-site',
                });
                // The member's saved host must not stand in for the refused name.
                expect(getDeploymentSecrets.mock.calls[0][0].ingressHost).toBe('');
            });

            it('does not route the host when the claim cannot be written (a racing deploy won)', async () => {
                const { service, repo, getDeploymentSecrets } = build();
                repo.update.mockImplementation(
                    async (_id: string, patch: Record<string, unknown>) => {
                        if ('managedSubdomain' in patch) {
                            throw Object.assign(new Error('duplicate key value'), {
                                code: '23505',
                            });
                        }
                    },
                );
                await service.deploy('work-1', 'user-1', {});
                expect(getDeploymentSecrets.mock.calls[0][0].ingressHost).toBe('');
            });

            it('moves a claim that differs from the slug to the slug, then routes the slug', async () => {
                const { service, work, repo, getDeploymentSecrets } = build();
                (work as { managedSubdomain?: string | null }).managedSubdomain = 'other-label';
                await service.deploy('work-1', 'user-1', {});
                expect(repo.update).toHaveBeenCalledWith('work-1', { managedSubdomain: 'my-site' });
                expect(getDeploymentSecrets.mock.calls[0][0].ingressHost).toBe(
                    'my-site.ever.works',
                );
            });

            it('refuses a slug another Work holds even when this Work holds a different claim', async () => {
                const { service, work, repo, getDeploymentSecrets } = build();
                (work as { managedSubdomain?: string | null }).managedSubdomain = 'other-label';
                repo.findByManagedSubdomain!.mockResolvedValue({ id: 'other-work' });
                await service.deploy('work-1', 'user-1', {});
                expect(repo.update).not.toHaveBeenCalledWith('work-1', {
                    managedSubdomain: 'my-site',
                });
                expect(getDeploymentSecrets.mock.calls[0][0].ingressHost).toBe('');
            });

            it('a Work that already holds the claim is routed without another lookup', async () => {
                const { service, work, repo, getDeploymentSecrets } = build();
                (work as { managedSubdomain?: string | null }).managedSubdomain = 'my-site';
                await service.deploy('work-1', 'user-1', {});
                expect(repo.findByManagedSubdomain).not.toHaveBeenCalled();
                expect(getDeploymentSecrets.mock.calls[0][0].ingressHost).toBe(
                    'my-site.ever.works',
                );
            });

            it('flag off: no claim is written (unchanged behaviour)', async () => {
                delete process.env.EVER_WORKS_DNS_WILDCARD;
                const { service, repo, getDeploymentSecrets } = build();
                await service.deploy('work-1', 'user-1', {});
                expect(repo.findByManagedSubdomain).not.toHaveBeenCalled();
                expect(repo.update).not.toHaveBeenCalledWith('work-1', {
                    managedSubdomain: 'my-site',
                });
                expect(getDeploymentSecrets.mock.calls[0][0].ingressHost).toBe(
                    'my-site.ever.works',
                );
            });
        });

        it.each(['https://mcp.ever.works', 'https://ever.works', 'https://api-dev.ever.works/'])(
            'keeps the platform apex or a reserved label from work.website (%s) off the k8s Ingress',
            async (website) => {
                const getDeploymentSecrets = jest.fn().mockResolvedValue({});
                const { service } = buildService({
                    deployProvider: 'k8s',
                    website,
                    plugin: {
                        id: 'k8s',
                        getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                        getDeploymentSecrets,
                    },
                    settings: { kubeconfig: 'apiVersion: v1' },
                });

                await service.deploy('work-1', 'user-1', {});

                expect(getDeploymentSecrets.mock.calls[0][0].ingressHost).toBe('');
            },
        );

        it("does not let the member's saved k8s ingressHost stand in for a refused ${slug}.ever.works", async () => {
            const getDeploymentSecrets = jest.fn().mockResolvedValue({});
            const { service, dnsService } = buildService({
                deployProvider: 'ever-works',
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets,
                },
                settings: { kubeconfig: 'apiVersion: v1', ingressHost: 'member-host.example.com' },
            });
            (dnsService.getProvider as jest.Mock).mockReturnValue({});
            (dnsService.ensureWorkSubdomain as jest.Mock).mockResolvedValueOnce(false);

            await service.deploy('work-1', 'user-1', {});

            expect(getDeploymentSecrets.mock.calls[0][0].ingressHost).toBe('');
        });

        it('does not let the saved k8s ingressHost stand in for a refused reserved website host', async () => {
            const getDeploymentSecrets = jest.fn().mockResolvedValue({});
            const { service } = buildService({
                deployProvider: 'k8s',
                website: 'https://mcp.ever.works',
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets,
                },
                settings: { kubeconfig: 'apiVersion: v1', ingressHost: 'auth.ever.works' },
            });

            await service.deploy('work-1', 'user-1', {});

            expect(getDeploymentSecrets.mock.calls[0][0].ingressHost).toBe('');
        });

        it('derives a per-Work k8s Ingress host from work.website (not the shared settings.ingressHost)', async () => {
            const getDeploymentSecrets = jest.fn().mockResolvedValue({});
            const { service, dnsService } = buildService({
                deployProvider: 'k8s',
                website: 'https://dir.ever.works',
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets,
                },
                // Shared plugin setting points at a DIFFERENT Work's host —
                // the per-Work override must win to avoid Ingress collisions.
                settings: { kubeconfig: 'apiVersion: v1', ingressHost: 'other-work.ever.works' },
            });

            await service.deploy('work-1', 'user-1', {});

            const settingsArg = getDeploymentSecrets.mock.calls[0][0];
            expect(settingsArg.ingressHost).toBe('dir.ever.works');
            // Not the managed ever-works subdomain path.
            expect(dnsService.ensureWorkSubdomain).not.toHaveBeenCalled();
        });

        it('ignores *.vercel.app placeholder websites for the k8s Ingress host', async () => {
            const getDeploymentSecrets = jest.fn().mockResolvedValue({});
            const { service } = buildService({
                deployProvider: 'k8s',
                website: 'https://my-site.vercel.app',
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets,
                },
                settings: { kubeconfig: 'apiVersion: v1', ingressHost: 'fallback.ever.works' },
            });

            await service.deploy('work-1', 'user-1', {});

            const settingsArg = getDeploymentSecrets.mock.calls[0][0];
            // Falls back to the plugin-configured host rather than routing on a
            // provider placeholder domain.
            expect(settingsArg.ingressHost).toBe('fallback.ever.works');
        });

        it('leaves settings unchanged for non-ever-works providers', async () => {
            const getDeploymentSecrets = jest.fn().mockResolvedValue({});
            const { service, dnsService } = buildService({
                deployProvider: 'vercel',
                plugin: {
                    id: 'vercel',
                    getWorkflowFilenames: () => ['deploy_vercel.yaml'],
                    getDeploymentSecrets,
                },
                settings: { token: 'v1' },
            });

            await service.deploy('work-1', 'user-1', {});

            expect(getDeploymentSecrets).toHaveBeenCalledTimes(1);
            const settingsArg = getDeploymentSecrets.mock.calls[0][0];
            expect(settingsArg.ingressHost).toBeUndefined();
            expect(dnsService.ensureWorkSubdomain).not.toHaveBeenCalled();
        });

        it('no-ops the DNS override when env is unset (dnsService.getProvider returns null)', async () => {
            const getDeploymentSecrets = jest.fn().mockResolvedValue({});
            const { service, dnsService } = buildService({
                deployProvider: 'ever-works',
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets,
                },
                settings: {},
            });
            (dnsService.getProvider as jest.Mock).mockReturnValue(null);

            await service.deploy('work-1', 'user-1', {});

            const settingsArg = getDeploymentSecrets.mock.calls[0][0];
            // Without an active DNS provider we leave the settings alone —
            // the k8s plugin's existing fallback hostname is used instead.
            expect(settingsArg.ingressHost).toBeUndefined();
            expect(dnsService.ensureWorkSubdomain).not.toHaveBeenCalled();
        });
    });

    describe('SITE_URL + WEBHOOK_SECRET (Astro minimal-template parity)', () => {
        it('pushes WEBHOOK_SECRET via the persistent per-Work store (not regenerated each deploy)', async () => {
            const { service, githubPlugin, webhookSecretService } = buildService({
                plugin: { id: 'legacy' },
            });

            await service.deploy('work-1', 'user-1', {});

            const { secrets } = captureCalls(githubPlugin);
            const byKey = Object.fromEntries(secrets.map((s: any) => [s.key, s.value]));
            // Must call into the persistence-aware service, not regenerate ad-hoc.
            expect(webhookSecretService.getOrGenerate).toHaveBeenCalledWith('work-1');
            expect(byKey.WEBHOOK_SECRET).toBe('webhook'.repeat(9) + 'a');
            // Distinct from CRON_SECRET (which IS per-deploy by design).
            expect(byKey.CRON_SECRET).toBeDefined();
            expect(byKey.WEBHOOK_SECRET).not.toBe(byKey.CRON_SECRET);
        });

        it('reuses the SAME WEBHOOK_SECRET across multiple deploys of the same Work (no rotation drift)', async () => {
            const { service, githubPlugin, webhookSecretService } = buildService({
                plugin: { id: 'legacy' },
            });

            await service.deploy('work-1', 'user-1', {});
            await service.deploy('work-1', 'user-1', {});

            // Both deploys must have consulted the same persistent store,
            // producing the same plaintext both times.
            expect(webhookSecretService.getOrGenerate).toHaveBeenCalledTimes(2);
            const webhookSecretsPushed = githubPlugin.setActionSecret.mock.calls
                .map((c: any[]) => c[0])
                .filter((s: any) => s.key === 'WEBHOOK_SECRET')
                .map((s: any) => s.value);
            expect(webhookSecretsPushed).toHaveLength(2);
            expect(webhookSecretsPushed[0]).toBe(webhookSecretsPushed[1]);
        });

        it('does NOT block the deploy when webhookSecretService.getOrGenerate throws', async () => {
            const { service, githubPlugin, webhookSecretService } = buildService({
                plugin: { id: 'legacy' },
            });
            webhookSecretService.getOrGenerate.mockRejectedValueOnce(
                new Error('encryption key missing'),
            );

            await expect(service.deploy('work-1', 'user-1', {})).resolves.toMatchObject({
                dispatched: true,
            });
            const secretKeys = captureCalls(githubPlugin).secrets.map((s: any) => s.key);
            expect(secretKeys).not.toContain('WEBHOOK_SECRET');
            // CRON_SECRET still landed — webhook failure is contained.
            expect(secretKeys).toContain('CRON_SECRET');
        });

        it('derives SITE_URL from settings.ingressHost when applyEverWorksSubdomain set it, and writes it as a variable not a secret', async () => {
            const { service, githubPlugin, dnsService } = buildService({
                deployProvider: 'ever-works',
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                settings: { kubeconfig: 'apiVersion: v1' },
            });
            // Activate the DNS provider so applyEverWorksSubdomain templates
            // `ingressHost` onto settings.
            (dnsService.getProvider as jest.Mock).mockReturnValue({});

            await service.deploy('work-1', 'user-1', {});

            const { secrets, variables } = captureCalls(githubPlugin);
            const varByKey = Object.fromEntries(variables.map((v: any) => [v.key, v.value]));
            // Public URL: pushed as a variable (visible/overridable in repo
            // settings UI), not buried as a secret.
            expect(varByKey.SITE_URL).toBe('https://my-site.ever.works');
            // Belt-and-suspenders: must NOT also be in secrets.
            const secretKeys = secrets.map((s: any) => s.key);
            expect(secretKeys).not.toContain('SITE_URL');
        });

        it('does NOT push SITE_URL when ingressHost is unset, and deletes the one an earlier deploy wrote', async () => {
            const { service, githubPlugin } = buildService({
                deployProvider: 'vercel',
                plugin: {
                    id: 'vercel',
                    getWorkflowFilenames: () => ['deploy_vercel.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                settings: { token: 'v1' },
            });

            await service.deploy('work-1', 'user-1', {});

            const { secrets, variables } = captureCalls(githubPlugin);
            expect(secrets.map((s: any) => s.key)).not.toContain('SITE_URL');
            expect(variables.map((v: any) => v.key)).not.toContain('SITE_URL');
            expect(githubPlugin.deleteActionVariable).toHaveBeenCalledWith(
                { key: 'SITE_URL', owner: 'acme', repo: 'acme-site' },
                'gh-token',
            );
        });

        it('a switch from the managed host to Vercel removes the stale SITE_URL', async () => {
            const { service, githubPlugin, dnsService, deployFacade, work } = buildService({
                deployProvider: 'ever-works',
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                settings: { kubeconfig: 'apiVersion: v1' },
            });
            (dnsService.getProvider as jest.Mock).mockReturnValue({});

            await service.deploy('work-1', 'user-1', {});
            expect(githubPlugin.setActionVariable).toHaveBeenCalledWith(
                expect.objectContaining({ key: 'SITE_URL', value: 'https://my-site.ever.works' }),
                'gh-token',
            );
            expect(githubPlugin.deleteActionVariable).not.toHaveBeenCalled();

            // The member moves the Work to Vercel.
            work.deployProvider = 'vercel';
            deployFacade.getPluginAndTokenAndSettings.mockResolvedValue({
                plugin: {
                    id: 'vercel',
                    getWorkflowFilenames: () => ['deploy_vercel.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                token: 'vercel-token',
                work,
                settings: { token: 'v1' },
            });
            githubPlugin.setActionVariable.mockClear();

            await service.deploy('work-1', 'user-1', {});

            expect(captureCalls(githubPlugin).variables.map((v: any) => v.key)).not.toContain(
                'SITE_URL',
            );
            expect(githubPlugin.deleteActionVariable).toHaveBeenCalledWith(
                expect.objectContaining({ key: 'SITE_URL' }),
                'gh-token',
            );
        });

        it('deletes SITE_URL when the managed host was refused (an explicit empty ingressHost)', async () => {
            const { service, githubPlugin, dnsService } = buildService({
                deployProvider: 'ever-works',
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                settings: { kubeconfig: 'apiVersion: v1' },
            });
            (dnsService.getProvider as jest.Mock).mockReturnValue({});
            (dnsService.ensureWorkSubdomain as jest.Mock).mockResolvedValue(false);

            await service.deploy('work-1', 'user-1', {});

            expect(captureCalls(githubPlugin).variables.map((v: any) => v.key)).not.toContain(
                'SITE_URL',
            );
            expect(githubPlugin.deleteActionVariable).toHaveBeenCalledWith(
                expect.objectContaining({ key: 'SITE_URL' }),
                'gh-token',
            );
        });

        const k8sSite = (overrides: Partial<Parameters<typeof buildService>[0]> = {}) =>
            buildService({
                deployProvider: 'k8s',
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                settings: { kubeconfig: 'apiVersion: v1' },
                ...overrides,
            });
        const siteUrlWrites = (gh: ReturnType<typeof buildService>['githubPlugin']) =>
            captureCalls(gh)
                .variables.filter((v: any) => v.key === 'SITE_URL')
                .map((v: any) => v.value);

        it('k8s: a Work website host sets SITE_URL and deletes nothing', async () => {
            const { service, githubPlugin } = k8sSite({ website: 'https://tools.example.com' });

            await service.deploy('work-1', 'user-1', {});

            expect(siteUrlWrites(githubPlugin)).toEqual(['https://tools.example.com']);
            expect(githubPlugin.deleteActionVariable).not.toHaveBeenCalled();
        });

        it('k8s: the saved plugin ingressHost sets SITE_URL when the Work has no website', async () => {
            const { service, githubPlugin } = k8sSite({
                settings: { kubeconfig: 'apiVersion: v1', ingressHost: 'saved.example.com' },
            });

            await service.deploy('work-1', 'user-1', {});

            expect(siteUrlWrites(githubPlugin)).toEqual(['https://saved.example.com']);
            expect(githubPlugin.deleteActionVariable).not.toHaveBeenCalled();
        });

        it('k8s: no host at all deletes SITE_URL (and logs when one was there)', async () => {
            const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
            const { service, githubPlugin } = k8sSite();
            githubPlugin.deleteActionVariable.mockResolvedValueOnce(true);

            await service.deploy('work-1', 'user-1', {});

            expect(siteUrlWrites(githubPlugin)).toEqual([]);
            expect(githubPlugin.deleteActionVariable).toHaveBeenCalledWith(
                expect.objectContaining({ key: 'SITE_URL' }),
                'gh-token',
            );
            expect(
                logSpy.mock.calls.some((c) =>
                    String(c[0]).includes('Deleted the SITE_URL variable of acme/acme-site'),
                ),
            ).toBe(true);
            logSpy.mockRestore();
        });

        it('k8s: a refused website host falls back to the first custom domain', async () => {
            const warnSpy = jest
                .spyOn(Logger.prototype, 'warn')
                .mockImplementation(() => undefined);
            const { service, githubPlugin, customDomainRepository } = k8sSite({
                website: 'https://ever.works',
            });
            customDomainRepository.findByWork.mockResolvedValue([{ domain: 'shop.example.com' }]);

            await service.deploy('work-1', 'user-1', {});

            expect(siteUrlWrites(githubPlugin)).toEqual(['https://shop.example.com']);
            expect(githubPlugin.deleteActionVariable).not.toHaveBeenCalled();
            warnSpy.mockRestore();
        });

        it('k8s: a refused website host with no custom domain deletes SITE_URL', async () => {
            const warnSpy = jest
                .spyOn(Logger.prototype, 'warn')
                .mockImplementation(() => undefined);
            const { service, githubPlugin } = k8sSite({ website: 'https://ever.works' });

            await service.deploy('work-1', 'user-1', {});

            expect(siteUrlWrites(githubPlugin)).toEqual([]);
            expect(githubPlugin.deleteActionVariable).toHaveBeenCalledWith(
                expect.objectContaining({ key: 'SITE_URL' }),
                'gh-token',
            );
            warnSpy.mockRestore();
        });

        it('keeps SITE_URL as it is when the custom-domain lookup failed', async () => {
            const warnSpy = jest
                .spyOn(Logger.prototype, 'warn')
                .mockImplementation(() => undefined);
            const { service, githubPlugin, customDomainRepository } = k8sSite();
            customDomainRepository.findByWork.mockRejectedValueOnce(new Error('db down'));

            await service.deploy('work-1', 'user-1', {});

            expect(siteUrlWrites(githubPlugin)).toEqual([]);
            expect(githubPlugin.deleteActionVariable).not.toHaveBeenCalled();
            warnSpy.mockRestore();
        });

        it('Vercel with a custom domain still deletes SITE_URL (the Vercel project owns its URL)', async () => {
            const { service, githubPlugin, customDomainRepository } = buildService({
                deployProvider: 'vercel',
                plugin: {
                    id: 'vercel',
                    getWorkflowFilenames: () => ['deploy_vercel.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                settings: { token: 'v1' },
            });
            customDomainRepository.findByWork.mockResolvedValue([{ domain: 'shop.example.com' }]);

            await service.deploy('work-1', 'user-1', {});

            expect(siteUrlWrites(githubPlugin)).toEqual([]);
            expect(githubPlugin.deleteActionVariable).toHaveBeenCalledWith(
                expect.objectContaining({ key: 'SITE_URL' }),
                'gh-token',
            );
        });

        it('a failed SITE_URL delete is logged and does not stop the deploy', async () => {
            const errorSpy = jest
                .spyOn(Logger.prototype, 'error')
                .mockImplementation(() => undefined);
            const { service, githubPlugin } = buildService({
                deployProvider: 'vercel',
                plugin: {
                    id: 'vercel',
                    getWorkflowFilenames: () => ['deploy_vercel.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                settings: { token: 'v1' },
            });
            githubPlugin.deleteActionVariable.mockRejectedValueOnce(new Error('GitHub 500'));

            await expect(service.deploy('work-1', 'user-1', {})).resolves.toMatchObject({
                dispatched: true,
            });
            expect(
                errorSpy.mock.calls.some((c) =>
                    String(c[0]).includes('Failed to delete SITE_URL variable for work work-1'),
                ),
            ).toBe(true);
            errorSpy.mockRestore();
        });
    });

    describe('data repository for the site build (web template)', () => {
        const vercel = () =>
            buildService({
                deployProvider: 'vercel',
                plugin: {
                    id: 'vercel',
                    getWorkflowFilenames: () => ['deploy_vercel.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                token: 'vercel-token',
            });
        /** A Work whose data repo lives under a differently cased owner. */
        const withDataRepo = (
            work: ReturnType<typeof buildService>['work'],
            dataRepo = 'my-site-data',
        ) => {
            work.getDataRepo = () => dataRepo;
            (work as { getRepoOwner: (role?: string) => string }).getRepoOwner = (role) =>
                role === 'data' ? 'Ever-Works' : 'acme';
        };
        const webTemplate = {
            id: 'web',
            owner: 'ever-works',
            repo: 'web-template',
            branch: 'main',
        };

        it('gives a web-template site its data repository as an https URL variable, the secret staying bare', async () => {
            const { service, githubPlugin, work, websiteTemplateResolver } = vercel();
            withDataRepo(work);
            websiteTemplateResolver.resolveForWork.mockResolvedValue(webTemplate);

            await expect(service.deploy('work-1', 'user-1', {})).resolves.toMatchObject({
                dispatched: true,
            });

            const { secrets, variables } = captureCalls(githubPlugin);
            const varByKey = Object.fromEntries(variables.map((v: any) => [v.key, v.value]));
            const secretByKey = Object.fromEntries(secrets.map((s: any) => [s.key, s.value]));
            expect(varByKey.DATA_REPOSITORY_URL).toBe('https://github.com/ever-works/my-site-data');
            // Never a secret: it names a repository and grants nothing.
            expect(secretByKey).not.toHaveProperty('DATA_REPOSITORY_URL');
            // The classic workflows compose `https://github.com/<owner>/<this>`.
            expect(secretByKey.DATA_REPOSITORY).toBe('my-site-data');
            // The build's read credential, on every deploy of this path.
            expect(secretByKey.GH_TOKEN).toBe('gh-token');
        });

        it('recognises a catalog copy of the web template by its repository', async () => {
            const { service, githubPlugin, work, websiteTemplateResolver } = vercel();
            withDataRepo(work);
            websiteTemplateResolver.resolveForWork.mockResolvedValue({
                id: 'catalog-copy',
                owner: 'ever-works',
                repo: 'web-template',
                branch: 'main',
            });

            await service.deploy('work-1', 'user-1', {});

            const keys = captureCalls(githubPlugin).variables.map((v: any) => v.key);
            expect(keys).toContain('DATA_REPOSITORY_URL');
        });

        it('keeps a data repository already stored as a URL as it is', async () => {
            const { service, githubPlugin, work, websiteTemplateResolver } = vercel();
            withDataRepo(work, 'https://github.com/Someone/notes-data');
            websiteTemplateResolver.resolveForWork.mockResolvedValue(webTemplate);

            await service.deploy('work-1', 'user-1', {});

            const varByKey = Object.fromEntries(
                captureCalls(githubPlugin).variables.map((v: any) => [v.key, v.value]),
            );
            expect(varByKey.DATA_REPOSITORY_URL).toBe('https://github.com/Someone/notes-data');
        });

        it('never puts a user name or password from a stored URL into the plain-text variable', async () => {
            const { service, githubPlugin, work, websiteTemplateResolver } = vercel();
            // Assembled at run time: no credential-shaped literal in the source.
            const userinfo = ['someone', 'not-a-credential'].join(':');
            withDataRepo(work, `https://${userinfo}@github.com/Someone/notes-data`);
            websiteTemplateResolver.resolveForWork.mockResolvedValue(webTemplate);

            await service.deploy('work-1', 'user-1', {});

            const varByKey = Object.fromEntries(
                captureCalls(githubPlugin).variables.map((v: any) => [v.key, v.value]),
            );
            expect(varByKey.DATA_REPOSITORY_URL).toBe('https://github.com/Someone/notes-data');
        });

        it.each([
            ['classic', { id: 'classic', repo: 'directory-web-template', branch: 'main' }],
            ['web-minimal', { id: 'web-minimal', repo: 'web-minimal-template', branch: 'main' }],
            ['an unresolved template', { branch: 'main' }],
        ])('pushes exactly what it pushed before for %s', async (_name, template) => {
            const { service, githubPlugin, work, websiteTemplateResolver } = vercel();
            withDataRepo(work);
            websiteTemplateResolver.resolveForWork.mockResolvedValue(template);

            await service.deploy('work-1', 'user-1', {});

            const { secrets, variables } = captureCalls(githubPlugin);
            expect(variables.map((v: any) => v.key)).toEqual(['DEPLOY_PROVIDER']);
            const secretByKey = Object.fromEntries(secrets.map((s: any) => [s.key, s.value]));
            expect(secretByKey.DATA_REPOSITORY).toBe('my-site-data');
        });

        it('does not block the deploy when the variable cannot be written', async () => {
            const { service, githubPlugin, work, websiteTemplateResolver } = vercel();
            withDataRepo(work);
            websiteTemplateResolver.resolveForWork.mockResolvedValue(webTemplate);
            githubPlugin.setActionVariable.mockImplementation(async ({ key }: { key: string }) => {
                if (key === 'DATA_REPOSITORY_URL') throw new Error('403 Resource not accessible');
            });
            const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});

            await expect(service.deploy('work-1', 'user-1', {})).resolves.toMatchObject({
                dispatched: true,
            });
            expect(githubPlugin.dispatchWorkflow).toHaveBeenCalled();
            expect(errorSpy).toHaveBeenCalledWith(
                expect.stringContaining('Failed to push DATA_REPOSITORY_URL for work work-1'),
            );
            errorSpy.mockRestore();
        });
    });

    describe('Repository Work kind (self-build slice D, EW-766)', () => {
        // A `repo` Work wraps the user's own code repository and has no
        // website repository. Its deployProvider is persisted as null, so in
        // production `DeployFacade.resolvePluginAndTokenWithWork` throws
        // `NoDeployProviderError` the moment it is asked — the kind check has
        // to run BEFORE the facade, off the Work row, or the caller only ever
        // sees "no deployment provider configured".
        it('refuses to deploy a repo Work before the facade, git or the deploy plugin are touched', async () => {
            const { service, deployFacade, gitFacade, githubPlugin } = buildService({
                kind: 'repo',
                deployProvider: '',
                plugin: {
                    id: 'ever-works',
                    getWorkflowFilenames: () => ['deploy_ever_works.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
            });
            // Mimic the production facade for a null-provider row: if the
            // service asked it first, THIS is the error the caller would get.
            deployFacade.getPluginAndTokenAndSettings.mockRejectedValue(
                new Error('No deployment provider configured or available'),
            );

            await expect(service.deploy('work-1', 'user-1', {})).rejects.toThrow(/Repository Work/);

            expect(deployFacade.getPluginAndTokenAndSettings).not.toHaveBeenCalled();
            expect(gitFacade.getAccessToken).not.toHaveBeenCalled();
            expect(githubPlugin.dispatchWorkflow).not.toHaveBeenCalled();
            expect(githubPlugin.setActionSecret).not.toHaveBeenCalled();
        });

        it('leaves every other kind on the existing path (awesome-repo is not a Repository Work)', async () => {
            const { service, githubPlugin } = buildService({
                kind: 'awesome-repo',
                plugin: {
                    id: 'vercel',
                    getWorkflowFilenames: () => ['deploy_vercel.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
            });

            await service.deploy('work-1', 'user-1', {});

            expect(githubPlugin.dispatchWorkflow).toHaveBeenCalled();
        });
    });

    describe('default deployProvider fallback (EW-617 G6)', () => {
        // When work.deployProvider is null/empty (e.g. older row pre-migration
        // or anonymous quick-create that hasn't picked a provider yet), the
        // service must fall back to 'ever-works', not the legacy 'vercel'.
        it("sets DEPLOY_PROVIDER='ever-works' when work.deployProvider is falsy", async () => {
            const { service, githubPlugin } = buildService({
                deployProvider: '',
                plugin: {
                    id: 'ever-works',
                    getWorkflowFilenames: () => ['deploy_ever_works.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
            });

            await service.deploy('work-1', 'user-1', {});

            const { variables } = captureCalls(githubPlugin);
            const deployProviderVar = variables.find((v: any) => v.key === 'DEPLOY_PROVIDER');
            expect(deployProviderVar?.value).toBe('ever-works');
        });

        it('uses work.deployProvider when explicitly set (no override)', async () => {
            const { service, githubPlugin } = buildService({
                deployProvider: 'vercel',
                plugin: {
                    id: 'vercel',
                    getWorkflowFilenames: () => ['deploy_vercel.yaml', 'deploy_prod.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
            });

            await service.deploy('work-1', 'user-1', {});

            const { variables } = captureCalls(githubPlugin);
            const deployProviderVar = variables.find((v: any) => v.key === 'DEPLOY_PROVIDER');
            expect(deployProviderVar?.value).toBe('vercel');
        });
    });

    describe('EW-616 cluster-source enforcement + kubeconfig substitution', () => {
        const k8sPlugin = {
            id: 'k8s',
            getWorkflowFilenames: () => ['deploy_k8s.yaml'],
            getDeploymentSecrets: jest.fn().mockResolvedValue({}),
        };

        const originalEnv = process.env;

        beforeEach(() => {
            process.env = { ...originalEnv };
            delete process.env.EVER_WORKS_K8S_WORKS_KUBECONFIG;
            delete process.env.EVER_WORKS_K8S_WORKS_SHARED_KUBECONFIG;
            delete process.env.EVER_WORKS_K8S_GAUZY_KUBECONFIG;
        });

        afterEach(() => {
            process.env = originalEnv;
        });

        it('back-compat: no clusterSource + customer-owned org + user kubeconfig → uses user kubeconfig as K8S_TOKEN', async () => {
            const { service, githubPlugin } = buildService({
                plugin: k8sPlugin,
                token: 'user-pasted-yaml',
                settings: {},
                websiteOwner: 'acme',
            });

            await service.deploy('work-1', 'user-1', {});

            const { secrets } = captureCalls(githubPlugin);
            const k8sToken = secrets.find((s: any) => s.key === 'K8S_TOKEN');
            expect(k8sToken?.value).toBe('user-pasted-yaml');
        });

        it('k8s-works-shared + ever-works-cloud → substitutes EVER_WORKS_K8S_WORKS_SHARED_KUBECONFIG as K8S_TOKEN', async () => {
            process.env.EVER_WORKS_K8S_WORKS_SHARED_KUBECONFIG = 'shared-yaml';
            const { service, githubPlugin } = buildService({
                plugin: k8sPlugin,
                token: 'user-pasted-yaml-should-be-ignored',
                settings: { clusterSource: 'k8s-works-shared' },
                websiteOwner: 'ever-works-cloud',
            });

            await service.deploy('work-1', 'user-1', {});

            const { secrets } = captureCalls(githubPlugin);
            const k8sToken = secrets.find((s: any) => s.key === 'K8S_TOKEN');
            expect(k8sToken?.value).toBe('shared-yaml');
        });

        it('k8s-works + admin + ever-works → substitutes EVER_WORKS_K8S_WORKS_KUBECONFIG (internal/admin path)', async () => {
            process.env.EVER_WORKS_K8S_WORKS_KUBECONFIG = 'internal-yaml';
            const { service, githubPlugin } = buildService({
                plugin: k8sPlugin,
                token: 'user-yaml-ignored',
                settings: { clusterSource: 'k8s-works' },
                websiteOwner: 'ever-works',
                isPlatformAdmin: true,
            });

            await service.deploy('work-1', 'user-1', {});

            const { secrets } = captureCalls(githubPlugin);
            expect(secrets.find((s: any) => s.key === 'K8S_TOKEN')?.value).toBe('internal-yaml');
        });

        it('legacy k8s-gauzy + admin + ever-works → still resolves via EVER_WORKS_K8S_WORKS_KUBECONFIG', async () => {
            process.env.EVER_WORKS_K8S_WORKS_KUBECONFIG = 'internal-yaml';
            const { service, githubPlugin } = buildService({
                plugin: k8sPlugin,
                token: 'user-yaml-ignored',
                settings: { clusterSource: 'k8s-gauzy' },
                websiteOwner: 'ever-works',
                isPlatformAdmin: true,
            });

            await service.deploy('work-1', 'user-1', {});

            const { secrets } = captureCalls(githubPlugin);
            expect(secrets.find((s: any) => s.key === 'K8S_TOKEN')?.value).toBe('internal-yaml');
        });

        it('rejects a non-admin picking k8s-works with a BadRequest (admin-only cluster)', async () => {
            process.env.EVER_WORKS_K8S_WORKS_KUBECONFIG = 'internal-yaml';
            const { service } = buildService({
                plugin: k8sPlugin,
                settings: { clusterSource: 'k8s-works' },
                websiteOwner: 'ever-works',
                isPlatformAdmin: false,
            });

            await expect(service.deploy('work-1', 'user-1', {})).rejects.toThrow(
                /restricted to platform admins/i,
            );
        });

        it('rejects an admin picking k8s-works for a non-ever-works Work (wrong org)', async () => {
            process.env.EVER_WORKS_K8S_WORKS_KUBECONFIG = 'internal-yaml';
            const { service } = buildService({
                plugin: k8sPlugin,
                settings: { clusterSource: 'k8s-works' },
                websiteOwner: 'acme',
                isPlatformAdmin: true,
            });

            await expect(service.deploy('work-1', 'user-1', {})).rejects.toThrow(
                /requires the website repo to live in the 'ever-works' GitHub org/,
            );
        });

        it('rejects ever-works-cloud + custom-kubeconfig with a BadRequest (cell C)', async () => {
            const { service } = buildService({
                plugin: k8sPlugin,
                settings: { clusterSource: 'custom-kubeconfig' },
                websiteOwner: 'ever-works-cloud',
            });

            await expect(service.deploy('work-1', 'user-1', {})).rejects.toThrow(
                /cross-tenant exposure/i,
            );
        });

        it('surfaces a clear "not available yet" error for k8s-works-shared before its cluster is provisioned', async () => {
            // EVER_WORKS_K8S_WORKS_SHARED_KUBECONFIG intentionally absent.
            const { service } = buildService({
                plugin: k8sPlugin,
                settings: { clusterSource: 'k8s-works-shared' },
                websiteOwner: 'acme',
            });

            const InternalServerErrorException =
                require('@nestjs/common').InternalServerErrorException;
            await expect(service.deploy('work-1', 'user-1', {})).rejects.toBeInstanceOf(
                InternalServerErrorException,
            );
            await expect(service.deploy('work-1', 'user-1', {})).rejects.toThrow(
                /not available yet/i,
            );
        });

        it('rejects k8s-works with InternalServerError when EVER_WORKS_K8S_WORKS_KUBECONFIG is not provisioned (operator gap, not user error)', async () => {
            // env var intentionally absent; admin + ever-works passes validation
            // so the flow reaches the (failing) env-var resolution.
            const { service } = buildService({
                plugin: k8sPlugin,
                settings: { clusterSource: 'k8s-works' },
                websiteOwner: 'ever-works',
                isPlatformAdmin: true,
            });

            const InternalServerErrorException =
                require('@nestjs/common').InternalServerErrorException;
            await expect(service.deploy('work-1', 'user-1', {})).rejects.toBeInstanceOf(
                InternalServerErrorException,
            );
            await expect(service.deploy('work-1', 'user-1', {})).rejects.toThrow(
                /EVER_WORKS_K8S_WORKS_KUBECONFIG is not configured/,
            );
        });

        it('discards the PLATFORM_MANAGED sentinel token from the facade when substituting kubeconfig', async () => {
            // When the user picked a platform-managed source without
            // pasting a kubeconfig, DeployFacade returns a sentinel token.
            // DeployService.resolveDeployToken() must ignore it and read
            // the platform env var instead.
            process.env.EVER_WORKS_K8S_WORKS_KUBECONFIG = 'real-platform-yaml';
            const sentinel = '__ever-works-platform-managed-kubeconfig__';
            const { service, githubPlugin } = buildService({
                plugin: k8sPlugin,
                token: sentinel,
                settings: { clusterSource: 'k8s-works' },
                websiteOwner: 'ever-works',
                isPlatformAdmin: true,
            });

            await service.deploy('work-1', 'user-1', {});

            const { secrets } = captureCalls(githubPlugin);
            const k8sToken = secrets.find((s: any) => s.key === 'K8S_TOKEN');
            expect(k8sToken?.value).toBe('real-platform-yaml');
            // The sentinel must never leak into any pushed secret.
            for (const s of secrets) {
                expect(s.value).not.toBe(sentinel);
            }
        });

        it('skips matrix enforcement entirely for non-k8s providers', async () => {
            const { service, githubPlugin } = buildService({
                deployProvider: 'vercel',
                plugin: {
                    id: 'vercel',
                    getWorkflowFilenames: () => ['deploy_vercel.yaml'],
                    getDeploymentSecrets: jest.fn().mockResolvedValue({}),
                },
                // a non-admin picking k8s-works WOULD trip the k8s matrix, but
                // vercel is not k8s so the matrix must not be consulted at all.
                settings: { clusterSource: 'k8s-works' },
                websiteOwner: 'ever-works-cloud',
                isPlatformAdmin: false,
                token: 'vercel-deploy-token',
            });

            await expect(service.deploy('work-1', 'user-1', {})).resolves.toMatchObject({
                dispatched: true,
            });

            const { secrets } = captureCalls(githubPlugin);
            expect(secrets.find((s: any) => s.key === 'VERCEL_TOKEN')?.value).toBe(
                'vercel-deploy-token',
            );
        });
    });

    /**
     * EW-741 — reconcile the managed subdomain with `WorkCustomDomain` rows.
     *
     * Spec §4.6 mandates that the managed subdomain stays as the primary
     * Ingress host whenever the platform allocated one, and that every active
     * custom domain rides alongside it as an additional Ingress rule. Adding
     * or removing a custom domain must never mutate `managedSubdomain`, and
     * `extraHosts` must be deduped + normalized so the workflow secret stays
     * stable across deploys.
     */
    describe('EW-741 — managed subdomain ↔ custom domain reconciliation', () => {
        const getDeploymentSecrets = jest
            .fn()
            // Mirror the real k8s plugin's behavior: forward the orchestrator's
            // ingressHost / extraHosts into the K8S_* secrets surface so the
            // workflow gets both. Anything the orchestrator omits stays
            // omitted — this is what the test assertions key off.
            .mockImplementation(async (settings: Record<string, unknown>) => {
                const out: Record<string, string> = { K8S_NAMESPACE: 'apps' };
                if (typeof settings.ingressHost === 'string' && settings.ingressHost) {
                    out.K8S_INGRESS_HOST = settings.ingressHost;
                }
                if (Array.isArray(settings.extraHosts) && settings.extraHosts.length > 0) {
                    out.K8S_EXTRA_HOSTS = (settings.extraHosts as string[]).join(',');
                }
                return out;
            });

        beforeEach(() => {
            getDeploymentSecrets.mockClear();
        });

        it('combines managed subdomain + custom domains into Ingress hosts (k8s)', async () => {
            const { service, githubPlugin, customDomainRepository } = buildService({
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets,
                },
                deployProvider: 'k8s',
                // Persisted managed ingress host (k8s legacy path derives this
                // from `work.website`). Acts as the primary Ingress rule.
                website: 'https://managed.example.com',
            });
            customDomainRepository.findByWork.mockResolvedValueOnce([
                { domain: 'foo.example.com' },
                { domain: 'bar.example.com' },
                // Already-present primary — must be deduped out of extraHosts.
                { domain: 'MANAGED.example.com' },
            ]);

            await service.deploy('work-1', 'user-1', {});

            const { secrets } = captureCalls(githubPlugin);
            const byKey = Object.fromEntries(secrets.map((s: any) => [s.key, s.value]));
            expect(byKey.K8S_INGRESS_HOST).toBe('managed.example.com');
            // Both custom domains travel as extraHosts; the duplicate of the
            // primary is dropped. Lowercased + comma-separated.
            expect(byKey.K8S_EXTRA_HOSTS).toBe('foo.example.com,bar.example.com');

            // Settings passed to the k8s plugin carry the combined shape so
            // any plugin that wants to render multi-host TLS directly can.
            const callSettings = getDeploymentSecrets.mock.calls[0][0];
            expect(callSettings.ingressHost).toBe('managed.example.com');
            expect(callSettings.extraHosts).toEqual(['foo.example.com', 'bar.example.com']);
        });

        it('omits K8S_EXTRA_HOSTS when no custom domains exist', async () => {
            const { service, githubPlugin } = buildService({
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets,
                },
                deployProvider: 'k8s',
                website: 'https://managed.example.com',
            });

            await service.deploy('work-1', 'user-1', {});

            const { secrets } = captureCalls(githubPlugin);
            const keys = secrets.map((s: any) => s.key);
            expect(keys).toContain('K8S_INGRESS_HOST');
            expect(keys).not.toContain('K8S_EXTRA_HOSTS');
        });

        it('preserves extraHosts when the EW-734 allocator runs (flag ON)', async () => {
            process.env.K8S_MANAGED_SUBDOMAIN = 'true';
            process.env.EVER_WORKS_DEPLOY_LB_HOSTNAME = 'lb.ever.works';
            try {
                const ensureRecord = jest.fn().mockResolvedValue(undefined);
                const {
                    service,
                    githubPlugin,
                    customDomainRepository,
                    dnsService,
                    subdomainAllocator,
                } = buildService({
                    plugin: {
                        id: 'k8s',
                        getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                        getDeploymentSecrets,
                    },
                    deployProvider: 'k8s',
                    // No `website` so the legacy path leaves `ingressHost`
                    // unset and the EW-734 allocator wins.
                });
                dnsService.getProvider.mockReturnValue({ ensureRecord });
                subdomainAllocator.allocate.mockResolvedValueOnce({
                    subdomain: 'fresh',
                    fqdn: 'fresh.ever.works',
                    rootDomain: 'ever.works',
                    allocated: true,
                });
                customDomainRepository.findByWork.mockResolvedValueOnce([
                    { domain: 'tools.example.com' },
                ]);

                await service.deploy('work-1', 'user-1', {});

                const { secrets } = captureCalls(githubPlugin);
                const byKey = Object.fromEntries(secrets.map((s: any) => [s.key, s.value]));
                expect(byKey.K8S_INGRESS_HOST).toBe('fresh.ever.works');
                expect(byKey.K8S_EXTRA_HOSTS).toBe('tools.example.com');
            } finally {
                delete process.env.K8S_MANAGED_SUBDOMAIN;
                delete process.env.EVER_WORKS_DEPLOY_LB_HOSTNAME;
            }
        });

        describe('EW-734 allocator + a record the zone holds for another host', () => {
            const k8sPlugin = () => ({
                id: 'k8s',
                getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                getDeploymentSecrets,
            });

            beforeEach(() => {
                process.env.K8S_MANAGED_SUBDOMAIN = 'true';
                process.env.EVER_WORKS_DEPLOY_LB_HOSTNAME = 'lb.ever.works';
            });
            afterEach(() => {
                delete process.env.K8S_MANAGED_SUBDOMAIN;
                delete process.env.EVER_WORKS_DEPLOY_LB_HOSTNAME;
            });

            function setUp(ensureRecord: jest.Mock, allocated = false, subdomain = 'taken') {
                const built = buildService({ plugin: k8sPlugin(), deployProvider: 'k8s' });
                built.dnsService.getProvider.mockReturnValue({ ensureRecord });
                built.subdomainAllocator.allocate.mockResolvedValueOnce({
                    subdomain,
                    fqdn: `${subdomain}.ever.works`,
                    rootDomain: 'ever.works',
                    allocated,
                });
                return built;
            }

            const conflict = () =>
                new DnsRecordConflictError('taken.ever.works', 'CNAME', 'other-host.example.net');

            it('releases a label this deploy just allocated when the provider refuses it', async () => {
                const ensureRecord = jest.fn().mockRejectedValue(conflict());
                const { service, githubPlugin, workRepository, work } = setUp(ensureRecord, true);

                await service.deploy('work-1', 'user-1', {});

                expect(workRepository.update).toHaveBeenCalledWith(work.id, {
                    managedSubdomain: null,
                });
                const keys = captureCalls(githubPlugin).secrets.map((s: any) => s.key);
                expect(keys).not.toContain('K8S_INGRESS_HOST');
            });

            it('keeps a label the Work already held when the provider refuses it (an LB move can make its own record look foreign)', async () => {
                const ensureRecord = jest.fn().mockRejectedValue(conflict());
                const { service, workRepository } = setUp(ensureRecord, false);

                await service.deploy('work-1', 'user-1', {});

                expect(workRepository.update).not.toHaveBeenCalledWith(expect.anything(), {
                    managedSubdomain: null,
                });
            });

            it('never routes a persisted reserved claim and sends no DNS write for it', async () => {
                const ensureRecord = jest.fn().mockResolvedValue(undefined);
                const { service, githubPlugin } = setUp(ensureRecord, false, 'mcp');

                await service.deploy('work-1', 'user-1', {});

                expect(ensureRecord).not.toHaveBeenCalled();
                const keys = captureCalls(githubPlugin).secrets.map((s: any) => s.key);
                expect(keys).not.toContain('K8S_INGRESS_HOST');
            });

            it('keeps the host off the Ingress when the provider refuses to repoint it', async () => {
                const ensureRecord = jest
                    .fn()
                    .mockRejectedValue(
                        new DnsRecordConflictError(
                            'taken.ever.works',
                            'CNAME',
                            'other-host.example.net',
                        ),
                    );
                const { service, githubPlugin } = setUp(ensureRecord);

                await expect(service.deploy('work-1', 'user-1', {})).resolves.toMatchObject({
                    dispatched: true,
                });

                expect(ensureRecord).toHaveBeenCalledWith(
                    expect.objectContaining({ host: 'taken.ever.works', target: 'lb.ever.works' }),
                );
                const { secrets } = captureCalls(githubPlugin);
                const keys = secrets.map((s: any) => s.key);
                expect(keys).not.toContain('K8S_INGRESS_HOST');
            });

            it('still routes the host when DNS fails for another reason (logged, as before)', async () => {
                const ensureRecord = jest.fn().mockRejectedValue(new Error('cf api down'));
                const { service, githubPlugin } = setUp(ensureRecord);

                await service.deploy('work-1', 'user-1', {});

                const { secrets } = captureCalls(githubPlugin);
                const byKey = Object.fromEntries(secrets.map((s: any) => [s.key, s.value]));
                expect(byKey.K8S_INGRESS_HOST).toBe('taken.ever.works');
            });
        });

        it('falls back gracefully when the custom-domain lookup fails', async () => {
            const { service, githubPlugin, customDomainRepository } = buildService({
                plugin: {
                    id: 'k8s',
                    getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                    getDeploymentSecrets,
                },
                deployProvider: 'k8s',
                website: 'https://managed.example.com',
            });
            customDomainRepository.findByWork.mockRejectedValueOnce(new Error('db down'));

            // The deploy must still dispatch with just the managed subdomain.
            await expect(service.deploy('work-1', 'user-1', {})).resolves.toMatchObject({
                dispatched: true,
            });
            const { secrets } = captureCalls(githubPlugin);
            const keys = secrets.map((s: any) => s.key);
            expect(keys).toContain('K8S_INGRESS_HOST');
            expect(keys).not.toContain('K8S_EXTRA_HOSTS');
        });

        describe('stored rows and saved hosts under a platform root (warn, never filter)', () => {
            const NAMES = [
                'EVER_WORKS_DOMAIN',
                'EVER_WORKS_APPS_DOMAIN',
                'EVER_WORKS_APPS_MANAGED_DOMAIN',
            ] as const;
            const original: Record<string, string | undefined> = {};
            let warn: jest.SpyInstance;
            let log: jest.SpyInstance;

            beforeEach(() => {
                for (const name of NAMES) original[name] = process.env[name];
                process.env.EVER_WORKS_DOMAIN = 'ever.works';
                delete process.env.EVER_WORKS_APPS_DOMAIN;
                process.env.EVER_WORKS_APPS_MANAGED_DOMAIN = 'ever.app';
                warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
                log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
            });

            afterEach(() => {
                // Only this block's spies: the suite-level getDeploymentSecrets keeps its implementation.
                warn.mockRestore();
                log.mockRestore();
                for (const name of NAMES) {
                    if (original[name] === undefined) delete process.env[name];
                    else process.env[name] = original[name];
                }
            });

            const platformWarnings = () =>
                warn.mock.calls
                    .map((call) => String(call[0]))
                    .filter((line) => line.includes('under a platform root domain'));

            it('keeps a stored row under the root on the Ingress and warns once (Work id + domain)', async () => {
                const { service, githubPlugin, customDomainRepository } = buildService({
                    plugin: {
                        id: 'k8s',
                        getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                        getDeploymentSecrets,
                    },
                    deployProvider: 'k8s',
                    website: 'https://managed.example.com',
                });
                customDomainRepository.findByWork.mockResolvedValueOnce([
                    { domain: 'timetrack.ever.works' },
                    { domain: 'shop.ever.app' },
                    { domain: 'tools.example.com' },
                    { domain: 'evil-ever.works' },
                ]);

                await service.deploy('work-1', 'user-1', {});

                // Nothing is filtered: every stored row still travels to the Ingress.
                const { secrets } = captureCalls(githubPlugin);
                const byKey = Object.fromEntries(secrets.map((s: any) => [s.key, s.value]));
                expect(byKey.K8S_EXTRA_HOSTS).toBe(
                    'timetrack.ever.works,shop.ever.app,tools.example.com,evil-ever.works',
                );
                expect(getDeploymentSecrets.mock.calls[0][0].extraHosts).toEqual([
                    'timetrack.ever.works',
                    'shop.ever.app',
                    'tools.example.com',
                    'evil-ever.works',
                ]);

                // One WARN per deploy, naming the Work and only the rows under a root.
                const lines = platformWarnings();
                expect(lines).toHaveLength(1);
                expect(lines[0]).toContain('Work work-1');
                expect(lines[0]).toContain('"timetrack.ever.works", "shop.ever.app"');
                expect(lines[0]).not.toContain('tools.example.com');
                expect(lines[0]).not.toContain('evil-ever.works');
            });

            it('quotes a stored value, so a newline in it cannot start a forged log line', async () => {
                const { service, work } = buildService({
                    plugin: { id: 'k8s', getWorkflowFilenames: () => ['deploy_k8s.yaml'] },
                    deployProvider: 'k8s',
                });

                (service as any).warnPlatformRootCustomDomains(work, ['x\nFORGED.ever.works']);

                const lines = platformWarnings();
                expect(lines).toHaveLength(1);
                expect(lines[0]).not.toContain('\n');
                expect(lines[0]).toContain('"x\\nforged.ever.works"');
            });

            it('does not warn when no stored row is under a root', async () => {
                const { service, customDomainRepository } = buildService({
                    plugin: {
                        id: 'k8s',
                        getWorkflowFilenames: () => ['deploy_k8s.yaml'],
                        getDeploymentSecrets,
                    },
                    deployProvider: 'k8s',
                    website: 'https://managed.example.com',
                });
                customDomainRepository.findByWork.mockResolvedValueOnce([
                    { domain: 'tools.example.com' },
                ]);

                await service.deploy('work-1', 'user-1', {});

                expect(platformWarnings()).toEqual([]);
            });

            it('keeps a saved shared-cluster k8s ingressHost under the root and warns', async () => {
                const { service, work } = buildService({
                    plugin: { id: 'k8s', getWorkflowFilenames: () => ['deploy_k8s.yaml'] },
                    deployProvider: 'k8s',
                });
                const settings = {
                    clusterSource: 'k8s-works-shared',
                    ingressHost: 'Login.Ever.Works',
                };

                const merged = await (service as any).applyManagedSubdomain(work, settings);

                expect(merged.ingressHost).toBe('Login.Ever.Works');
                const lines = platformWarnings();
                expect(lines).toHaveLength(1);
                expect(lines[0]).toContain('Work work-1');
                expect(lines[0]).toContain('shared cluster');
                expect(lines[0]).toContain('"login.ever.works"');
            });

            it.each([
                [
                    'another cluster source',
                    { clusterSource: 'k8s-works', ingressHost: 'login.ever.works' },
                ],
                [
                    'a host outside the root',
                    { clusterSource: 'k8s-works-shared', ingressHost: 'shop.example.com' },
                ],
            ])('does not warn about a saved ingressHost on %s', async (_label, settings) => {
                const { service, work } = buildService({
                    plugin: { id: 'k8s', getWorkflowFilenames: () => ['deploy_k8s.yaml'] },
                    deployProvider: 'k8s',
                });

                const merged = await (service as any).applyManagedSubdomain(work, settings);

                expect(merged.ingressHost).toBe(settings.ingressHost);
                expect(platformWarnings()).toEqual([]);
            });
        });
    });

    /**
     * EW (owner item #3b) — authoritative, server-side namespace enforcement.
     *
     * The k8s `namespace` field is free-text; before this the deploy path had
     * NO server-side check, so a shared-cluster deploy could target
     * `ever-works` / `kube-system` / another tenant. `resolveDeployNamespace`
     * OVERRIDES the namespace with a deterministic per-tenant one on shared /
     * managed clusters and REJECTS any reserved namespace on every source.
     */
    describe('server-side namespace enforcement (owner item #3b)', () => {
        // Reflect the namespace the orchestrator injected into the K8S_NAMESPACE
        // secret so we can assert on what the workflow will actually receive.
        const nsSecrets = jest
            .fn()
            .mockImplementation(async (settings: Record<string, unknown>) => ({
                K8S_NAMESPACE:
                    typeof settings.namespace === 'string' ? settings.namespace : 'ever-works',
            }));

        const k8sPlugin = () => ({
            id: 'k8s',
            getWorkflowFilenames: () => ['deploy_k8s.yaml'],
            getDeploymentSecrets: nsSecrets,
        });

        const originalEnv = process.env;
        beforeEach(() => {
            nsSecrets.mockClear();
            process.env = { ...originalEnv };
            delete process.env.EVER_WORKS_K8S_WORKS_SHARED_KUBECONFIG;
            delete process.env.EVER_WORKS_K8S_WORKS_KUBECONFIG;
            delete process.env.EVER_WORKS_DEPLOY_NAMESPACE;
        });
        afterEach(() => {
            process.env = originalEnv;
        });

        it('shared cluster (k8s-works-shared) OVERRIDES a user namespace with a per-tenant one', async () => {
            process.env.EVER_WORKS_K8S_WORKS_SHARED_KUBECONFIG = 'shared-yaml';
            const { service, githubPlugin } = buildService({
                plugin: k8sPlugin(),
                deployProvider: 'k8s',
                websiteOwner: 'acme',
                // A hostile user tries to target the platform's own namespace.
                settings: { clusterSource: 'k8s-works-shared', namespace: 'kube-system' },
            });

            await service.deploy('work-1', 'user-1', {});

            const settingsArg = nsSecrets.mock.calls[0][0];
            expect(settingsArg.namespace).toBe('ever-works-tenants-user-1');
            const byKey = Object.fromEntries(
                captureCalls(githubPlugin).secrets.map((s: any) => [s.key, s.value]),
            );
            // The user's `kube-system` never reaches the pushed secret.
            expect(byKey.K8S_NAMESPACE).toBe('ever-works-tenants-user-1');
        });

        it('honours EVER_WORKS_DEPLOY_NAMESPACE as the per-tenant base', async () => {
            process.env.EVER_WORKS_K8S_WORKS_SHARED_KUBECONFIG = 'shared-yaml';
            process.env.EVER_WORKS_DEPLOY_NAMESPACE = 'tenants';
            const { service } = buildService({
                plugin: k8sPlugin(),
                deployProvider: 'k8s',
                websiteOwner: 'acme',
                settings: { clusterSource: 'k8s-works-shared' },
            });

            await service.deploy('work-1', 'user-1', {});

            expect(nsSecrets.mock.calls[0][0].namespace).toBe('tenants-user-1');
        });

        it('the managed ever-works provider always gets a per-tenant namespace', async () => {
            const { service } = buildService({
                plugin: k8sPlugin(),
                deployProvider: 'ever-works',
                websiteOwner: 'acme',
                token: 'platform-managed-kubeconfig',
                settings: { namespace: 'ever-works' },
            });

            await service.deploy('work-1', 'user-1', {});

            expect(nsSecrets.mock.calls[0][0].namespace).toBe('ever-works-tenants-user-1');
        });

        it('rejects a reserved namespace on custom-kubeconfig (blocklist applies to every source)', async () => {
            const { service } = buildService({
                plugin: k8sPlugin(),
                deployProvider: 'k8s',
                websiteOwner: 'acme',
                token: 'user-pasted-yaml',
                settings: { clusterSource: 'custom-kubeconfig', namespace: 'ever-works' },
            });

            await expect(service.deploy('work-1', 'user-1', {})).rejects.toThrow(/reserved/i);
        });

        it('rejects a kube-* namespace on the admin internal cluster (k8s-works)', async () => {
            process.env.EVER_WORKS_K8S_WORKS_KUBECONFIG = 'internal-yaml';
            const { service } = buildService({
                plugin: k8sPlugin(),
                deployProvider: 'k8s',
                websiteOwner: 'ever-works',
                isPlatformAdmin: true,
                settings: { clusterSource: 'k8s-works', namespace: 'kube-flannel' },
            });

            await expect(service.deploy('work-1', 'user-1', {})).rejects.toThrow(/reserved/i);
        });

        it('passes a valid custom-kubeconfig namespace through unchanged', async () => {
            const { service } = buildService({
                plugin: k8sPlugin(),
                deployProvider: 'k8s',
                websiteOwner: 'acme',
                token: 'user-pasted-yaml',
                settings: { clusterSource: 'custom-kubeconfig', namespace: 'my-team' },
            });

            await service.deploy('work-1', 'user-1', {});

            expect(nsSecrets.mock.calls[0][0].namespace).toBe('my-team');
        });

        it('leaves the namespace untouched (plugin default) when none is supplied on a user cluster', async () => {
            const { service } = buildService({
                plugin: k8sPlugin(),
                deployProvider: 'k8s',
                websiteOwner: 'acme',
                token: 'user-pasted-yaml',
                settings: { clusterSource: 'custom-kubeconfig' },
            });

            await service.deploy('work-1', 'user-1', {});

            // No override injected → plugin falls back to its own default.
            expect(nsSecrets.mock.calls[0][0].namespace).toBeUndefined();
        });

        it('does not touch the namespace for non-k8s providers (Vercel)', async () => {
            const { service } = buildService({
                deployProvider: 'vercel',
                plugin: {
                    id: 'vercel',
                    getWorkflowFilenames: () => ['deploy_vercel.yaml'],
                    getDeploymentSecrets: nsSecrets,
                },
                token: 'vercel-token',
                settings: { namespace: 'kube-system' },
            });

            await service.deploy('work-1', 'user-1', {});

            // Vercel has no namespace concept — the reserved value is ignored,
            // not rejected, and no per-tenant override is applied.
            expect(nsSecrets.mock.calls[0][0].namespace).toBe('kube-system');
        });
    });
    describe('Cloudflare Workers provider', () => {
        const originalEnv = process.env;

        beforeEach(() => {
            process.env = { ...originalEnv };
            delete process.env.CLOUDFLARE_DEPLOY_API_TOKEN;
        });

        afterEach(() => {
            process.env = originalEnv;
        });

        const cloudflarePlugin = () => ({
            id: 'cloudflare',
            getWorkflowFilenames: () => ['deploy_cloudflare.yaml'],
            getDeploymentSecrets: jest.fn().mockResolvedValue({
                CLOUDFLARE_ACCOUNT_ID: 'acct',
                CLOUDFLARE_WORKER_NAME: 'ew-crm',
                CLOUDFLARE_HOSTNAME: 'crm.ever.works',
            }),
        });

        it('allocates the managed subdomain from the slug without awesome-, hands it to the plugin and dispatches deploy_cloudflare.yaml', async () => {
            const plugin = cloudflarePlugin();
            const {
                service,
                work,
                githubPlugin,
                subdomainAllocator,
                dnsService,
                deploymentRepository,
            } = buildService({
                plugin,
                deployProvider: 'cloudflare',
                token: 'cf-member-token',
                settings: { accountId: 'a'.repeat(32) },
            });
            (work as any).slug = 'awesome-crm';
            subdomainAllocator.allocate.mockResolvedValueOnce({
                subdomain: 'crm',
                fqdn: 'crm.ever.works',
                rootDomain: 'ever.works',
                allocated: true,
            });

            await service.deploy('work-1', 'user-1', {});

            expect(subdomainAllocator.allocate).toHaveBeenCalledWith(work, undefined, {
                baseLabel: 'crm',
            });
            expect(plugin.getDeploymentSecrets).toHaveBeenCalledWith(
                expect.objectContaining({
                    accountId: 'a'.repeat(32),
                    managedSubdomain: 'crm',
                    workSlug: 'awesome-crm',
                    platformManaged: false,
                }),
            );
            const { secrets, dispatches } = captureCalls(githubPlugin);
            const byKey = Object.fromEntries(secrets.map((s: any) => [s.key, s.value]));
            expect(byKey.CLOUDFLARE_TOKEN).toBe('cf-member-token');
            expect(byKey.DEPLOY_TOKEN).toBe('cf-member-token');
            expect(byKey.CLOUDFLARE_WORKER_NAME).toBe('ew-crm');
            expect(byKey.CLOUDFLARE_HOSTNAME).toBe('crm.ever.works');
            expect(dispatches.map((d: any) => d.workflow)).toEqual(['deploy_cloudflare.yaml']);
            // A Workers Custom Domain brings its own DNS record: no CNAME.
            expect(dnsService.ensureWorkSubdomain).not.toHaveBeenCalled();
            // The member's own account: a target of its own (deployTarget).
            expect(deploymentRepository.create).toHaveBeenCalledWith(
                expect.objectContaining({ provider: 'cloudflare', deployTarget: 'cloudflare:own' }),
            );
            // The rebuild check compares the row with the same string.
            await expect(service.describeDeploy('work-1', 'user-1')).resolves.toMatchObject({
                target: 'cloudflare:own',
            });
        });

        it('refuses the deploy for a persisted reserved managed subdomain (the Worker would take the host)', async () => {
            const plugin = cloudflarePlugin();
            const { service, work, githubPlugin } = buildService({
                plugin,
                deployProvider: 'cloudflare',
                token: 'cf-member-token',
            });
            (work as any).managedSubdomain = 'mcp';

            await expect(service.deploy('work-1', 'user-1', {})).rejects.toThrow(/reserved/);

            expect(plugin.getDeploymentSecrets).not.toHaveBeenCalled();
            expect(captureCalls(githubPlugin).dispatches).toHaveLength(0);
        });

        it('reuses a persisted managed subdomain without allocating', async () => {
            const plugin = cloudflarePlugin();
            const { service, work, subdomainAllocator } = buildService({
                plugin,
                deployProvider: 'cloudflare',
                token: 'cf-member-token',
            });
            (work as any).managedSubdomain = 'Tools';

            await service.deploy('work-1', 'user-1', {});

            expect(subdomainAllocator.allocate).not.toHaveBeenCalled();
            expect(plugin.getDeploymentSecrets).toHaveBeenCalledWith(
                expect.objectContaining({ managedSubdomain: 'tools' }),
            );
        });

        it('refuses the deploy when no unique subdomain can be allocated (slugs are not unique across tenants)', async () => {
            const plugin = cloudflarePlugin();
            const { service, subdomainAllocator, githubPlugin } = buildService({
                plugin,
                deployProvider: 'cloudflare',
                token: 'cf-member-token',
            });
            subdomainAllocator.allocate.mockRejectedValueOnce(new Error('db down'));

            await expect(service.deploy('work-1', 'user-1', {})).rejects.toThrow(
                /unique ever\.works subdomain/,
            );

            expect(plugin.getDeploymentSecrets).not.toHaveBeenCalled();
            expect(captureCalls(githubPlugin).dispatches).toHaveLength(0);
        });

        it('refuses to push the platform token to a website repo outside the Ever Works orgs', async () => {
            const plugin = cloudflarePlugin();
            const { service, deployFacade, githubPlugin } = buildService({
                plugin,
                deployProvider: 'cloudflare',
                token: 'cf-platform-token',
                websiteOwner: 'acme',
            });
            const resolved = await deployFacade.getPluginAndTokenAndSettings();
            deployFacade.getPluginAndTokenAndSettings.mockResolvedValue({
                ...resolved,
                settingSources: { apiToken: 'env' },
            });

            await expect(service.deploy('work-1', 'user-1', {})).rejects.toThrow(
                /platform's Cloudflare account/,
            );
            expect(githubPlugin.setActionSecret).not.toHaveBeenCalled();
            expect(githubPlugin.dispatchWorkflow).not.toHaveBeenCalled();
        });

        it('treats a token equal to CLOUDFLARE_DEPLOY_API_TOKEN as the platform token whatever its source', async () => {
            process.env.CLOUDFLARE_DEPLOY_API_TOKEN = 'cf-platform-token';
            const { service, githubPlugin } = buildService({
                plugin: cloudflarePlugin(),
                deployProvider: 'cloudflare',
                token: 'cf-platform-token',
                websiteOwner: 'acme',
            });

            await expect(service.deploy('work-1', 'user-1', {})).rejects.toThrow(
                /platform's Cloudflare account/,
            );
            expect(githubPlugin.dispatchWorkflow).not.toHaveBeenCalled();
        });

        it('deploys an ever-works org website on the platform token in platform-managed mode', async () => {
            const plugin = cloudflarePlugin();
            const { service, deployFacade, githubPlugin, deploymentRepository } = buildService({
                plugin,
                deployProvider: 'cloudflare',
                token: 'cf-platform-token',
                websiteOwner: 'ever-works',
            });
            const resolved = await deployFacade.getPluginAndTokenAndSettings();
            deployFacade.getPluginAndTokenAndSettings.mockResolvedValue({
                ...resolved,
                settingSources: { apiToken: 'env' },
            });

            await service.deploy('work-1', 'user-1', {});

            expect(plugin.getDeploymentSecrets).toHaveBeenCalledWith(
                expect.objectContaining({ platformManaged: true }),
            );
            expect(captureCalls(githubPlugin).dispatches).toHaveLength(1);
            expect(deploymentRepository.create).toHaveBeenCalledWith(
                expect.objectContaining({
                    provider: 'cloudflare',
                    deployTarget: 'cloudflare:platform',
                }),
            );
            await expect(service.describeDeploy('work-1', 'user-1')).resolves.toMatchObject({
                target: 'cloudflare:platform',
            });
        });
    });
});
