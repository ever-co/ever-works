import {
    BadRequestException,
    HttpException,
    HttpStatus,
    Injectable,
    InternalServerErrorException,
    Logger,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { randomBytes } from 'crypto';
import { DeployFacadeService, GitFacadeService } from '@ever-works/agent/facades';
import {
    CLOUDFLARE_DEPLOY_PROVIDER_ID,
    DeploymentContextResolutionError,
    coerceDeploymentClusterSource,
    resolveEffectiveDeploymentContext,
    type EffectiveDeploymentContext,
} from '@ever-works/agent/deployment-context';
import {
    WorkRepository,
    WorkDeploymentRepository,
    WorkCustomDomainRepository,
} from '@ever-works/agent/database';
import { PluginRegistryService } from '@ever-works/agent/plugins';
import {
    Work,
    User,
    DeploymentEnvironment,
    DeploymentTriggerSource,
} from '@ever-works/agent/entities';
import {
    PlatformSyncSecretService,
    WebhookSecretService,
    WorkRuntimeEnvService,
    ZeroFrictionFunnelService,
} from '@ever-works/agent/services';
import {
    DnsRecordConflictError,
    isDnsWildcardEnabled,
    isReservedSubdomainLabel,
    EverWorksDnsService,
    SubdomainAllocator,
    EverWorksDbProvisionService,
} from '@ever-works/agent/ever-works-providers';
import { isAppWorkKind, isRepositoryWorkKind } from '@ever-works/contracts';
import { ZERO_FRICTION_FUNNEL_EVENTS } from '@ever-works/contracts/telemetry';
import { config } from '@ever-works/agent/config';
import { matchPlatformRootDomain } from '@ever-works/agent/utils';
import {
    WebsiteUpdateService,
    getWebsiteTemplateBranch,
    isWebTemplate,
    WebsiteTemplateResolverService,
} from '@ever-works/agent/generators';
import { DeploymentDispatchedEvent } from '@ever-works/agent/events';
import {
    AppDeployRequestService,
    type AppDeployRequestResult,
} from '@ever-works/agent/app-runtime';
import type {
    DeploymentConfig,
    DeploymentResult,
    IDeploymentPlugin,
    SettingSource,
} from '@ever-works/plugin';
import { deployTargetOf, legacyDeployTargetOf } from './deploy-target';
import { ReadPackagesTokenScopeService } from '../oauth/read-packages-token-scope.service';
import type { BatchDeployItemDto, BatchDeployItemResultDto } from './dto/batch-deploy.dto';
import {
    SITE_GIT_TOKEN_PLACEHOLDER,
    SITE_GIT_TOKEN_SECRET_ENV,
    SITE_GIT_TOKEN_URL_ENV,
    SiteGitTokenService,
    type BrokeredSiteGitEnv,
} from './site-git-token.service';

const KUBERNETES_DEPLOY_PROVIDER_ID = 'k8s';
const EVER_WORKS_DEPLOY_PROVIDER_ID = 'ever-works';

/**
 * The website repository secret holding the member's own `readPackagesPat`
 * (the GitHub plugin's read-packages token: the "Connect" OAuth token, or a
 * pasted fine-grained PAT). It was `GITHUB_READ_PACKAGES_TOKEN`, which GitHub
 * refuses (no Actions secret name may start with `GITHUB_`), so it never
 * landed. The `REGISTRY_` prefix keeps it out of the runtime env the classic
 * template's `deploy_k8s.yaml` copies from the repository's secrets.
 */
export const GHCR_READ_TOKEN_SECRET = 'REGISTRY_GHCR_READ_TOKEN';
/** The registry secrets a GHCR (`github` registry) deploy writes from the GHCR pull PATs. */
const GHCR_REGISTRY_SECRET_NAMES: readonly string[] = [
    'REGISTRY_PASSWORD',
    'REGISTRY_USERNAME',
    GHCR_READ_TOKEN_SECRET,
];
/** Every registry secret `syncKubernetesRegistrySecrets` writes or deletes. */
const REGISTRY_SECRET_NAMES: readonly string[] = ['REGISTRY_SERVER', ...GHCR_REGISTRY_SECRET_NAMES];
/**
 * A registry secret GitHub says changed more than this after the platform
 * last wrote it was set by hand since (the slack covers clock skew between
 * the API and GitHub).
 */
const REGISTRY_SECRET_CLOCK_SKEW_MS = 60_000;

/** `work_deployments.platformRegistrySecrets`: name -> when the platform last wrote it (ISO; '' = unknown). */
type PlatformRegistrySecrets = Record<string, string>;

/**
 * What the deployment plugin's `getDeploymentSecrets` gave this deploy:
 * nothing to give (`none`: no such method), its secrets, all pushed
 * (`pushed`), or `failed`: it threw, or a push of one of them failed, so what
 * the repository holds now is not known (`landed`: the names whose push
 * went through).
 */
type PluginSecretsOutcome =
    | { status: 'none' }
    | { status: 'pushed'; secrets: Record<string, string> }
    | { status: 'failed'; landed: string[] };

/**
 * Default workflow filenames to dispatch when a deployment plugin does not
 * implement `getWorkflowFilenames()` (e.g. older plugins without the optional
 * contract method). Vercel returns ['deploy_vercel.yaml', 'deploy_prod.yaml']
 * via the new method; this fallback covers everything else.
 */
const DEFAULT_WORKFLOW_FILES: readonly string[] = ['deploy_prod.yaml'];

/**
 * Actions VARIABLE carrying the data repository's https clone URL, for the
 * sites whose BUILD reads the data repository (the `web` template). See
 * {@link DeployService.setSiteBuildDataRepository}.
 */
export const SITE_BUILD_DATA_REPOSITORY_VARIABLE = 'DATA_REPOSITORY_URL';

interface RepoContext {
    owner: string;
    repo: string;
    token: string;
    publicKey: { key_id: string; key: string };
}

/**
 * Filled while a deploy resolves its hosts. `failed` = a lookup behind them
 * (the Work's custom domains, the managed-subdomain allocator) failed and the
 * deploy went on without its answer, so a host missing from the settings may
 * still be in use: the deploy then deletes none of the plugin's optional
 * secrets (`deleteClearedPluginSecrets`); the next deploy does.
 */
interface HostLookupNotes {
    failed: boolean;
}

export interface DeployOptions {
    teamScope?: string;
    correlationId?: string;
    environment?: DeploymentEnvironment;
    branch?: string;
    prNumber?: number;
    commitSha?: string;
    codeUpdateId?: string;
    triggerSource?: DeploymentTriggerSource;
}

export interface DeployResult {
    dispatched: boolean;
    deploymentId: string;
    /**
     * App Works only (APW-06 §2.2): `true` when the request was put in the
     * latest-wins queue behind the Deployment holding the lock (or matched the
     * entry already there). Absent otherwise — in particular for an ACCEPTED
     * request whose dispatch was still in flight when FR-23's 2 s budget ran out,
     * which is `dispatched: false` too but is not queued behind anything.
     */
    queued?: boolean;
}

/**
 * DeployService handles deployment operations using the plugin system.
 *
 * It coordinates with:
 * - DeployFacade: For provider resolution and token management
 * - GitFacade: For repository operations and secrets
 * - WebsiteUpdateService: For repository updates
 */
@Injectable()
export class DeployService {
    private readonly logger = new Logger(DeployService.name);
    private readonly CRON_SECRET_LENGTH = 32;

    constructor(
        private readonly deployFacade: DeployFacadeService,
        private readonly gitFacade: GitFacadeService,
        private readonly workRepository: WorkRepository,
        private readonly deploymentRepository: WorkDeploymentRepository,
        private readonly pluginRegistry: PluginRegistryService,
        private readonly websiteUpdateService: WebsiteUpdateService,
        private readonly websiteTemplateResolver: WebsiteTemplateResolverService,
        private readonly eventEmitter: EventEmitter2,
        private readonly platformSyncSecretService: PlatformSyncSecretService,
        private readonly webhookSecretService: WebhookSecretService,
        private readonly workRuntimeEnvService: WorkRuntimeEnvService,
        private readonly dnsService: EverWorksDnsService,
        private readonly subdomainAllocator: SubdomainAllocator,
        private readonly funnel: ZeroFrictionFunnelService,
        // EW-741 — reconcile managed subdomain with `WorkCustomDomain` rows.
        // Both must be served by the Ingress simultaneously: the managed
        // subdomain stays as the primary host, and every active custom
        // domain is appended as an additional Ingress rule via the
        // `extraHosts` settings field. Optional in DI so legacy test
        // fixtures that construct DeployService directly (without the
        // custom-domain repo wired) keep working — the merge code treats
        // a missing repo as "no extras".
        private readonly customDomainRepository?: WorkCustomDomainRepository,
        // Auto-provisions a per-Work database on the shared "Ever Works DB"
        // when the Work is in shared mode and none is set. Optional in DI so
        // fixtures that construct DeployService directly keep working (a
        // missing provider means "don't auto-provision", same as feature-off).
        private readonly dbProvisionService?: EverWorksDbProvisionService,
        // APW-06 §2.2's SECOND caller. `deploy()` is reached by the batch route
        // and `POST /api/deploy/works/:id` (the legacy rollback route refuses an
        // App Work first); an App Work arriving through either must take the App
        // path, not the website one.
        // Optional in DI for the same reason as the two above — fixtures
        // construct this service directly — and an absent service is a named
        // refusal rather than a silent fall-through to the website path, which
        // would push the member's App repository at a website provider.
        private readonly appDeployRequest?: AppDeployRequestService,
        // Per-site, one-repo git tokens (security audit 2026-11-07). Optional
        // in DI for the same reason as the three above; absent means "the
        // broker does not apply" and every site keeps the env-token path.
        private readonly siteGitTokenService?: SiteGitTokenService,
        // Asks GitHub for a stored read-packages token's scopes, so a token
        // broader than `read:packages` is not handed to a site. Optional in
        // DI for the same reason as the four above; absent means "not
        // checked" and the token is used as before.
        private readonly readPackagesTokenScope?: ReadPackagesTokenScopeService,
    ) {}

    /**
     * EW-734 — feature flag gating the collision-safe managed-subdomain
     * extension to the k8s deploy path. When OFF (default), the legacy
     * `applyEverWorksSubdomain` runs as today and the 7 already-deployed
     * k8s Works see zero behavior change. When ON, the deploy path ALSO
     * allocates+persists a unique `*.ever.works` for `deployProvider='k8s'`
     * via `SubdomainAllocator` and uses it as the Ingress host.
     *
     * Read once via the getter — `process.env` mutations between calls
     * (test setups) are respected without touching DI.
     */
    private get isManagedSubdomainForK8sEnabled(): boolean {
        return process.env.K8S_MANAGED_SUBDOMAIN === 'true';
    }

    /**
     * Optional fields that target a preview or scheduled deploy. When all are
     * omitted, this behaves exactly like the original production-only call.
     */
    static buildEnvironmentOptions(opts: DeployOptions): {
        environment: DeploymentEnvironment;
        branch?: string;
        prNumber?: number;
        commitSha?: string;
        codeUpdateId?: string;
        triggerSource: DeploymentTriggerSource;
    } {
        return {
            environment: opts.environment ?? DeploymentEnvironment.PRODUCTION,
            branch: opts.branch,
            prNumber: opts.prNumber,
            commitSha: opts.commitSha,
            codeUpdateId: opts.codeUpdateId,
            triggerSource: opts.triggerSource ?? DeploymentTriggerSource.MANUAL,
        };
    }

    /**
     * Deploy a work using its configured deployment provider.
     *
     * Returns the dispatched flag plus the deployment-history row id so the
     * caller can start verification keyed by environment.
     */
    /**
     * APW-06 §2.2 — route an App Work's deploy to the App request path.
     *
     * `DeployResult` carries `{ dispatched, deploymentId }`, which is what every
     * caller of {@link deploy} reads, so an ACCEPTED or QUEUED request maps
     * straight onto it. A refusal cannot: the callers treat a resolved
     * `DeployResult` as "we queued something", and `deployBatch` records it as a
     * success. So a refusal throws, carrying the request service's own status
     * and code — `422 APP_DEPLOY_PRECONDITIONS`, `409 APP_DEPLOY_IN_PROGRESS`,
     * `422 worker_not_isolated` — which is the same body
     * `work-app-deploy.controller.ts` answers with, so the two paths cannot
     * describe one refusal two ways.
     *
     * `trigger` is `manual` rather than the caller's `triggerSource`: the FR-23
     * sources are a different vocabulary (`manual` · `build` · `domain-change` ·
     * `rollback` · `target-saved`) and mapping `scheduled` onto one of them would
     * invent a source the spec does not have. A scheduled App deploy is a manual
     * one as far as the Deployment row is concerned, until APW-06 gives
     * schedules a source of their own.
     */
    private async deployAppWork(
        workId: string,
        userId: string,
        options: DeployOptions,
    ): Promise<DeployResult> {
        if (!this.appDeployRequest) {
            throw new BadRequestException({
                status: 'error',
                code: 'app_deploy_unavailable',
                message:
                    'This process cannot request an App Work Deployment: the App deploy request ' +
                    'service is not available. Nothing was queued.',
            });
        }

        const result: AppDeployRequestResult = await this.appDeployRequest.request({
            workId,
            userId,
            trigger: 'manual',
            ...(options.commitSha ? { headCommitSha: options.commitSha } : {}),
            ...(options.branch ? { branch: options.branch } : {}),
        });

        if (result.status === 'refused' || !result.deploymentId) {
            throw new HttpException(
                {
                    status: 'error',
                    code: result.code ?? 'app_deploy_refused',
                    message:
                        result.unmet[0]?.message ??
                        'The App Work Deployment was refused; nothing was queued.',
                    unmet: result.unmet,
                },
                result.httpStatus || HttpStatus.UNPROCESSABLE_ENTITY,
            );
        }

        // Two successes answer `dispatched: false`, and they are not the same:
        //  - `queued`: the row is in the latest-wins queue of one and runs when the
        //    Deployment holding the lock releases it — reported with `queued: true`;
        //  - `accepted` with the dispatch still in flight when FR-23's 2 s budget
        //    ran out (`app-deploy-request.service.ts`, `dispatch`): nothing is
        //    queued, the dispatch is simply not confirmed yet.
        // `dispatched` means "the dispatcher answered inside the budget", nothing more.
        if (result.status === 'queued') {
            return {
                dispatched: result.dispatched,
                deploymentId: result.deploymentId,
                queued: true,
            };
        }
        return { dispatched: result.dispatched, deploymentId: result.deploymentId };
    }

    async deploy(
        workId: string,
        userId: string,
        options: DeployOptions = {},
    ): Promise<DeployResult> {
        const env = DeployService.buildEnvironmentOptions(options);

        // Repository Work (self-build slice D, EW-766) — a `repo` Work wraps
        // the user's own code repository and provisions no website
        // repository, so there is nothing to deploy. Checked BEFORE the
        // facade resolves a provider on purpose: `applyRepositoryWorkSource`
        // persists `deployProvider: null`, so `resolvePluginAndTokenWithWork`
        // would throw `NoDeployProviderError` (a 409 about configuration)
        // first, and the "Repository Work" refusal would only ever be seen
        // for a row whose provider was set later — which `updateWork` now
        // rejects for the kind as well. One extra indexed read on a path
        // that is about to push secrets and dispatch a workflow is the
        // price of a refusal that says what is actually wrong. The Deploy
        // tab is already hidden for the kind (`WORK_KIND_CAPABILITIES.repo
        // .deploy`); this catches direct API calls and `deployBatch`, which
        // funnels through here.
        const candidate = await this.workRepository.findById(workId);
        if (candidate && isRepositoryWorkKind(candidate.kind)) {
            throw new BadRequestException(
                `Work "${candidate.slug}" is a Repository Work — it has no website repository and nothing to deploy`,
            );
        }

        // APW-06 §2.2 — an App Work deploys to a Kubernetes cluster through its
        // own runtime state, not to a website provider. Checked here, beside the
        // Repository-Work refusal and BEFORE the facade resolves a provider, for
        // the same reason that one is: `resolvePluginAndTokenWithWork` would
        // throw `NoDeployProviderError` first and the member would be told their
        // configuration is wrong when the real answer is that this Work deploys
        // somewhere else entirely.
        //
        // The member-facing route is `POST /api/works/:id/deploy`
        // (`work-app-deploy.controller.ts`). This branch is what catches the
        // OTHER callers — `deployBatch` and the legacy `POST /api/deploy/works/:id`
        // — so one deploy lock serves all of them. (The legacy rollback route
        // refuses an App Work before it gets here: APW-06 T34.)
        if (candidate && isAppWorkKind(candidate.kind)) {
            return this.deployAppWork(candidate.id, userId, options);
        }

        const { plugin, token, work, settings, settingSources } =
            await this.deployFacade.getPluginAndTokenAndSettings({
                userId,
                workId,
            });

        const user = work.user as User;
        const gitToken = await this.gitFacade.getAccessToken({
            userId: user.id,
            providerId: work.gitProvider,
            workId: work.id,
        });

        if (!gitToken) {
            throw new Error('Git provider token not available');
        }

        const websiteOwner = work.getRepoOwner('website');
        const websiteRepo = work.getWebsiteRepo();

        // EW-616: enforce the deploy matrix for k8s deploys.
        // - `k8s-works` (internal cluster) is admin-only: requires BOTH
        //   `user.isPlatformAdmin` AND a website repo in the `ever-works` org.
        // - Ever Works-shared GHCR + customer-provided cluster is rejected
        //   to avoid cross-tenant credential exposure.
        // The resolved kubeconfig replaces the user-pasted one for
        // platform-managed sources.
        const effectiveContext = this.resolveDeploymentContext(
            work,
            plugin.id,
            websiteOwner,
            settings ?? {},
            token,
            user,
            settingSources,
        );
        const effectiveDeployToken = effectiveContext.token;

        const ctx = await this.createRepoContext(websiteOwner, websiteRepo, gitToken);

        await this.enableWorkflows({
            owner: ctx.owner,
            repo: ctx.repo,
            token: ctx.token,
            withDelay: false,
        });

        // EW-617 G5: when the platform is the deploy target, template the
        // ingress host as `${slug}.ever.works` (or whatever
        // EVER_WORKS_DOMAIN says) and provision the Cloudflare CNAME so
        // the user's directory is reachable at that subdomain without any
        // manual DNS. If env vars are missing the DNS service no-ops; the
        // k8s plugin's default LB hostname remains the fallback.
        const hostLookup: HostLookupNotes = { failed: false };
        const deploySettings = await this.applyManagedSubdomain(
            work,
            effectiveContext.settings,
            hostLookup,
        );

        // EW — server-side deploy for platform-managed cluster tiers.
        //
        // The GitHub Actions deploy path is structurally unable to reach a
        // platform-managed cluster: our ARC runner pods have no egress to the
        // cluster APIs, and a customer repo runs on GitHub-hosted runners that
        // can never reach a private RFC1918 endpoint. The platform API pod CAN
        // reach them (verified), already holds the kubeconfig, and
        // KubernetesPlugin.deploy() applies the manifests directly — which is
        // exactly what docs/features/k8s-deployment.md promises for the
        // customer default: "No cluster credentials to manage; the platform
        // runs it for you." `custom-kubeconfig` (bring-your-own cluster, incl.
        // forks) keeps the workflow-dispatch path unchanged.
        const serverSide = this.isServerSideManagedDeploy(
            work.deployProvider,
            plugin,
            effectiveContext.settings,
            effectiveDeployToken,
        );

        const template = await this.websiteTemplateResolver.resolveForWork(work);

        const pluginSecrets = await this.setRequiredSecrets(
            ctx,
            effectiveDeployToken,
            work,
            plugin,
            deploySettings,
            {
                omitDeployToken: serverSide,
                hostLookupFailed: hostLookup.failed,
            },
        );
        await this.setSiteBuildDataRepository(ctx, work, template);
        const platformRegistrySecrets = await this.syncKubernetesRegistrySecrets(
            ctx,
            work,
            userId,
            plugin,
            pluginSecrets,
        );
        // GH_TOKEN pushed to the website repo is the SITE's data-repo
        // credential (build-time clone + runtime env on the workflow path),
        // so it gets the same least-privilege token as the server-side path,
        // never the deploying user's broad OAuth token when a platform
        // site token exists. `gitToken` itself is still used above/below for
        // the platform's own repo operations.
        //
        // With the site git-token broker on, the site gets a broker URL + its
        // own secret instead, and GH_TOKEN is only a one-hour token narrowed
        // to its data repo (so the build right after this deploy can clone).
        const brokeredSiteGit = await this.resolveBrokeredSiteGit(work);
        await this.setOptionalSecrets(
            ctx,
            options.teamScope,
            brokeredSiteGit
                ? DeployService.brokeredGhToken(brokeredSiteGit)
                : this.resolveSiteGitToken(work, gitToken),
        );
        if (brokeredSiteGit) {
            await this.setBrokeredSiteGitSecrets(ctx, work, brokeredSiteGit);
        }
        await this.ensureCronSecret(ctx);
        await this.ensureWebhookSecret(ctx, work);
        await this.ensureRuntimeEnv(ctx, work, plugin);
        await this.pushWorkRuntimeEnvSecrets(ctx, work);

        const targetBranch = env.branch ?? template.branch;

        const deployment = await this.deploymentRepository.create({
            workId: work.id,
            environment: env.environment,
            provider: plugin.id,
            branch: targetBranch,
            prNumber: env.prNumber,
            commitSha: env.commitSha,
            codeUpdateId: env.codeUpdateId,
            triggerSource: env.triggerSource,
            triggeredByUserId: userId,
            state: 'INITIALIZING',
            // Where it goes (`provider` is `k8s` for every cluster), so a
            // later check (`SiteRebuildService`) can tell a moved site.
            deployTarget: deployTargetOf(work.deployProvider, plugin.id, effectiveContext),
            // Which registry secrets the platform wrote in the website
            // repository, so the next deploy deletes only those.
            platformRegistrySecrets,
        });

        // EW-617 G8 — funnel step 6: deploy started. Emit just before the
        // dispatch so the timestamp lines up with the workflow kick-off,
        // not the secret-pushing prep. Gated on correlationId so non-funnel
        // deploys (dashboard "Deploy" button, batch jobs) stay quiet.
        //
        // Fallback: when the caller didn't thread `correlationId` through
        // (e.g. quick-create → WorkGenerationService → … → deploy), use
        // the one persisted on the work by `WorkLifecycleService.createWork`
        // so the funnel chain stays unbroken from REPOS_PUSHED onwards.
        const effectiveCorrelationId =
            options.correlationId || work.lastDeployCorrelationId || undefined;
        if (effectiveCorrelationId) {
            const ingressHostValue =
                deploySettings && typeof deploySettings.ingressHost === 'string'
                    ? deploySettings.ingressHost
                    : null;
            this.funnel.emit({
                event: ZERO_FRICTION_FUNNEL_EVENTS.DEPLOY_STARTED,
                funnelStep: 6,
                timestamp: new Date().toISOString(),
                correlationId: effectiveCorrelationId,
                workId,
                deployProvider: work.deployProvider || 'ever-works',
                ingressHost: ingressHostValue,
            });
        }

        const dispatched = serverSide
            ? await this.deployServerSideManaged({
                  work,
                  userId,
                  plugin,
                  kubeconfig: effectiveDeployToken,
                  gitToken,
                  revision: env.commitSha,
                  deploySettings: deploySettings ?? {},
                  kubeContextOverride: effectiveContext.lookupContext?.kubeContextOverride ?? null,
                  deploymentId: deployment.id,
                  targetBranch,
              })
            : await this.dispatchWithRetry(
                  work,
                  user,
                  gitToken,
                  plugin,
                  env.environment,
                  targetBranch,
                  env.prNumber,
                  env.commitSha,
              );

        if (!dispatched && !serverSide) {
            await this.deploymentRepository.markTerminal(deployment.id, 'ERROR', {
                lastError: 'Workflow dispatch failed',
            });
        }

        // Production deploys also update the legacy Work.deploymentState/website
        // fields so EW-610's DeployProgressPanel and existing consumers keep
        // working without changes.
        if (dispatched && env.environment === DeploymentEnvironment.PRODUCTION) {
            await this.workRepository.update(work.id, {
                deploymentStartedAt: new Date(),
                deploymentState: 'INITIALIZING',
            });
        }

        if (dispatched) {
            this.eventEmitter.emit(
                DeploymentDispatchedEvent.EVENT_NAME,
                new DeploymentDispatchedEvent({
                    work,
                    userId,
                    providerId: plugin.id,
                    providerName: plugin.providerName ?? plugin.name ?? plugin.id,
                }),
            );
        }

        return { dispatched, deploymentId: deployment.id };
    }

    /**
     * What a deploy of this Work would use, without deploying: the deployment
     * plugin's id (what the deployment row records as `provider`), and whether
     * it applies an image that is already built (the server-side path of the
     * managed tiers) instead of running the website repository's deploy
     * workflow, which builds the site; and where it would go (`target`, what
     * the deployment row records as `deployTarget`, see {@link deployTargetOf}).
     * `legacyTarget` is the same place as a row written before cluster
     * fingerprints were keyed names it (only for a member's own cluster, see
     * {@link legacyDeployTargetOf}); compare a recorded target with
     * `isSameDeployTarget`.
     * Resolved as {@link deploy} resolves it (provider, plugin, settings,
     * cluster source), with no side effect: nothing is pushed, enabled or
     * dispatched. A Work whose deploy context is refused throws, as its deploy
     * would.
     */
    async describeDeploy(
        workId: string,
        userId: string,
    ): Promise<{
        pluginId: string;
        prebuiltImage: boolean;
        target: string;
        legacyTarget?: string;
    }> {
        const { plugin, token, work, settings, settingSources } =
            await this.deployFacade.getPluginAndTokenAndSettings({ userId, workId });
        const context = this.resolveDeploymentContext(
            work,
            plugin.id,
            work.getRepoOwner('website'),
            settings ?? {},
            token,
            work.user as User,
            settingSources,
        );
        const legacyTarget = legacyDeployTargetOf(work.deployProvider, plugin.id, context);
        return {
            pluginId: plugin.id,
            prebuiltImage: this.isServerSideManagedDeploy(
                work.deployProvider,
                plugin,
                context.settings,
                context.token,
            ),
            target: deployTargetOf(work.deployProvider, plugin.id, context),
            ...(legacyTarget ? { legacyTarget } : {}),
        };
    }

    /**
     * Batch deploy multiple works
     */
    async deployBatch(
        works: BatchDeployItemDto[],
        userId: string,
        defaultTeamScope?: string,
    ): Promise<{
        totalRequested: number;
        successfullyStarted: number;
        failed: number;
        results: BatchDeployItemResultDto[];
    }> {
        const results: BatchDeployItemResultDto[] = [];
        let successCount = 0;
        let failCount = 0;

        const MAX_CONCURRENT = 5;

        for (let i = 0; i < works.length; i += MAX_CONCURRENT) {
            const batch = works.slice(i, i + MAX_CONCURRENT);

            const batchResults = await Promise.allSettled(
                batch.map((item) =>
                    this.deploySingle(item.workId, userId, item.teamScope || defaultTeamScope),
                ),
            );

            for (let j = 0; j < batchResults.length; j++) {
                const result = batchResults[j];
                const item = batch[j];

                if (result.status === 'fulfilled') {
                    results.push(result.value);
                    if (result.value.status === 'pending') {
                        successCount++;
                    } else {
                        failCount++;
                    }
                } else {
                    failCount++;
                    results.push({
                        workId: item.workId,
                        slug: 'unknown',
                        status: 'error',
                        message: result.reason?.message || 'Unknown error',
                    });
                }
            }

            if (i + MAX_CONCURRENT < works.length) {
                await new Promise((r) => setTimeout(r, 2000));
            }
        }

        return {
            totalRequested: works.length,
            successfullyStarted: successCount,
            failed: failCount,
            results,
        };
    }

    private async deploySingle(
        workId: string,
        userId: string,
        teamScope?: string,
    ): Promise<BatchDeployItemResultDto> {
        try {
            const work = await this.workRepository.findById(workId);
            if (!work) {
                return {
                    workId,
                    slug: 'unknown',
                    status: 'error',
                    message: 'Work not found',
                };
            }

            const { dispatched, deploymentId, queued } = await this.deploy(workId, userId, {
                teamScope,
            });

            // APW-06 T34: for an App Work a RESOLVED result is always a success —
            // `deployAppWork` throws every refusal, which lands in the catch below —
            // so `dispatched: false` is never "failed to initiate" there. It is
            // either QUEUED behind the Deployment holding the lock (`queued: true`)
            // or a dispatch still in flight past FR-23's 2 s budget, which is
            // pending but queued behind nothing.
            const started = dispatched || isAppWorkKind(work.kind);

            return {
                workId,
                deploymentId,
                slug: work.slug,
                status: started ? 'pending' : 'error',
                message: dispatched
                    ? 'Deployment started'
                    : !started
                      ? 'Failed to initiate deployment'
                      : queued
                        ? 'Deployment queued'
                        : 'Deployment pending',
                owner: work.getRepoOwner('website'),
                repository: `${work.getRepoOwner('website')}/${work.getWebsiteRepo()}`,
            };
        } catch (error: any) {
            return {
                workId,
                slug: 'unknown',
                status: 'error',
                message: error instanceof Error ? error.message : 'Unknown error',
            };
        }
    }

    private resolveDeploymentContext(
        work: Work,
        pluginId: string | undefined,
        websiteOwner: string,
        settings: Record<string, unknown>,
        resolvedToken: string,
        user: User,
        settingSources?: Readonly<Record<string, SettingSource | undefined>>,
    ): EffectiveDeploymentContext {
        try {
            return resolveEffectiveDeploymentContext({
                deployProvider: work.deployProvider,
                pluginId,
                resolvedToken,
                settings,
                settingSources,
                websiteOwner,
                websiteProjectName: work.getWebsiteRepo(),
                workId: work.id,
                workSlug: work.slug,
                managedSubdomain: work.managedSubdomain,
                ownerUserId: user.id,
                isPlatformAdmin: Boolean(user.isPlatformAdmin),
            });
        } catch (error) {
            if (!(error instanceof DeploymentContextResolutionError)) throw error;
            if (error.code === 'DEPLOY_MATRIX_VIOLATION' || error.code === 'RESERVED_NAMESPACE') {
                this.logger.warn(
                    `Deploy context rejected${error.reason ? ` [${error.reason}]` : ''}: ${error.message}`,
                );
                throw new BadRequestException(error.message);
            }
            this.logger.error(
                `Cluster-source resolution failed for ${websiteOwner}: ${error.message}`,
            );
            throw new InternalServerErrorException(error.message);
        }
    }

    private async createRepoContext(
        owner: string,
        repo: string,
        token: string,
    ): Promise<RepoContext> {
        const publicKey = await this.getRepositoryPublicKey(owner, repo, token);
        return { owner, repo, token, publicKey };
    }

    private async setSecret(ctx: RepoContext, key: string, value: string) {
        return this.setActionSecret(
            { key, value, owner: ctx.owner, repo: ctx.repo },
            ctx.publicKey,
            ctx.token,
        );
    }

    private async setVariable(ctx: RepoContext, key: string, value: string) {
        return this.setActionVariable({ key, value, owner: ctx.owner, repo: ctx.repo }, ctx.token);
    }

    /** `true` when the variable was deleted, `false` when the repository had none by that name. */
    private async deleteVariable(ctx: RepoContext, key: string): Promise<boolean> {
        return this.deleteActionVariable({ key, owner: ctx.owner, repo: ctx.repo }, ctx.token);
    }

    /**
     * EW-734 — additive wrapper around the legacy `applyEverWorksSubdomain`.
     *
     * Always runs the legacy path FIRST (zero behavior change for the
     * `'ever-works'` provider and for `'k8s'` deploys whose `work.website`
     * is set). Then, when the `K8S_MANAGED_SUBDOMAIN` env flag is ON,
     * runs the collision-safe `SubdomainAllocator` extension for k8s
     * Works that do NOT already have a derived ingress host. The flag is
     * OFF by default so the 7 already-deployed k8s Works (`dir`,
     * `mcpserver`, `vectordb`, `timetrack`, `chairs`, `startup-books`,
     * `compliance-automation`) see exactly today's behavior; operators opt
     * in per environment.
     *
     * Returns the merged settings (with `ingressHost` set when applicable).
     * Never throws — DNS / allocator failures are logged and the deploy
     * proceeds with the legacy fallback.
     */
    private async applyManagedSubdomain(
        work: Work,
        settings: Record<string, unknown> | undefined,
        hostLookup?: HostLookupNotes,
    ): Promise<Record<string, unknown> | undefined> {
        // (1) Legacy behavior — unchanged. This handles ever-works deploys
        // (CNAME + ingressHost) and k8s deploys with an explicit website.
        const legacy = await this.applyEverWorksSubdomain(work, settings);

        // (1a) EW-741 — reconcile with custom domains. The managed subdomain
        // (whatever `applyEverWorksSubdomain` produced, or the persisted
        // `work.managedSubdomain` resolved below) is the PRIMARY/default host.
        // Every active `WorkCustomDomain` row is appended as an additional
        // Ingress rule via `extraHosts`. The managed subdomain is never
        // removed — adding a custom domain is purely additive (spec §4.6).
        const mergedAfterLegacy = await this.mergeCustomDomainHosts(work, legacy, hostLookup);

        // (1b) Cloudflare Workers — the managed subdomain is the hostname
        // label and the Worker name. No flag: the provider is new, so no
        // deployed Work depends on the old behaviour.
        if (work.deployProvider === CLOUDFLARE_DEPLOY_PROVIDER_ID) {
            return this.applyCloudflareSubdomain(work, mergedAfterLegacy);
        }

        // (2) Gated extension — only fires for k8s + flag ON + no host
        // already resolved by the legacy path. When OFF, this is a no-op
        // and the merged-with-custom-domains result is returned unchanged.
        if (!this.isManagedSubdomainForK8sEnabled) {
            return mergedAfterLegacy;
        }
        if (work.deployProvider !== 'k8s') {
            return mergedAfterLegacy;
        }
        // A non-empty string `ingressHost` in the merged result means the
        // legacy path resolved a host (today: from `work.website` for k8s).
        // Respect it (spec §4.4: an explicit user-set host wins). An
        // empty/whitespace value falls through — Greptile P2 / Augment medium:
        // prior version would skip allocation on any presence of the key,
        // including empty.
        if (
            mergedAfterLegacy &&
            typeof mergedAfterLegacy === 'object' &&
            'ingressHost' in mergedAfterLegacy
        ) {
            const existing = (mergedAfterLegacy as Record<string, unknown>).ingressHost;
            if (typeof existing === 'string' && existing.trim().length > 0) {
                return mergedAfterLegacy;
            }
        }

        // Provider + LB target pre-checks. Greptile P1 + Augment medium:
        // calling `ensureRecord` with an empty `content` left the Work with a
        // persisted `managedSubdomain` and an Ingress pointing at a host that
        // resolves to nothing. Bail BEFORE allocate() so we never persist a
        // claim we can't back with a real CNAME.
        const provider = this.dnsService.getProvider();
        const lbTarget = process.env.EVER_WORKS_DEPLOY_LB_HOSTNAME?.trim() ?? '';
        if (!provider || !lbTarget) {
            this.logger.debug(
                `EW-734 k8s managed-subdomain skipped for work ${work.id}: ` +
                    `provider=${provider ? 'ok' : 'missing'} lbTarget=${lbTarget ? 'ok' : 'missing'}; falling back to legacy host`,
            );
            return mergedAfterLegacy;
        }

        try {
            const allocation = await this.subdomainAllocator.allocate(work);
            // A claim persisted before reserved labels were enforced on every
            // path is never routed (the allocator itself never picks one).
            if (isReservedSubdomainLabel(allocation.subdomain)) {
                this.logger.warn(
                    `EW-734 k8s managed-subdomain ${allocation.fqdn} for work ${work.id} is a reserved platform label; not routing it`,
                );
                return mergedAfterLegacy;
            }
            // Awaited (it used to be fire-and-forget) so a refusal can keep the
            // host off the Ingress: the provider never repoints a record that
            // the zone holds for something else (`DnsRecordConflictError`), and
            // routing that hostname to this Work would claim it at the ingress
            // instead. Any other DNS error still only logs, as before: the
            // deploy proceeds and the record can be fixed afterwards.
            try {
                await provider.ensureRecord({
                    host: allocation.fqdn,
                    type: 'CNAME',
                    target: lbTarget,
                    proxied: false,
                    ttl: 1,
                });
            } catch (cause) {
                if (cause instanceof DnsRecordConflictError) {
                    // An expected refusal, not a fault: warn, like the rename path.
                    this.logger.warn(
                        `EW-734 k8s managed-subdomain ${allocation.fqdn} for work ${work.id} already exists in the zone for another host; not routing it to this work`,
                    );
                    // A label allocated by THIS deploy is released, so the Work
                    // is not left holding (and the UI showing) another host's
                    // name; the next deploy allocates again. A label it already
                    // held is kept: after an LB move its own record can look
                    // foreign, and dropping the claim would lose its name.
                    if (allocation.allocated) {
                        await this.releaseManagedSubdomain(work.id, allocation.subdomain);
                    }
                    return mergedAfterLegacy;
                }
                this.logger.error(
                    `EW-734 k8s managed-subdomain ensureRecord failed for ${allocation.fqdn}: ${(cause as Error).message}`,
                );
            }
            // EW-741 — when the allocator wins, the previously-merged
            // `extraHosts` (custom domains) must still travel alongside the
            // newly-allocated managed subdomain. We re-dedupe against the
            // fresh ingressHost so the primary host never appears twice.
            const next: Record<string, unknown> = {
                ...(mergedAfterLegacy ?? {}),
                ingressHost: allocation.fqdn,
            };
            const merged = mergedAfterLegacy as Record<string, unknown> | undefined;
            const prior = Array.isArray(merged?.extraHosts) ? (merged.extraHosts as string[]) : [];
            const deduped = this.dedupeExtraHosts(prior, allocation.fqdn);
            if (deduped.length > 0) {
                next.extraHosts = deduped;
            } else {
                delete next.extraHosts;
            }
            return next;
        } catch (cause) {
            this.logger.error(
                `EW-734 k8s managed-subdomain allocation failed for work ${work.id}: ${(cause as Error).message}`,
            );
            if (hostLookup) hostLookup.failed = true;
            return mergedAfterLegacy;
        }
    }

    /**
     * Cloudflare Workers — make sure the Work has a managed subdomain and
     * hand it to the plugin, which derives the Worker name
     * (`<prefix><label>`, e.g. `ew-crm`) and the hostname (`<label>.<zone>`)
     * from it.
     *
     * The label is allocated by `SubdomainAllocator` (collision-free and
     * persisted on `work.managedSubdomain`), starting from the slug without
     * its leading `awesome-`. Uniqueness matters here more than anywhere:
     * the label IS the Worker name, and `wrangler deploy` in CI takes over an
     * existing custom domain or DNS record, so two Works sharing a label would
     * overwrite each other's site. It shares one label space with the k8s
     * managed subdomains, which live in the same `ever.works` zone.
     *
     * No DNS record is created here — a Workers Custom Domain brings its own
     * (an existing CNAME would even block it). When allocation fails the deploy
     * is REFUSED: Work slugs are not unique across tenants (`works.slug` has no
     * unique index), so a slug-derived Worker name could overwrite another
     * tenant's site on the shared platform account (review of #3275).
     */
    private async applyCloudflareSubdomain(
        work: Work,
        settings: Record<string, unknown> | undefined,
    ): Promise<Record<string, unknown>> {
        let label = (work.managedSubdomain ?? '').trim().toLowerCase();
        if (!label) {
            try {
                const slug = (work.slug ?? '').trim().toLowerCase();
                const allocation = await this.subdomainAllocator.allocate(work, undefined, {
                    baseLabel: slug.startsWith('awesome-') ? slug.slice('awesome-'.length) : slug,
                });
                label = allocation.subdomain;
            } catch (cause) {
                this.logger.error(
                    `Cloudflare managed-subdomain allocation failed for work ${work.id}: ${(cause as Error).message}; deploy refused`,
                );
                throw new InternalServerErrorException(
                    'Could not allocate a unique ever.works subdomain for this Work; the Cloudflare deploy was not started. Try again.',
                );
            }
            if (!label) {
                throw new InternalServerErrorException(
                    'No unique ever.works subdomain could be allocated for this Work; the Cloudflare deploy was not started.',
                );
            }
        }
        // The deploy publishes the Worker at `<label>.<zone>` and takes over any
        // record there, so a reserved label (a claim persisted before they were
        // enforced on every path) must not reach it.
        if (isReservedSubdomainLabel(label)) {
            throw new BadRequestException(
                `The managed subdomain "${label}" is reserved by the platform. Pick another one (Deploy, Change subdomain) and deploy again.`,
            );
        }
        const next: Record<string, unknown> = { ...(settings ?? {}), workSlug: work.slug };
        if (label) {
            next.managedSubdomain = label;
        }
        return next;
    }

    /**
     * EW-741 — merge `WorkCustomDomain` rows for this Work into the deploy
     * settings as `extraHosts`. The managed subdomain (current `ingressHost`)
     * is always retained as the primary host; custom domains never replace it.
     *
     * Idempotent and side-effect free against the input — returns a shallow
     * copy (or the original `settings` when there are no custom domains).
     * Failures are logged and swallowed: a DB hiccup here must not block a
     * deploy that would otherwise succeed with just the managed subdomain.
     */
    private async mergeCustomDomainHosts(
        work: Work,
        settings: Record<string, unknown> | undefined,
        hostLookup?: HostLookupNotes,
    ): Promise<Record<string, unknown> | undefined> {
        if (!this.customDomainRepository) {
            return settings;
        }
        let domains;
        try {
            domains = await this.customDomainRepository.findByWork(work.id);
        } catch (cause) {
            this.logger.warn(
                `EW-741 custom-domain lookup failed for work ${work.id}: ${(cause as Error).message}`,
            );
            if (hostLookup) hostLookup.failed = true;
            return settings;
        }
        if (!domains || domains.length === 0) {
            return settings;
        }
        const primary =
            settings && typeof (settings as Record<string, unknown>).ingressHost === 'string'
                ? ((settings as Record<string, unknown>).ingressHost as string)
                : undefined;
        const rawHosts = domains.map((row) => row.domain);
        // Rows under a platform root are kept, not filtered: a live site can depend on one, and
        // dropping it here would take that host off the Ingress on the next deploy. New ones are
        // refused (`PLATFORM_DOMAIN_NOT_ALLOWED`); stored ones are only reported for review.
        this.warnPlatformRootCustomDomains(work, rawHosts);
        const extras = this.dedupeExtraHosts(rawHosts, primary);
        if (extras.length === 0) {
            return settings;
        }
        return {
            ...(settings ?? {}),
            extraHosts: extras,
        };
    }

    /**
     * One WARN per deploy naming the Work's stored custom domains that are equal
     * to or under a platform root domain. Those rows predate the refusal in
     * "Add custom domain"; they keep deploying exactly as before, and this line
     * is how an operator finds them to review.
     */
    private warnPlatformRootCustomDomains(work: Work, hosts: readonly string[]): void {
        const roots = config.everWorks.platformRootDomains();
        const flagged = hosts.filter(
            (host) => typeof host === 'string' && matchPlatformRootDomain(host, roots) !== null,
        );
        if (flagged.length === 0) return;

        // Quoted: a stored value is data, and a newline in it must not start a new log line.
        const listed = flagged.map((host) => JSON.stringify(host.trim().toLowerCase())).join(', ');
        this.logger.warn(
            `Work ${work.id} has stored custom domain(s) under a platform root domain: ${listed}. ` +
                'They stay on the Ingress; an operator should review them (new ones are refused: PLATFORM_DOMAIN_NOT_ALLOWED).',
        );
    }

    /**
     * WARN when a shared-cluster k8s deploy falls back to the member's saved
     * k8s `ingressHost` (a user-scoped plugin setting) and that host is equal to
     * or under a platform root domain. The value is still used as before; the
     * line is for an operator to review.
     */
    private warnPlatformRootSavedIngressHost(
        work: Work,
        settings: Record<string, unknown> | undefined,
    ): void {
        const saved = settings?.ingressHost;
        if (typeof saved !== 'string' || !saved.trim()) return;
        if (coerceDeploymentClusterSource(settings?.clusterSource) !== 'k8s-works-shared') return;
        if (matchPlatformRootDomain(saved, config.everWorks.platformRootDomains()) === null) return;

        this.logger.warn(
            `Work ${work.id} deploys to the shared cluster with a saved k8s ingressHost under a platform root domain: ` +
                `${JSON.stringify(saved.trim().toLowerCase())}. It is still used; an operator should review it.`,
        );
    }

    /**
     * Lowercase + trim + drop the primary host + dedupe. Shared by the merge
     * step and the allocator-extension's re-dedupe so the rules stay in one
     * place.
     */
    private dedupeExtraHosts(hosts: readonly string[], primary?: string): string[] {
        const primaryNormalized = primary?.trim().toLowerCase();
        const seen = new Set<string>();
        const out: string[] = [];
        for (const host of hosts) {
            if (typeof host !== 'string') continue;
            const normalized = host.trim().toLowerCase();
            if (!normalized) continue;
            if (primaryNormalized && normalized === primaryNormalized) continue;
            if (seen.has(normalized)) continue;
            seen.add(normalized);
            out.push(normalized);
        }
        return out;
    }

    /**
     * EW-617 G5: when `deployProvider === 'ever-works'` AND the Cloudflare
     * DNS env is configured, derive `ingressHost = ${slug}.ever.works`,
     * merge it into the deploy settings (so the k8s plugin's
     * `getDeploymentSecrets` picks it up as `K8S_INGRESS_HOST`), and
     * provision the CNAME via Cloudflare. Returns a shallow copy of
     * `settings` with the override applied; original object is not
     * mutated so subsequent reads stay deterministic.
     *
     * No-ops cleanly when:
     *  - the work is on a non-platform provider (Vercel, user's k8s), OR
     *  - env vars are missing (dev / preview),
     * letting the existing k8s plugin LB hostname remain the fallback.
     */
    /**
     * Wildcard mode, `ever-works` provider: make `work.slug` this Work's managed-subdomain claim. Answers `false`
     * (do not route the host) when another Work holds it, or when the claim cannot be written. The partial unique
     * index on `works.managedSubdomain` settles two deploys racing for the same name. A Work already holding exactly the
     * slug is routed without a write; one holding a different label has its claim moved to the slug.
     */
    private async reserveWildcardHost(work: Work): Promise<boolean> {
        const label = (work.slug ?? '').trim().toLowerCase();
        const current = (work.managedSubdomain ?? '').trim().toLowerCase();
        if (current === label) return true;
        const holder = await this.workRepository.findByManagedSubdomain(label);
        if (holder && holder.id !== work.id) return false;
        // A held claim that differs from the routed slug (a rename, a backfill) is moved to the slug: the platform
        // reserves exactly the label it routes, so no other Work can take it.
        try {
            await this.workRepository.update(work.id, { managedSubdomain: label });
            return true;
        } catch (cause) {
            this.logger.warn(
                `Could not reserve managed subdomain ${label} for work ${work.id}: ${(cause as Error).message}`,
            );
            return false;
        }
    }

    private async applyEverWorksSubdomain(
        work: Work,
        settings: Record<string, unknown> | undefined,
    ): Promise<Record<string, unknown> | undefined> {
        // EW-617 G5: the managed `ever-works` provider auto-derives
        // `${slug}.ever.works` and provisions the Cloudflare CNAME.
        if (work.deployProvider === 'ever-works') {
            const provider = this.dnsService.getProvider();
            if (!provider) {
                return settings;
            }

            const ingressHost = this.dnsService.ingressHostFor(work.slug);

            // Awaited (it used to be fire-and-forget) so a refusal keeps the
            // host off the Ingress: a reserved platform label, or a name the
            // zone holds for another host, must not be claimed at the ingress
            // either. Other DNS errors are logged inside the service and never
            // abort the deploy.
            const routable = await this.dnsService.ensureWorkSubdomain(work.slug);
            if (routable === false) {
                this.logger.warn(
                    `Managed host ${ingressHost} for work ${work.id} is reserved or already in use in the zone; deploying without it`,
                );
                // An explicit empty host, so the member's own saved k8s
                // `ingressHost` (a user-scoped plugin setting) does not reach
                // the shared cluster's Ingress in its place.
                return { ...(settings ?? {}), ingressHost: '' };
            }

            // With the zone wildcard (`EVER_WORKS_DNS_WILDCARD`) no record is written for this host, and on this path
            // the record was the only thing that reserved `<slug>.<root>` for this Work. Persist the claim instead, so
            // the allocator, a rename and other Works' deploys see the name as taken.
            if (isDnsWildcardEnabled() && !(await this.reserveWildcardHost(work))) {
                this.logger.warn(
                    `Managed host ${ingressHost} for work ${work.id} could not be reserved (held by another work, or the claim write failed); deploying without it`,
                );
                // Same as a DNS refusal above: an explicit empty host, so a saved k8s `ingressHost` cannot stand in.
                return { ...(settings ?? {}), ingressHost: '' };
            }

            return {
                ...(settings ?? {}),
                ingressHost,
            };
        }

        // k8s deploys: the per-Work Ingress host MUST come from the Work's own
        // primary domain, not the k8s plugin's shared `settings.ingressHost`.
        // That setting is a single user-scoped value (last-write-wins), so
        // without this every Work would claim the same host and the Ingress
        // admission webhook rejects the collision. Derive it from `work.website`.
        if (work.deployProvider === 'k8s') {
            const websiteHost = this.deriveIngressHostFromWebsite(work);
            if (websiteHost && this.isPlatformReservedHost(websiteHost)) {
                // `work.website` is user-editable and is not a managed-subdomain
                // claim, so it must not put the platform apex or a reserved
                // label on this Work's Ingress.
                this.logger.warn(
                    `Work ${work.id} website host ${websiteHost} is reserved by the platform; deploying without it`,
                );
                // Empty, not absent: the saved plugin `ingressHost` must not
                // stand in for the refused host.
                return { ...(settings ?? {}), ingressHost: '' };
            }
            if (websiteHost) {
                return {
                    ...(settings ?? {}),
                    ingressHost: websiteHost,
                };
            }
            // No website host: the saved plugin `ingressHost` reaches the Ingress unchanged.
            this.warnPlatformRootSavedIngressHost(work, settings);
        }

        return settings;
    }

    /**
     * `true` for the managed root domain itself or a reserved label directly
     * under it (`mcp.ever.works`). Other names under the root stay allowed: the
     * platform's own k8s Works take their host from `work.website`.
     */
    private isPlatformReservedHost(host: string): boolean {
        const root = (process.env.EVER_WORKS_DOMAIN?.trim() || 'ever.works').toLowerCase();
        const normalized = host.toLowerCase().replace(/\.$/, '');
        if (normalized === root) return true;
        if (!normalized.endsWith(`.${root}`)) return false;
        const label = normalized.slice(0, -(root.length + 1));
        return !label.includes('.') && isReservedSubdomainLabel(label);
    }

    /**
     * Release a managed-subdomain claim this deploy just allocated. Best
     * effort: a failure is logged and the deploy goes on without the host.
     */
    private async releaseManagedSubdomain(workId: string, label: string): Promise<void> {
        try {
            await this.workRepository.update(workId, { managedSubdomain: null });
        } catch (cause) {
            this.logger.error(
                `Failed to release managed subdomain ${label} of work ${workId}: ${(cause as Error).message}`,
            );
        }
    }

    /**
     * Parse the routable Ingress host from a Work's `website` URL. Returns
     * `null` for empty/unparseable values or provider placeholder hosts
     * (`*.vercel.app`) that aren't real custom domains, so the caller falls
     * back to the plugin's configured host.
     */
    private deriveIngressHostFromWebsite(work: Work): string | null {
        const raw = work.website?.trim();
        if (!raw) {
            return null;
        }
        try {
            const host = new URL(raw.includes('://') ? raw : `https://${raw}`).host.toLowerCase();
            if (!host || host.endsWith('.vercel.app')) {
                return null;
            }
            return host;
        } catch {
            return null;
        }
    }

    /**
     * The hosts a Kubernetes-family deploy serves, primary first: the
     * settings' `ingressHost`, then its custom domains (`extraHosts`), each
     * trimmed, blanks dropped. A server-side deploy puts them on the Ingress
     * in this order, and SITE_URL is the first one.
     */
    private static servedHosts(settings: Record<string, unknown> | undefined): string[] {
        const hosts: string[] = [];
        const ingressHost = settings?.ingressHost;
        if (typeof ingressHost === 'string' && ingressHost.trim()) {
            hosts.push(ingressHost.trim());
        }
        const extraHosts = settings?.extraHosts;
        if (Array.isArray(extraHosts)) {
            for (const h of extraHosts) {
                if (typeof h === 'string' && h.trim()) hosts.push(h.trim());
            }
        }
        return hosts;
    }

    private async setRequiredSecrets(
        ctx: RepoContext,
        deployToken: string,
        work: Work,
        plugin?: IDeploymentPlugin,
        settings?: Record<string, unknown>,
        options?: {
            /**
             * Server-side (platform-managed) deploys: the resolved deploy
             * token is the PLATFORM's cluster kubeconfig. It must never be
             * written to the website repo — the documented contract for the
             * managed tiers is "no cluster credentials to manage". Everything
             * else (tenant ids, sync secrets, plugin extras) still pushes, so
             * CI builds keep working unchanged.
             */
            omitDeployToken?: boolean;
            /**
             * A lookup behind this deploy's hosts failed (`HostLookupNotes`):
             * a host missing from `settings` may still be in use, so the
             * plugin's optional secrets are not deleted this time.
             */
            hostLookupFailed?: boolean;
        },
    ): Promise<PluginSecretsOutcome> {
        const provider = work.deployProvider || EVER_WORKS_DEPLOY_PROVIDER_ID;
        const tokenSecretProvider = plugin?.id || provider;
        try {
            await this.setVariable(ctx, 'DEPLOY_PROVIDER', provider);
        } catch (error: any) {
            this.logger.error(
                `Failed to set DEPLOY_PROVIDER variable for ${ctx.owner}/${ctx.repo}: ${error.message}`,
            );
        }

        await Promise.all([
            this.setSecret(ctx, 'TENANT_ID', work.id),
            this.setSecret(ctx, 'WORK_ID', work.id),
            // The BARE repository name, on purpose: the classic template's
            // `deploy_vercel.yaml` and `deploy_k8s.yaml` compose
            // `https://github.com/<owner>/<this secret>` themselves, so a URL
            // here would break every classic site. A template whose build
            // wants a URL reads `DATA_REPOSITORY_URL` instead
            // (`setSiteBuildDataRepository`).
            this.setSecret(ctx, 'DATA_REPOSITORY', work.getDataRepo()),
            ...(options?.omitDeployToken
                ? []
                : [
                      this.setSecret(
                          ctx,
                          this.providerTokenSecretName(tokenSecretProvider),
                          deployToken,
                      ),
                      this.setSecret(ctx, 'DEPLOY_TOKEN', deployToken),
                  ]),
        ]);

        // SITE_URL — used by the deployed site for canonical URLs, sitemap.xml,
        // RSS/Atom self-references, and OpenGraph. Falls back to placeholders
        // when not set, which is fine for builds but bad for SEO on a live site.
        //
        // Pushed as a **GitHub Actions variable** (not a secret) — it is a
        // public URL with no security sensitivity, and storing it as a variable
        // makes it visible in the repo's Settings → Actions UI. Mirrors
        // DEPLOY_PROVIDER's posture. It is platform-managed: every deploy
        // rewrites it to match where this deploy goes.
        //
        // A Kubernetes-family deploy (the managed `ever-works` provider or
        // `k8s`) serves the hosts in its settings: `ingressHost` (the managed
        // subdomain, the Work's own `website` host, the allocated managed
        // subdomain, or else the member's saved k8s `ingressHost`), then its
        // custom domains (`extraHosts`). SITE_URL is `https://` + the first of
        // them, the same host a server-side deploy gives the site as its
        // primary one. Every other deploy (Vercel, Cloudflare), and one with no
        // host left (refused or unset), DELETES it: a value an earlier deploy
        // wrote names the previous target, and after a switch (managed tier ->
        // Vercel, say) the site's builds would keep using that old host. Those
        // providers' builds take the URL from their own platform (the Vercel
        // project's env, the Cloudflare hostname). When a host lookup failed
        // this deploy, the variable is left as it is.
        const siteHost = this.isKubernetesDeploy(work.deployProvider, plugin?.id)
            ? DeployService.servedHosts(settings)[0]
            : undefined;
        if (siteHost) {
            try {
                await this.setVariable(ctx, 'SITE_URL', `https://${siteHost}`);
            } catch (error: any) {
                this.logger.error(
                    `Failed to push SITE_URL variable for work ${work.id} on ${ctx.owner}/${ctx.repo}: ${
                        error instanceof Error ? error.message : String(error)
                    }`,
                );
            }
        } else if (!options?.hostLookupFailed) {
            try {
                if (await this.deleteVariable(ctx, 'SITE_URL')) {
                    this.logger.log(
                        `Deleted the SITE_URL variable of ${ctx.owner}/${ctx.repo} for work ${work.id}: this deploy serves no host of its own`,
                    );
                }
            } catch (error: unknown) {
                this.logger.error(
                    `Failed to delete SITE_URL variable for work ${work.id} on ${ctx.owner}/${ctx.repo}: ${
                        error instanceof Error ? error.message : String(error)
                    }`,
                );
            }
        }

        // EW-120 dual-mode Activity Feed sync — push the secrets for the
        // active transport only. Disabled mode pushes nothing.
        //
        //   push:    PLATFORM_API_URL + PLATFORM_API_SECRET_TOKEN so the
        //            deployed site can POST events to /api/activity-log/ingest.
        //   pull:    PLATFORM_SYNC_SECRET (per-Work HMAC, lazily provisioned
        //            via `PlatformSyncSecretService.getOrGenerate`) so the
        //            deployed site can verify incoming GET requests from
        //            the platform's DirectoryWebsiteClient.
        //   disabled: skipped entirely — neither transport runs.
        //
        // All branches are best-effort: a failure here logs an error and
        // continues. The Activity Feed degrades to platform-only sources
        // until the next successful deploy.
        const syncMode = work.activitySyncMode ?? 'pull';
        if (syncMode === 'push') {
            const platformApiUrl = process.env.PLATFORM_API_URL;
            const platformApiSecret = process.env.PLATFORM_API_SECRET_TOKEN;
            if (platformApiUrl && platformApiSecret) {
                try {
                    await Promise.all([
                        this.setSecret(ctx, 'PLATFORM_API_URL', platformApiUrl),
                        this.setSecret(ctx, 'PLATFORM_API_SECRET_TOKEN', platformApiSecret),
                    ]);
                } catch (error: any) {
                    this.logger.error(
                        `Failed to push PLATFORM_API_* secrets for work ${work.id} on ${ctx.owner}/${ctx.repo}: ${
                            error instanceof Error ? error.message : String(error)
                        }`,
                    );
                }
            } else {
                this.logger.debug(
                    `PLATFORM_API_URL / PLATFORM_API_SECRET_TOKEN not configured on platform; skipping push-mode ingest secret push for work ${work.id}`,
                );
            }
        } else if (syncMode === 'pull') {
            try {
                const platformSyncSecret = await this.platformSyncSecretService.getOrGenerate(
                    work.id,
                );
                await this.setSecret(ctx, 'PLATFORM_SYNC_SECRET', platformSyncSecret);
            } catch (error: any) {
                this.logger.error(
                    `Failed to push PLATFORM_SYNC_SECRET for work ${work.id} on ${ctx.owner}/${ctx.repo}: ${
                        error instanceof Error ? error.message : String(error)
                    }`,
                );
            }
        }

        // Plugin-specific extra secrets (k8s registry creds, namespace, etc.)
        // The plugin returns a Record<string, string> of secret name → value;
        // the deploy service pushes each one as a GitHub Actions secret.
        // Older plugins without `getDeploymentSecrets` simply contribute
        // nothing here. What the plugin pushed is returned, so a later step
        // (`syncKubernetesRegistrySecrets`) knows the registry it chose.
        if (!plugin?.getDeploymentSecrets || !settings) {
            return { status: 'none' };
        }
        let pushed: Record<string, string> | undefined;
        const landed: string[] = [];
        try {
            const extras = await plugin.getDeploymentSecrets(settings);
            const entries = Object.entries(extras);
            if (entries.length > 0) {
                const results = await Promise.allSettled(
                    entries.map(([key, value]) => this.setSecret(ctx, key, value)),
                );
                entries.forEach(([key], index) => {
                    if (results[index].status === 'fulfilled') landed.push(key);
                });
                const failed = results.find(
                    (result): result is PromiseRejectedResult => result.status === 'rejected',
                );
                if (failed) throw failed.reason;
                this.logger.log(
                    `Pushed ${entries.length} plugin-specific secrets for ${plugin.id} to ${ctx.owner}/${ctx.repo}`,
                );
            }
            pushed = extras;
        } catch (error: any) {
            this.logger.error(
                `Failed to push plugin-specific secrets for ${plugin.id} on ${ctx.owner}/${ctx.repo}: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
        }
        if (pushed && options?.hostLookupFailed) {
            this.logger.warn(
                `A host lookup failed for work ${work.id}; ${plugin.id}'s optional secrets on ${ctx.owner}/${ctx.repo} are kept as they are this deploy`,
            );
        } else if (pushed) {
            await this.deleteClearedPluginSecrets(ctx, plugin, pushed);
        }
        return pushed ? { status: 'pushed', secrets: pushed } : { status: 'failed', landed };
    }

    /**
     * Delete the plugin's optional secrets (`getOptionalDeploymentSecretNames`)
     * that this deploy's push left out, so a setting the member cleared (the
     * k8s kube context, say) stops reaching the workflow: without this the
     * value from an earlier deploy stays in the repository and keeps being
     * used. Idempotent (an absent secret is not an error) and best effort, like
     * the push: a failed delete is logged and the deploy goes on.
     */
    private async deleteClearedPluginSecrets(
        ctx: RepoContext,
        plugin: IDeploymentPlugin,
        pushed: Record<string, string>,
    ): Promise<void> {
        let optional: readonly string[];
        try {
            optional = plugin.getOptionalDeploymentSecretNames?.() ?? [];
        } catch (error: unknown) {
            this.logger.error(
                `Failed to list ${plugin.id}'s optional secrets for ${ctx.owner}/${ctx.repo}: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
            return;
        }
        const cleared = optional.filter((name) => !Object.hasOwn(pushed, name));
        if (cleared.length === 0) {
            return;
        }
        const results = await Promise.allSettled(
            cleared.map((key) =>
                this.deleteActionSecret({ key, owner: ctx.owner, repo: ctx.repo }, ctx.token),
            ),
        );
        const deleted: string[] = [];
        results.forEach((result, index) => {
            if (result.status === 'fulfilled') {
                if (result.value) deleted.push(cleared[index]);
                return;
            }
            const reason = result.reason;
            this.logger.error(
                `Failed to delete cleared ${plugin.id} secret ${cleared[index]} on ${ctx.owner}/${ctx.repo}: ${
                    reason instanceof Error ? reason.message : String(reason)
                }`,
            );
        });
        if (deleted.length > 0) {
            this.logger.log(
                `Deleted ${deleted.length} cleared ${plugin.id} secrets on ${ctx.owner}/${ctx.repo}: ${deleted.join(', ')}`,
            );
        }
    }

    /**
     * For k8s deploys, make the website repository's registry secrets match
     * the registry this deploy uses: each one is written by its owner or
     * deleted. They serve two steps of `deploy_k8s.yaml`: the registry login
     * of the image build (Docker Hub / generic) and the `<work-slug>-pull`
     * imagePullSecret kubelet uses to fetch the image (password
     * `REGISTRY_PASSWORD`, else the workflow's own `GITHUB_TOKEN`; a template
     * may read {@link GHCR_READ_TOKEN_SECRET} in between).
     *
     * Who writes what, by the k8s plugin's registry kind (`K8S_REGISTRY_KIND`,
     * `github` when the plugin names none):
     *
     * | Secret | `github` (GHCR) | `dockerhub` | `generic` |
     * | --- | --- | --- | --- |
     * | `REGISTRY_PASSWORD` | GHCR pull PAT (classic) | plugin | plugin |
     * | `REGISTRY_USERNAME` | that PAT's owner | plugin | plugin |
     * | `REGISTRY_SERVER` | deleted | deleted | plugin |
     * | `REGISTRY_GHCR_READ_TOKEN` | member's read-packages token, when no classic PAT (1) | deleted | deleted |
     *
     * (1) And unless GitHub reports that token with more than
     * `read:packages` (an older Connect token): then it is deleted, as if the
     * member had none ({@link usableReadPackagesToken}).
     *
     * The member's classic PAT is left out the same way when GitHub reports
     * it with more than `read:packages` (older guidance asked for `repo`,
     * `write:packages`, `delete:packages`): the deploy goes on as if none
     * were saved (the platform's classic PAT, else the member's Connect
     * token, else nothing), and says so in the log.
     *
     * A kind not in the table leaves them all as they are.
     *
     * The plugin's values were pushed by `setRequiredSecrets` just before; this
     * never overwrites them (before, a GHCR PAT replaced a Docker Hub login).
     * The GHCR values, per PAT:
     *
     *   1. The user's GitHub plugin settings (`readPackagesPatClassic`
     *      for the classic PAT, `readPackagesPat` for the read-packages
     *      token). Required for Works that push to a customer-owned
     *      GitHub org — cells B/D of the EW-615 deploy matrix. A classic PAT
     *      honours org membership directly and bypasses the fragile
     *      package↔repo auto-link a fine-grained PAT needs (see
     *      `Workspace/knowledge/runbooks/EVER_WORKS_K8S_DEPLOY_TROUBLESHOOTING.md`
     *      gotcha #1), so the workflow tries it first.
     *   2. Platform-side env vars when the website repo owner matches
     *      an Ever Works org — `EVER_WORKS_GITHUB_PAT_CLASSIC` /
     *      `EVER_WORKS_GITHUB_PAT` for `ever-works` org,
     *      `EVER_WORKS_CUSTOMERS_GITHUB_PAT_CLASSIC` /
     *      `EVER_WORKS_CUSTOMERS_GITHUB_PAT` for `ever-works-cloud`.
     *      Covers cells A/C — the customer doesn't supply any PAT. Only the
     *      classic one: the platform's fine-grained PATs are broad (org-wide
     *      write) and a fine-grained PAT gets a 403 from GHCR anyway (see
     *      `resolveGhcrReadToken`), so they are never pushed to a website
     *      repository.
     *   3. Neither: the secret is deleted, and the workflow pulls with its
     *      own `GITHUB_TOKEN`, which works when the package lives in the
     *      website repository itself (the generated site's own image).
     *
     * `REGISTRY_USERNAME` (GHCR) is the PAT owner: without it the workflow
     * uses `github.actor`, which may be the platform's deploy bot.
     *
     * The read-packages token's secret was `GITHUB_READ_PACKAGES_TOKEN`, a
     * name GitHub refuses (no secret may start with `GITHUB_`), so it never
     * landed; it is {@link GHCR_READ_TOKEN_SECRET} now, written only when no
     * classic PAT is (the workflow tries `REGISTRY_PASSWORD` first, so it
     * would never be read). A website template's `deploy_k8s.yaml` must read
     * the new name; until it does, its sites do not use that token (as
     * before).
     *
     * Nothing is deleted when a lookup behind it failed: when the plugin's
     * secrets could not be computed or pushed (the registry, or what the
     * repository says it is, is unknown) every registry secret is left as it
     * is, and when the GitHub plugin settings could not be read the
     * GHCR-owned ones are. A 404 on delete means already gone.
     *
     * Only a name the platform itself wrote is ever deleted. Each k8s deploy
     * row records them with when it last wrote each
     * (`work_deployments.platformRegistrySecrets`: the previous record, plus
     * the names this deploy wrote, minus the ones it deleted), and the next
     * deploy deletes a name only when that record has it and GitHub does not
     * say it changed since (`updated_at`: then it was set by hand, and it
     * leaves the record). A name set by hand is never deleted, though it is
     * replaced when the platform has a value for it (the supported place for
     * a GHCR pull PAT is the GitHub plugin settings). A Work deployed before
     * the record existed starts with {@link GHCR_READ_TOKEN_SECRET} only
     * ({@link recordedPlatformRegistrySecrets}); a deploy whose record could
     * not be read deletes nothing.
     *
     * Returns the record for this deploy's row (`null`: not a k8s deploy, or
     * the previous record could not be read).
     *
     * For non-k8s providers this is a no-op. Errors are logged but never
     * thrown — a failed push degrades to "image pull may 403" rather than
     * blocking the whole deploy.
     */
    private async syncKubernetesRegistrySecrets(
        ctx: RepoContext,
        work: Work,
        userId: string,
        plugin: IDeploymentPlugin | undefined,
        pluginSecrets: PluginSecretsOutcome,
    ): Promise<PlatformRegistrySecrets | null> {
        if (!this.isKubernetesDeploy(work.deployProvider, plugin?.id)) {
            return null;
        }
        const recorded = await this.recordedPlatformRegistrySecrets(work.id);
        // What the platform wrote and has not deleted, kept current below.
        const record = new Map(Object.entries(recorded ?? {}));
        const noteWritten = (names: readonly string[]) => {
            const at = new Date().toISOString();
            for (const name of names) {
                if (REGISTRY_SECRET_NAMES.includes(name)) record.set(name, at);
            }
        };
        const result = () => (recorded ? Object.fromEntries([...record].sort()) : null);

        if (pluginSecrets.status === 'failed') {
            this.logger.warn(
                `The k8s secrets for ${ctx.owner}/${ctx.repo} could not be computed or pushed, so its registry ` +
                    `is unknown; its registry secrets are kept as they are this deploy`,
            );
            // Nothing deleted; a name the plugin pushed before the failure is the platform's.
            noteWritten(pluginSecrets.landed);
            return result();
        }
        const registryKind =
            (pluginSecrets.status === 'pushed'
                ? pluginSecrets.secrets.K8S_REGISTRY_KIND
                : undefined) || 'github';
        if (registryKind !== 'github') {
            // The plugin owns the login (pushed just before, all of it);
            // only the names its registry does not use go.
            if (pluginSecrets.status === 'pushed') noteWritten(Object.keys(pluginSecrets.secrets));
            const unused =
                registryKind === 'generic'
                    ? [GHCR_READ_TOKEN_SECRET]
                    : registryKind === 'dockerhub'
                      ? ['REGISTRY_SERVER', GHCR_READ_TOKEN_SECRET]
                      : [];
            await this.deletePlatformRegistrySecrets(ctx, unused, record);
            return result();
        }

        // GHCR. `REGISTRY_SERVER` is a generic registry's alone.
        const owned: Record<string, string> = {};
        let ghcrKnown = true;
        try {
            const githubSettings = await this.deployFacade.getOtherPluginSettings('github', {
                userId,
                workId: work.id,
            });
            const savedClassic =
                typeof githubSettings?.readPackagesPatClassic === 'string'
                    ? githubSettings.readPackagesPatClassic.trim()
                    : '';
            // A classic PAT GitHub reports broader than read:packages is
            // left out: everything below runs as if none were saved.
            const userClassic = savedClassic
                ? await this.usableReadPackagesToken(
                      savedClassic,
                      `${ctx.owner}/${ctx.repo}`,
                      'classic',
                  )
                : '';
            const userFineGrained =
                typeof githubSettings?.readPackagesPat === 'string'
                    ? githubSettings.readPackagesPat.trim()
                    : '';
            const userRegistryUsername =
                typeof githubSettings?.readPackagesPatOwner === 'string'
                    ? githubSettings.readPackagesPatOwner.trim()
                    : '';

            // Platform-side fallback by website repo owner.
            const platformDefaults = this.getPlatformGhcrCredentials(ctx.owner);

            const classicPat = userClassic || platformDefaults.classic;
            const registryUsername =
                userClassic || userFineGrained
                    ? userRegistryUsername || platformDefaults.username || 'x-access-token'
                    : platformDefaults.username;

            if (classicPat) {
                owned.REGISTRY_PASSWORD = classicPat;
                if (registryUsername) owned.REGISTRY_USERNAME = registryUsername;
            }
            // The member's own token only, and only when the workflow would
            // reach it (no classic PAT in REGISTRY_PASSWORD) and GitHub does
            // not report it broader than read:packages.
            if (userFineGrained && !classicPat) {
                const usable = await this.usableReadPackagesToken(
                    userFineGrained,
                    `${ctx.owner}/${ctx.repo}`,
                );
                if (usable) owned[GHCR_READ_TOKEN_SECRET] = usable;
            }
        } catch (error: unknown) {
            ghcrKnown = false;
            this.logger.warn(
                `Failed to read the GHCR pull credentials for ${ctx.owner}/${ctx.repo}; its GHCR registry ` +
                    `secrets are kept as they are this deploy: ${
                        error instanceof Error ? error.message : String(error)
                    }`,
            );
        }

        const written = Object.keys(owned);
        if (written.length > 0) {
            const results = await Promise.allSettled(
                written.map((key) => this.setSecret(ctx, key, owned[key])),
            );
            const landed = written.filter((_, index) => results[index].status === 'fulfilled');
            // Only a name that landed is the platform's: a failed write left
            // whatever was there (maybe a value set by hand).
            noteWritten(landed);
            if (landed.length > 0) {
                this.logger.log(
                    `Pushed GHCR pull credentials to ${ctx.owner}/${ctx.repo} for k8s deploy: ${landed.join(', ')}`,
                );
            }
            const failed = results.find(
                (result): result is PromiseRejectedResult => result.status === 'rejected',
            );
            if (failed) {
                // Don't block the deploy on this — the workflow has a safe
                // fallback. Just log so operators can debug if pulls fail.
                this.logger.warn(
                    `Failed to push GHCR pull credentials for ${ctx.owner}/${ctx.repo}: ${
                        failed.reason instanceof Error
                            ? failed.reason.message
                            : String(failed.reason)
                    }`,
                );
            }
        }
        const stale = ghcrKnown
            ? GHCR_REGISTRY_SECRET_NAMES.filter((name) => !Object.hasOwn(owned, name))
            : [];
        await this.deletePlatformRegistrySecrets(ctx, ['REGISTRY_SERVER', ...stale], record);
        return result();
    }

    /**
     * The registry secrets the platform wrote in this Work's website
     * repository and has not deleted, with when it last wrote each, as the
     * Work's newest deploy row with a record says. `undefined` when the record
     * could not be read (nothing is deleted then).
     *
     * A Work with no record yet (deployed before it existed) starts from
     * {@link GHCR_READ_TOKEN_SECRET} alone, stamped now: that name is new
     * (2026-11-30) and only the platform writes it, and a token it wrote
     * there before the read-packages scope check must still be cleaned up.
     * Stamped, not timeless, so a value set by hand after this deploy is
     * still kept if the entry is carried forward.
     */
    private async recordedPlatformRegistrySecrets(
        workId: string,
    ): Promise<PlatformRegistrySecrets | undefined> {
        try {
            const recorded =
                await this.deploymentRepository.findLatestPlatformRegistrySecrets(workId);
            if (!recorded) return { [GHCR_READ_TOKEN_SECRET]: new Date().toISOString() };
            return Object.fromEntries(
                Object.entries(recorded).filter(([name]) => REGISTRY_SECRET_NAMES.includes(name)),
            );
        } catch (error: unknown) {
            this.logger.warn(
                `Could not read which registry secrets the platform wrote for work ${workId}; none is deleted ` +
                    `this deploy: ${error instanceof Error ? error.message : String(error)}`,
            );
            return undefined;
        }
    }

    /**
     * Delete the registry secrets this deploy's registry does not use, of the
     * ones the platform wrote (`record`); any other name is left alone, as it
     * may have been set by hand. So is one GitHub says changed after the
     * platform last wrote it (its `updated_at`): someone set it by hand since,
     * so it leaves the record. A name that is gone afterwards leaves `record`;
     * one whose check or delete failed stays, for a later deploy.
     */
    private async deletePlatformRegistrySecrets(
        ctx: RepoContext,
        unused: readonly string[],
        record: Map<string, string>,
    ): Promise<void> {
        const notOurs = unused.filter((name) => !record.has(name));
        if (notOurs.length > 0) {
            this.logger.debug(
                `Not deleting ${notOurs.join(', ')} on ${ctx.owner}/${ctx.repo}: the platform has no record of ` +
                    `writing them (they may be set by hand)`,
            );
        }
        const ours: string[] = [];
        for (const name of unused.filter((candidate) => record.has(candidate))) {
            const writtenAt = Date.parse(record.get(name) ?? '');
            if (Number.isNaN(writtenAt)) {
                ours.push(name);
                continue;
            }
            let updatedAt: string | null;
            try {
                updatedAt = await this.getActionSecretUpdatedAt(ctx, name);
            } catch (error: unknown) {
                this.logger.warn(
                    `Could not check registry secret ${name} on ${ctx.owner}/${ctx.repo}; kept this deploy: ${
                        error instanceof Error ? error.message : String(error)
                    }`,
                );
                continue;
            }
            if (updatedAt === null) {
                record.delete(name);
                continue;
            }
            const changedAt = Date.parse(updatedAt);
            if (Number.isNaN(changedAt)) {
                this.logger.warn(
                    `Could not read when registry secret ${name} on ${ctx.owner}/${ctx.repo} changed; kept this deploy`,
                );
                continue;
            }
            if (changedAt > writtenAt + REGISTRY_SECRET_CLOCK_SKEW_MS) {
                this.logger.log(
                    `Not deleting ${name} on ${ctx.owner}/${ctx.repo}: it changed after the platform last wrote it ` +
                        `(set by hand), so it is no longer the platform's`,
                );
                record.delete(name);
                continue;
            }
            ours.push(name);
        }
        for (const name of await this.deleteRegistrySecrets(ctx, ours)) record.delete(name);
    }

    /** When a repository Actions secret was last set (GitHub's `updated_at`), or `null` when there is none. */
    private async getActionSecretUpdatedAt(ctx: RepoContext, key: string): Promise<string | null> {
        const plugin = this.getGitHubPlugin();
        if (typeof plugin.getActionSecretUpdatedAt !== 'function') {
            // An older GitHub plugin build: the check cannot run, so nothing recorded is deleted.
            throw new Error(
                "the loaded GitHub plugin cannot read a secret's updated_at (older version)",
            );
        }
        return plugin.getActionSecretUpdatedAt(
            { key, owner: ctx.owner, repo: ctx.repo },
            ctx.token,
        );
    }

    /**
     * Delete registry secrets; best effort, a 404 is already gone. Returns
     * the names that are gone (deleted or already absent).
     */
    private async deleteRegistrySecrets(
        ctx: RepoContext,
        names: readonly string[],
    ): Promise<string[]> {
        if (names.length === 0) return [];
        const results = await Promise.allSettled(
            names.map((key) =>
                this.deleteActionSecret({ key, owner: ctx.owner, repo: ctx.repo }, ctx.token),
            ),
        );
        const deleted: string[] = [];
        const gone: string[] = [];
        results.forEach((result, index) => {
            if (result.status === 'fulfilled') {
                gone.push(names[index]);
                if (result.value) deleted.push(names[index]);
                return;
            }
            const reason = result.reason;
            this.logger.error(
                `Failed to delete registry secret ${names[index]} on ${ctx.owner}/${ctx.repo}: ${
                    reason instanceof Error ? reason.message : String(reason)
                }`,
            );
        });
        if (deleted.length > 0) {
            this.logger.log(
                `Deleted registry secrets the current registry does not use on ${ctx.owner}/${ctx.repo}: ${deleted.join(', ')}`,
            );
        }
        return gone;
    }

    private isKubernetesDeploy(deployProvider?: string, pluginId?: string): boolean {
        return (
            deployProvider === KUBERNETES_DEPLOY_PROVIDER_ID ||
            deployProvider === EVER_WORKS_DEPLOY_PROVIDER_ID ||
            pluginId === KUBERNETES_DEPLOY_PROVIDER_ID
        );
    }

    /**
     * True when this deploy should be applied server-side by the platform
     * instead of dispatched to a GitHub Actions workflow.
     *
     * Conditions, all required:
     *  - kubernetes-family provider (`k8s` or the managed `ever-works`),
     *  - the plugin actually implements `deploy()` (older/lazy plugins may not),
     *  - a non-empty resolved kubeconfig (for managed tiers this is the
     *    platform-held kubeconfig; empty means resolution failed upstream),
     *  - and the work targets a platform-managed cluster: either the managed
     *    `ever-works` provider (always platform-held) or a k8s clusterSource
     *    of `k8s-works` / `k8s-works-shared`. `custom-kubeconfig` stays on
     *    the workflow path — that cluster is reachable from GitHub runners by
     *    definition (the user pasted its kubeconfig for exactly that reason).
     */
    private isServerSideManagedDeploy(
        deployProvider: string | undefined,
        plugin: IDeploymentPlugin | undefined,
        settings: Record<string, unknown>,
        resolvedKubeconfig: string,
    ): boolean {
        if (!this.isKubernetesDeploy(deployProvider, plugin?.id)) return false;
        if (typeof (plugin as { deploy?: unknown } | undefined)?.deploy !== 'function')
            return false;
        if (!resolvedKubeconfig || !resolvedKubeconfig.trim()) return false;
        if (deployProvider === EVER_WORKS_DEPLOY_PROVIDER_ID) return true;
        return coerceDeploymentClusterSource(settings.clusterSource) !== 'custom-kubeconfig';
    }

    /**
     * Apply the work's manifests directly to the managed cluster via
     * KubernetesPlugin.deploy().
     *
     * Image: CI (k8s-build.yml, synced from the template into every website
     * repo) pushes `ghcr.io/<owner>/<WEBSITE-REPO>` tagged with the branch
     * alias (develop→dev, stage→stage, main|master→prod) and with
     * `sha-<full-sha>`. We deploy the alias — see the note at the tag
     * computation for why a short-SHA pin would not resolve.
     *
     * Runtime env: the same values the workflow used to copy out of GitHub
     * secrets are assembled here from their sources of truth and applied as
     * the `<slug>-runtime-env` Secret — they never touch the repo.
     */
    private async deployServerSideManaged(args: {
        work: Work;
        userId: string;
        plugin: IDeploymentPlugin;
        kubeconfig: string;
        gitToken: string;
        deploySettings: Record<string, unknown>;
        kubeContextOverride: string | null;
        deploymentId: string;
        targetBranch: string;
        revision?: string;
    }): Promise<boolean> {
        const {
            work,
            userId,
            plugin,
            kubeconfig,
            gitToken,
            deploySettings,
            kubeContextOverride,
            deploymentId,
            targetBranch,
            revision,
        } = args;
        try {
            // ALWAYS the branch alias — never a commit SHA. `k8s-build.yml`
            // (the workflow that actually publishes these images) pushes exactly
            // two tag shapes:
            //     :<alias>          dev | stage | prod
            //     :sha-<full-sha>   40 hex chars, `sha-` prefixed
            // The bare 12-char SHA tag this used to pin was published by
            // `deploy_k8s.yaml`, which is now gated off — so pinning a short SHA
            // would reference a tag that does not exist and the pod would sit in
            // ImagePullBackOff. `sha-<full>` cannot be used either: the plugin
            // truncates gitSha to 12 chars (see `sanitiseDockerTag` in
            // k8s.plugin.ts), which would mangle it to `sha-abcd1234`.
            // The alias is republished on every push to the branch, so it is
            // both always-present and always-current — the same contract
            // ArgoCD Image Updater relies on elsewhere in this fleet.
            const gitSha = DeployService.branchImageAlias(targetBranch);

            const hosts = DeployService.servedHosts(deploySettings);

            const ghcrReadToken = await this.resolveGhcrReadToken(work, userId, gitToken);
            const runtimeEnv = await this.collectServerSideRuntimeEnv(work, hosts[0], gitToken);

            const namespace =
                typeof deploySettings.namespace === 'string' && deploySettings.namespace.trim()
                    ? deploySettings.namespace.trim()
                    : undefined;

            const result = await (
                plugin as IDeploymentPlugin & {
                    deploy: (
                        config: DeploymentConfig,
                        kubeconfig: string,
                    ) => Promise<DeploymentResult>;
                }
            ).deploy(
                {
                    // MUST match what DeploymentVerifierService reads back:
                    // it calls lookupExistingDeployment(work.getWebsiteRepo()),
                    // and the plugin names every object sanitiseSlug(projectName).
                    // Naming these after work.slug made the writer and the reader
                    // disagree for every Work whose website repo is <slug>-website
                    // (the default), so verification could never find the
                    // Deployment and every deploy ended TIMEOUT.
                    projectName: work.getWebsiteRepo(),
                    // Required by `DeploymentConfig`. The k8s plugin applies
                    // pre-built manifests and never reads it — there is no
                    // local checkout server-side — so '.' is the same inert
                    // value the plugin's own tests pass.
                    sourceDir: '.',
                    options: {
                        gitSha,
                        githubOwner: work.getRepoOwner('website'),
                        imageName: work.getWebsiteRepo(),
                        namespaceOverride: namespace,
                        kubeContextOverride,
                        hosts,
                        runtimeEnv,
                        // BLOCK-1: without a read:packages token the plugin
                        // resolves visibility 'auto' -> 'private' (it errs on the
                        // safe side when websiteRepoIsPrivate is unknown), mints a
                        // pull secret, finds an empty password and throws
                        // GITHUB_NOT_CONNECTED *before* applying anything. The
                        // workflow path had secrets.GITHUB_TOKEN as a last resort;
                        // this is the server-side equivalent.
                        githubReadPackagesToken: ghcrReadToken,
                        // Deploy `name@sha256:...` with IfNotPresent: an OOM or
                        // liveness restart then never depends on reaching GHCR.
                        pinImageDigest: true,
                        // Annotation only — NEVER the image tag. CI publishes
                        // `sha-<full>`, and the plugin truncates a gitSha to 12
                        // chars, so a SHA can't address the image; it can still
                        // make the pod template differ between deploys.
                        revision: revision,
                        // Per-Work settings (replicas, registry, kubeContext, ...)
                        // never reach the plugin otherwise: its context is built
                        // unscoped, so getSettings() resolves admin -> env ->
                        // schema default and silently discards what the Work set.
                        settingsOverride: deploySettings,
                        // Labelled on every object the plugin writes
                        // (`ever-works.io/work-uuid`, `ever-works.io/environment`).
                        // dev, stage and prod share the cluster, and two Works can
                        // deploy one repository: the Work-delete teardown
                        // (`prepareWorkDeploymentTeardown`, same two values) keeps
                        // what these name for another Work or environment.
                        workUuid: work.id,
                        environment: config.everWorks.deploy.getK8sWorksNamespaceSuffix(),
                    },
                },
                kubeconfig,
            );

            if (result?.status === 'error') {
                await this.deploymentRepository.markTerminal(deploymentId, 'ERROR', {
                    lastError: result.error ?? 'Server-side deploy failed',
                });
                this.logger.error(
                    `Server-side deploy failed for work ${work.id}: ${result.error ?? 'unknown error'}`,
                );
                return false;
            }
            this.logger.log(
                `Server-side deploy applied for work ${work.id} (image tag ${gitSha}${
                    hosts[0] ? `, host ${hosts[0]}` : ''
                })`,
            );
            await this.refreshDeployTarget(work, result?.id);
            return true;
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            await this.deploymentRepository.markTerminal(deploymentId, 'ERROR', {
                lastError: message,
            });
            this.logger.error(`Server-side deploy threw for work ${work.id}: ${message}`);
            return false;
        }
    }

    /**
     * Keep the Work's cached deploy target (`deployProjectId`) on the
     * `namespace/name` this deploy just applied, so the Work-delete teardown,
     * its sharer check and the orphan report reason about where the objects
     * are now, not where they first were. Best effort: the objects are already
     * applied, so a failed write is logged and the deploy still succeeds.
     */
    private async refreshDeployTarget(work: Work, deploymentId: string | undefined): Promise<void> {
        try {
            // Named in the log, so objects left at the old target can be found and removed by hand.
            const previous = work.deployProjectId?.trim() || 'none';
            if (await this.deployFacade.refreshKubernetesDeployTarget(work, deploymentId)) {
                this.logger.log(
                    `Work ${work.id}: cached deploy target is now ${deploymentId} (was ${previous}; objects left there are not removed)`,
                );
            }
        } catch (error: unknown) {
            this.logger.warn(
                `Work ${work.id}: could not refresh its cached deploy target: ${
                    error instanceof Error ? error.name : 'unknown'
                }`,
            );
        }
    }

    /** develop→dev, stage→stage, main|master→prod — mirrors k8s-build.yml. */
    private static branchImageAlias(branch: string): string {
        switch (branch) {
            case 'develop':
                return 'dev';
            case 'stage':
                return 'stage';
            case 'main':
            case 'master':
                return 'prod';
            default:
                return branch.replace(/\//g, '-');
        }
    }

    /**
     * The Work's data repository as an https clone URL: the stored value when
     * it is already a URL (`https://`, `http://`, `git@`), else
     * `https://github.com/<data repo owner, lower case>/<data repo>`.
     */
    static dataRepositoryCloneUrl(work: Work): string {
        const dataRepo = work.getDataRepo();
        const alreadyQualified =
            dataRepo.startsWith('https://') ||
            dataRepo.startsWith('http://') ||
            dataRepo.startsWith('git@');
        return alreadyQualified
            ? dataRepo
            : `https://github.com/${work.getRepoOwner('data').toLowerCase()}/${dataRepo}`;
    }

    /**
     * `url` without a user name or password: an Actions variable is plain
     * text, and the build's credential travels separately (`GH_TOKEN`). A
     * value that is not a URL (`git@host:owner/repo`) is returned as it is.
     */
    static withoutUrlCredentials(url: string): string {
        let parsed: URL;
        try {
            parsed = new URL(url);
        } catch {
            return url;
        }
        if (!parsed.username && !parsed.password) {
            return url;
        }
        parsed.username = '';
        parsed.password = '';
        return parsed.toString();
    }

    /**
     * Tell the site's BUILD where its data repository is, for a template that
     * reads it while it builds: the `web` template fetches its copy, posts and
     * pages from the data repository at build time
     * (ever-works/web-template `apps/web/scripts/clone.cjs`, which takes an
     * https clone URL or `owner/repo`, never a bare name).
     *
     * Pushed as the Actions VARIABLE {@link SITE_BUILD_DATA_REPOSITORY_VARIABLE},
     * not as the `DATA_REPOSITORY` secret: that secret stays the bare name the
     * classic template's workflows expect. A variable because the value grants
     * nothing (the template passes it to the build as a build-arg) and because
     * an in-cluster builder can read a repository's variables but not its
     * Actions secrets. The read credential is the site's `GH_TOKEN` (and, with
     * the broker on, its URL + secret), pushed for every site on this path.
     *
     * Only for the `web` template: every other template's repository gets
     * exactly what it got before. Best effort, like `SITE_URL`: a failure is
     * logged and the deploy goes on (the build then shows the committed files).
     */
    private async setSiteBuildDataRepository(
        ctx: RepoContext,
        work: Work,
        template: { id: string; repo: string },
    ): Promise<void> {
        if (!isWebTemplate(template)) {
            return;
        }
        try {
            await this.setVariable(
                ctx,
                SITE_BUILD_DATA_REPOSITORY_VARIABLE,
                DeployService.withoutUrlCredentials(DeployService.dataRepositoryCloneUrl(work)),
            );
        } catch (error: unknown) {
            this.logger.error(
                `Failed to push ${SITE_BUILD_DATA_REPOSITORY_VARIABLE} for work ${work.id} on ${ctx.owner}/${ctx.repo}: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
        }
    }

    /**
     * The core runtime environment for a server-side deploy — the same values
     * the GitHub Actions path pushed as repo secrets for the workflow to copy
     * into the cluster, assembled from their sources of truth instead.
     * Best-effort per value: a failed lookup logs and omits the key rather
     * than failing the deploy (matching the workflow path's posture).
     */
    private async collectServerSideRuntimeEnv(
        work: Work,
        primaryHost?: string,
        gitToken?: string,
    ): Promise<Record<string, string>> {
        // DATA_REPOSITORY must be a CLONE URL, not a bare repo name. The
        // workflow this replaces rewrote it exactly this way
        // ("DATA_REPOSITORY=https://github.com/<owner>/<repo>"); the running app
        // parses it with zod .url().catch(undefined), so a bare name is silently
        // discarded and the site renders an empty directory while reporting Ready.
        const env: Record<string, string> = {
            TENANT_ID: work.id,
            WORK_ID: work.id,
            DATA_REPOSITORY: DeployService.dataRepositoryCloneUrl(work),
            COOKIE_SECURE: 'true',
        };
        // GH_TOKEN is not optional: item.repository.ts throws
        // "DATA_REPOSITORY and GH_TOKEN environment variables are required",
        // which kills sync, moderation, /api/items/* and every admin route.
        // envFrom optional:true means its absence fails silently at runtime.
        // It is the SITE's credential for its own data repo (clone, pull,
        // commit + push), so it comes from resolveSiteGitToken: a
        // platform-managed, contents-only token when one is configured for
        // the data repo's owner, never the deploying user's OAuth token
        // (which carries repo/workflow/delete_repo for every repo they own).
        //
        // Broker on: the site refreshes a one-repo, one-hour token from the
        // platform with its own secret, and GH_TOKEN is only the first such
        // token (minted now). Broker off or not applicable: today's path.
        const brokeredSiteGit = await this.resolveBrokeredSiteGit(work);
        if (brokeredSiteGit) {
            env[SITE_GIT_TOKEN_URL_ENV] = brokeredSiteGit.url;
            env[SITE_GIT_TOKEN_SECRET_ENV] = brokeredSiteGit.secret;
            env.GH_TOKEN = DeployService.brokeredGhToken(brokeredSiteGit);
        } else {
            const siteGitToken = this.resolveSiteGitToken(work, gitToken);
            if (siteGitToken) env.GH_TOKEN = siteGitToken;
        }
        if (primaryHost) env.COOKIE_DOMAIN = primaryHost;
        try {
            env.AUTH_SECRET = await this.workRuntimeEnvService.getOrGenerateAuthSecret(work.id);
            env.COOKIE_SECRET = await this.workRuntimeEnvService.getOrGenerateCookieSecret(work.id);
        } catch (error: unknown) {
            this.logger.error(
                `Runtime-env auth/cookie secret generation failed for work ${work.id}: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
        }
        try {
            const databaseUrl = await this.workRuntimeEnvService.getDatabaseUrl(work.id);
            if (databaseUrl) env.DATABASE_URL = DeployService.externalizeDatabaseHost(databaseUrl);
        } catch (error: unknown) {
            this.logger.error(
                `Runtime-env DATABASE_URL lookup failed for work ${work.id}: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
        }
        if (primaryHost) {
            const url = `https://${primaryHost}`;
            env.SITE_URL = url;
            env.NEXT_PUBLIC_SITE_URL = url;
            env.NEXT_PUBLIC_APP_URL = url;
        }
        // Activity Feed sync — same transport selection as the secret-push path.
        const syncMode = work.activitySyncMode ?? 'pull';
        if (syncMode === 'push') {
            if (process.env.PLATFORM_API_URL && process.env.PLATFORM_API_SECRET_TOKEN) {
                env.PLATFORM_API_URL = process.env.PLATFORM_API_URL;
                env.PLATFORM_API_SECRET_TOKEN = process.env.PLATFORM_API_SECRET_TOKEN;
            }
        } else if (syncMode === 'pull') {
            try {
                env.PLATFORM_SYNC_SECRET = await this.platformSyncSecretService.getOrGenerate(
                    work.id,
                );
            } catch (error: unknown) {
                this.logger.error(
                    `Runtime-env PLATFORM_SYNC_SECRET generation failed for work ${work.id}: ${
                        error instanceof Error ? error.message : String(error)
                    }`,
                );
            }
        }
        // Operator-managed, allow-listed per-Work env (Stripe keys & co.) —
        // merged LAST so every platform-managed key above wins on a collision
        // (the allow-list already excludes them; this is belt-and-braces).
        // Best-effort like the other lookups: a decrypt failure logs and
        // omits the vars rather than failing the deploy. Key NAMES only in
        // logs — never values.
        try {
            const perWorkEnv = await this.workRuntimeEnvService.getRuntimeEnvVars(work.id);
            const applied: string[] = [];
            for (const [key, value] of Object.entries(perWorkEnv)) {
                if (key in env) continue;
                env[key] = value;
                applied.push(key);
            }
            if (applied.length > 0) {
                this.logger.debug(
                    `Applied ${applied.length} per-Work runtime env var(s) for work ${work.id}: ${applied.join(', ')}`,
                );
            }
        } catch (error: unknown) {
            this.logger.error(
                `Runtime-env per-Work env lookup failed for work ${work.id}: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
        }
        return env;
    }

    /**
     * The read:packages credential the server-side deploy hands the k8s plugin
     * so it can mint the image-pull Secret for a private GHCR image.
     *
     * Same resolution order `syncKubernetesRegistrySecrets` uses for the workflow
     * path (per-Work GitHub plugin settings -> platform defaults for the repo
     * owner), with the caller's git token as the last resort — the server-side
     * equivalent of the workflow's `secrets.GITHUB_TOKEN` fallback.
     *
     * A member token GitHub reports with more than `read:packages` (an older
     * Connect token, a classic PAT made with the old guidance) is skipped
     * ({@link usableReadPackagesToken}). What stands in for it: the member's
     * other token when usable, else the platform's classic token for a
     * platform-org site (the one a deploy with no member token uses:
     * `*_GHCR_PULL_TOKEN`, else `*_GITHUB_PAT_CLASSIC`), else none. Never the
     * platform fine-grained PAT or the member's git token, the fallbacks a
     * deploy with no member token goes on to.
     *
     * Never throws: a missing token is not worth failing a deploy that might be
     * pulling a public image, and the plugin raises GITHUB_NOT_CONNECTED with a
     * far better message if it turns out one was needed.
     */
    private async resolveGhcrReadToken(
        work: Work,
        userId: string,
        gitToken?: string,
    ): Promise<string> {
        try {
            const githubSettings = await this.deployFacade.getOtherPluginSettings('github', {
                userId,
                workId: work.id,
            });
            const fineGrained =
                typeof githubSettings?.readPackagesPat === 'string'
                    ? githubSettings.readPackagesPat.trim()
                    : '';
            const savedClassic =
                typeof githubSettings?.readPackagesPatClassic === 'string'
                    ? githubSettings.readPackagesPatClassic.trim()
                    : '';
            // Classic FIRST. Verified 2026-07-31 against
            // ghcr.io/v2/ever-works/awesome-mcp-servers-website/manifests/prod:
            // the fine-grained PAT returns 403, the classic ghp_ one returns 200.
            // Preferring fineGrained would silently re-break image pulls the
            // moment someone adds a fine-grained PAT to the platform secret.
            if (savedClassic) {
                const classic = await this.usableReadPackagesToken(
                    savedClassic,
                    `work ${work.id}`,
                    'classic',
                );
                if (classic) return classic;
            }
            if (fineGrained) {
                const usable = await this.usableReadPackagesToken(fineGrained, `work ${work.id}`);
                if (usable) return usable;
                // Skipped as broader than read:packages. Only the platform's
                // classic token for a platform-org site may stand in for it
                // (`*_GHCR_PULL_TOKEN`, else `*_GITHUB_PAT_CLASSIC`), never the
                // platform fine-grained PAT or the member's git token below.
                // Without one, a private image stops the deploy with the k8s
                // plugin's "read:packages token required" error.
                return this.getPlatformGhcrCredentials(work.getRepoOwner('website')).classic;
            }
            if (savedClassic) {
                // The classic PAT was skipped (broader than read:packages) and
                // there is no Connect token: the same rule as above.
                return this.getPlatformGhcrCredentials(work.getRepoOwner('website')).classic;
            }

            const platformDefaults = this.getPlatformGhcrCredentials(work.getRepoOwner('website'));
            const platformToken = platformDefaults.classic || platformDefaults.fineGrained;
            if (platformToken) return platformToken;
        } catch (error: unknown) {
            this.logger.warn(
                `GHCR read-token lookup failed for work ${work.id}; falling back to the git token: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
        }
        // The user's git token as an imagePullSecret lands in the tenant
        // namespace; TENANT_USER_GIT_TOKEN_ENABLED=false refuses that.
        return DeployService.userGitTokenAllowedInTenants() ? (gitToken ?? '') : '';
    }

    /**
     * A member's stored GHCR pull token, or `''` when GitHub reports it with
     * more than `read:packages`: the read-packages token (`readPackagesPat`,
     * `which` = `connect`) or the classic PAT (`readPackagesPatClassic`,
     * `classic`).
     *
     * A token from the GitHub plugin's Connect flow before 2026-11-30 also
     * carries `write:packages`, and older guidance asked for a classic PAT
     * with `repo`, `write:packages` and `delete:packages`. A deploy would copy
     * either into the site's repository secrets and image-pull Secret, where
     * anyone who can read that namespace's Secrets could publish (or delete)
     * the member's packages, or worse. Such a token is skipped until the
     * member replaces it (clicks Connect again; saves a classic PAT with
     * `read:packages` only, which the plugin settings now insist on). A token
     * GitHub reports no scopes for (a fine-grained PAT) is used as before,
     * and so is one the check could not answer for: a GitHub outage must not
     * change what a deploy pulls with.
     */
    private async usableReadPackagesToken(
        token: string,
        where: string,
        which: 'connect' | 'classic' = 'connect',
    ): Promise<string> {
        if (!this.readPackagesTokenScope) return token;
        const scope = await this.readPackagesTokenScope.check(token);
        const name = which === 'classic' ? 'classic read-packages PAT' : 'read-packages token';
        if (scope.status === 'broader') {
            this.logger.warn(
                `Not using the member's ${name} for ${where}: GitHub reports it with more than ` +
                    `read:packages (${scope.extraScopes.join(', ')}); ` +
                    (which === 'classic'
                        ? 'the deploy goes on as if none were saved until the member saves a classic PAT ' +
                          'with read:packages only in the GitHub plugin settings'
                        : 'it stays unused until the member clicks Connect again in the GitHub plugin settings'),
            );
            return '';
        }
        if (scope.status === 'unknown') {
            this.logger.warn(
                `Could not check the scopes of the member's ${name} for ${where}; using it as before`,
            );
        }
        return token;
    }

    /**
     * Platform-managed git credential a deployed directory site uses for its
     * OWN data repo, keyed by the data repo's owner (same org switch as
     * {@link getPlatformGhcrCredentials}).
     *
     * Provision it as a fine-grained PAT whose resource owner is that org,
     * with repository access limited to the data repos and only
     * **Contents: read and write** (Metadata: read is implied). Such a token
     * can clone, pull and push the data repos and nothing else: no
     * administration (so no delete / transfer / visibility / branch
     * protection changes), no workflows, no other org.
     *
     * Env: `EVER_WORKS_SITES_GIT_TOKEN` (`ever-works`),
     * `EVER_WORKS_CUSTOMERS_SITES_GIT_TOKEN` (`ever-works-cloud`).
     */
    private static getPlatformSiteGitToken(dataRepoOwner: string): string {
        switch (dataRepoOwner.toLowerCase()) {
            case 'ever-works':
                return (process.env.EVER_WORKS_SITES_GIT_TOKEN || '').trim();
            case 'ever-works-cloud':
                return (process.env.EVER_WORKS_CUSTOMERS_SITES_GIT_TOKEN || '').trim();
            default:
                return '';
        }
    }

    /**
     * Whether the deploying user's own git token may be handed to tenant
     * workloads (runtime `GH_TOKEN`, the `GH_TOKEN` repo secret, the GHCR
     * pull-secret fallback) when no platform credential applies. Default
     * true (unchanged behaviour); set `TENANT_USER_GIT_TOKEN_ENABLED=false`
     * once every site's data-repo owner has a platform site token.
     */
    private static userGitTokenAllowedInTenants(): boolean {
        return (process.env.TENANT_USER_GIT_TOKEN_ENABLED || '').trim().toLowerCase() !== 'false';
    }

    /**
     * The `GH_TOKEN` a directory site gets: the platform site token for its
     * data repo's owner when configured; otherwise the user's git token,
     * unless `TENANT_USER_GIT_TOKEN_ENABLED=false`, in which case none (the
     * site then cannot sync or write its data repo, which is logged loudly
     * rather than leaking a broad credential into a tenant pod).
     */
    private resolveSiteGitToken(work: Work, gitToken?: string): string {
        const dataRepoOwner = work.getRepoOwner('data');
        const platformToken = DeployService.getPlatformSiteGitToken(dataRepoOwner);
        if (platformToken) return platformToken;
        if (!DeployService.userGitTokenAllowedInTenants()) {
            this.logger.error(
                `Work ${work.id}: no platform site git token for data-repo owner '${dataRepoOwner}' ` +
                    `and TENANT_USER_GIT_TOKEN_ENABLED=false — GH_TOKEN is not set, so the site ` +
                    `cannot sync or write its data repo until one is configured.`,
            );
            return '';
        }
        return gitToken ?? '';
    }

    /**
     * The broker env for this Work's site when the site git-token broker
     * applies (enabled, configured, data repo in a managed org with the App
     * installed), else null and the caller keeps {@link resolveSiteGitToken}.
     * Never throws: a broker problem must not fail a deploy.
     */
    private async resolveBrokeredSiteGit(work: Work): Promise<BrokeredSiteGitEnv | null> {
        if (!this.siteGitTokenService) return null;
        try {
            return await this.siteGitTokenService.siteEnvFor(work);
        } catch (error: unknown) {
            this.logger.error(
                `Work ${work.id}: site git token broker lookup threw; keeping the env-token path: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
            return null;
        }
    }

    /**
     * `GH_TOKEN` when the broker applies: the deploy-time one-repo token, or
     * {@link SITE_GIT_TOKEN_PLACEHOLDER} when that mint failed. ALWAYS a value,
     * never omitted: an omitted key leaves whatever an earlier deploy wrote
     * (the org-wide token, or the user's OAuth token) in the website repo
     * secret and in the runtime-env Secret (server-side apply only prunes keys
     * its own field manager wrote), and the site would fall back to it.
     */
    private static brokeredGhToken(brokered: BrokeredSiteGitEnv): string {
        return brokered.bootstrap?.token || SITE_GIT_TOKEN_PLACEHOLDER;
    }

    /**
     * Workflow path: the website repo's builds and `deploy_k8s.yaml` (which
     * forwards repo secrets into the runtime-env Secret) and
     * `deploy_vercel.yaml` read the broker URL + site secret from here.
     */
    private async setBrokeredSiteGitSecrets(
        ctx: RepoContext,
        work: Work,
        brokered: BrokeredSiteGitEnv,
    ): Promise<void> {
        try {
            await Promise.all([
                this.setSecret(ctx, SITE_GIT_TOKEN_URL_ENV, brokered.url),
                this.setSecret(ctx, SITE_GIT_TOKEN_SECRET_ENV, brokered.secret),
            ]);
        } catch (error: unknown) {
            // Fails the deploy: without these the site has a one-hour token and
            // no way to refresh it, which is a site that stops syncing an hour
            // from now with nothing in the deploy record saying why.
            this.logger.error(
                `Work ${work.id}: failed to push site git token broker secrets to ${ctx.owner}/${ctx.repo}: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
            throw error;
        }
    }

    /**
     * Rewrite an in-cluster Postgres host to the address a Work can actually
     * reach from ITS OWN cluster.
     *
     * The platform runs on ever-k8s and talks to Postgres over the in-cluster
     * service DNS (`pg-rw.databases.svc.cluster.local`). A Work deployed to
     * k8s-works / k8s-works-shared is on a DIFFERENT cluster, where that name
     * does not resolve at all — verified from inside a Work pod on
     * k8s-works-shared: ENOTFOUND, while the LoadBalancer address connects.
     * Handing the Work the platform's own URL made it die on startup with
     * "Database initialization failed", which reads like a migration bug and is
     * really a DNS one.
     *
     * `DB_EVER_WORKS_SHARED_HOST` already carries the externally-reachable
     * address for exactly this purpose; this only swaps host:port and leaves
     * credentials, database name and query string untouched. No-op when the
     * host is not an in-cluster name (custom-kubeconfig Works pointing at their
     * own database keep working unchanged).
     */
    static externalizeDatabaseHost(databaseUrl: string): string {
        const externalHost = (process.env.DB_EVER_WORKS_SHARED_HOST || '').trim();
        if (!externalHost) return databaseUrl;
        let parsed: URL;
        try {
            parsed = new URL(databaseUrl);
        } catch {
            return databaseUrl;
        }
        if (!parsed.hostname.endsWith('.svc.cluster.local') && !parsed.hostname.endsWith('.svc')) {
            return databaseUrl;
        }
        parsed.hostname = externalHost;
        const externalPort = (process.env.DB_EVER_WORKS_SHARED_PORT || '').trim();
        if (externalPort) parsed.port = externalPort;
        const sslMode = (process.env.DB_EVER_WORKS_SHARED_SSLMODE || '').trim();
        if (sslMode && !parsed.searchParams.has('sslmode')) {
            parsed.searchParams.set('sslmode', sslMode);
        }
        return parsed.toString();
    }

    private providerTokenSecretName(providerId: string): string {
        const normalised = providerId.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
        return `${normalised}_TOKEN`;
    }

    /**
     * Look up platform-side GHCR credentials for a website-repo owner.
     * These are used as a fallback when the customer hasn't entered
     * their own PATs in the GitHub plugin settings — the typical case
     * for Works that publish to an Ever Works-shared GitHub org
     * (cells A and C of the EW-615 deploy matrix).
     *
     * The platform reads these from env vars at boot (sourced from
     * the DO k8s Secret `ever-works-secrets` in prod, or
     * `Workspace/.config/ever-works.env` in local dev). Missing env
     * vars are treated as "no platform default available", and the
     * caller degrades accordingly.
     *
     * Adding a new Ever Works-shared org: extend the switch below
     * with a new case and provision the matching env vars. Document
     * in `Workspace/.config/ever-works.env`.
     */
    private getPlatformGhcrCredentials(websiteRepoOwner: string): {
        classic: string;
        fineGrained: string;
        username: string;
    } {
        const empty = { classic: '', fineGrained: '', username: '' };
        const username = (process.env.EVER_WORKS_GITHUB_PAT_OWNER || '').trim();
        const env = (name: string) => (process.env[name] || '').trim();
        // Every caller uses these to PULL images (tenant imagePullSecret,
        // REGISTRY_PASSWORD for the deploy workflow). A dedicated classic
        // `read:packages`-only token (`*_GHCR_PULL_TOKEN`) wins over the
        // broad `*_GITHUB_PAT_CLASSIC` (repo + workflow + write:packages),
        // which otherwise ends up in every tenant namespace.
        switch (websiteRepoOwner.toLowerCase()) {
            case 'ever-works':
                return {
                    classic:
                        env('EVER_WORKS_GHCR_PULL_TOKEN') || env('EVER_WORKS_GITHUB_PAT_CLASSIC'),
                    fineGrained: env('EVER_WORKS_GITHUB_PAT'),
                    username,
                };
            case 'ever-works-cloud':
                return {
                    classic:
                        env('EVER_WORKS_CUSTOMERS_GHCR_PULL_TOKEN') ||
                        env('EVER_WORKS_CUSTOMERS_GITHUB_PAT_CLASSIC'),
                    fineGrained: env('EVER_WORKS_CUSTOMERS_GITHUB_PAT'),
                    username,
                };
            default:
                return empty;
        }
    }

    private async setOptionalSecrets(ctx: RepoContext, teamScope?: string, gitToken?: string) {
        const promises: Promise<void>[] = [];

        if (teamScope) {
            promises.push(this.setSecret(ctx, 'VERCEL_TEAM_SCOPE', teamScope));
            promises.push(this.setSecret(ctx, 'DEPLOY_TEAM_SCOPE', teamScope));
        }

        if (gitToken) {
            promises.push(this.setSecret(ctx, 'GH_TOKEN', gitToken));
        }

        if (promises.length > 0) {
            await Promise.all(promises);
        }
    }

    private async ensureCronSecret(ctx: RepoContext) {
        // Always set a cron secret for new deployments
        const cronSecret = this.generateSecureToken();
        await this.setSecret(ctx, 'CRON_SECRET', cronSecret);
    }

    /**
     * Provision the per-Work `WEBHOOK_SECRET` so the deployed site's
     * content-sync webhook endpoint can verify incoming GitHub push
     * notifications. The minimal template's `@ever-works/astro-integration`
     * reads this from `process.env.WEBHOOK_SECRET` at build time and
     * registers a verifying `/api/webhook` endpoint iff defined; classic
     * template ignores it. Pushed on every deploy (harmless on templates
     * that don't consume it, required on templates that do).
     *
     * **Persistence**: the secret value is read from (and lazily provisioned
     * onto) `Work.webhookSecretEncrypted` via `WebhookSecretService` so the
     * same plaintext is pushed across every deploy of the same Work. Rotating
     * on every deploy would silently invalidate the GitHub-side webhook
     * registration — every payload would fail X-Hub-Signature-256 verification
     * until the workflow re-registered the webhook. The persistence pattern
     * mirrors `PlatformSyncSecretService` for the EW-120 pull-mode HMAC.
     *
     * Failure is logged but not thrown — webhook verification degrades to
     * "polling-only" rather than blocking the deploy.
     */
    private async ensureWebhookSecret(ctx: RepoContext, work: Work) {
        try {
            const webhookSecret = await this.webhookSecretService.getOrGenerate(work.id);
            await this.setSecret(ctx, 'WEBHOOK_SECRET', webhookSecret);
        } catch (error: any) {
            this.logger.warn(
                `Failed to push WEBHOOK_SECRET for ${ctx.owner}/${ctx.repo}: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
        }
    }

    /**
     * Provision the per-Work application runtime env that a k8s-deployed
     * directory site needs to boot in production. Vercel supplied these from
     * project env + the external Postgres integration; k8s has no such source, so without
     * this the deployed site 500s (`[auth] AUTH_SECRET must be set in
     * production`). Pushed as GitHub secrets; `deploy_k8s.yaml` materializes
     * them into a `${slug}-runtime-env` k8s Secret the Deployment mounts via
     * `envFrom`. No-op for non-k8s providers (Vercel manages its own env).
     *
     * `AUTH_SECRET`/`COOKIE_SECRET` are generated once and persisted (stable
     * across redeploys — rotating would drop every live session). `DATABASE_URL`
     * is the per-Work Postgres (e.g. reused external Postgres) connection string when
     * configured. `NEXT_PUBLIC_APP_URL`/`COOKIE_DOMAIN` are derived from the
     * ingress host inside the manifest, not here.
     */
    private async ensureRuntimeEnv(ctx: RepoContext, work: Work, plugin?: IDeploymentPlugin) {
        if (!this.isKubernetesDeploy(work.deployProvider, plugin?.id)) {
            return;
        }
        try {
            await this.setSecret(
                ctx,
                'AUTH_SECRET',
                await this.workRuntimeEnvService.getOrGenerateAuthSecret(work.id),
            );
            await this.setSecret(
                ctx,
                'COOKIE_SECRET',
                await this.workRuntimeEnvService.getOrGenerateCookieSecret(work.id),
            );
            await this.setSecret(ctx, 'COOKIE_SECURE', 'true');

            let databaseUrl = await this.workRuntimeEnvService.getDatabaseUrl(work.id);
            // PostgreSQL DB plugin is the source of truth for per-Work DB
            // config: resolve from its settings (work-scoped override >
            // user-scoped custom server > managed "Ever Works DB"). Wrapped so a
            // missing/unloaded plugin (e.g. older image) falls through to the
            // legacy mode-based path below rather than failing the deploy.
            if (!databaseUrl && this.dbProvisionService) {
                try {
                    const pgSettings = await this.deployFacade.getOtherPluginSettings(
                        'postgres-db',
                        { userId: work.userId, workId: work.id },
                    );
                    databaseUrl = await this.dbProvisionService.resolveFromPluginSettings(
                        work.id,
                        pgSettings,
                    );
                } catch (pluginError) {
                    this.logger.debug(
                        `postgres-db plugin settings unavailable for work ${work.id}; using legacy DB resolution: ${
                            pluginError instanceof Error ? pluginError.message : String(pluginError)
                        }`,
                    );
                }
            }
            // Legacy fallback — shared "Ever Works DB": auto-provision a per-Work
            // database on the first deploy when none is set and the Work isn't
            // explicitly using a custom connection string. No-op when the feature
            // isn't wired (isReady() false) or the Work already has a URL.
            if (!databaseUrl && this.dbProvisionService?.isReady()) {
                const mode = await this.workRuntimeEnvService.getDatabaseMode(work.id);
                if (mode !== 'custom') {
                    try {
                        databaseUrl = await this.dbProvisionService.ensureDatabaseForWork(work.id);
                        if (databaseUrl && !mode) {
                            await this.workRuntimeEnvService.setDatabaseMode(work.id, 'shared');
                        }
                    } catch (provisionError) {
                        this.logger.warn(
                            `Shared DB provision failed for work ${work.id}: ${
                                provisionError instanceof Error
                                    ? provisionError.message
                                    : String(provisionError)
                            }`,
                        );
                    }
                }
            }
            if (databaseUrl) {
                await this.setSecret(ctx, 'DATABASE_URL', databaseUrl);
            } else {
                this.logger.warn(
                    `No DATABASE_URL configured for work ${work.id}; DB-backed features (auth users, favorites, submissions) will be unavailable on k8s until one is set.`,
                );
            }
        } catch (error: any) {
            this.logger.warn(
                `Failed to push runtime env for ${ctx.owner}/${ctx.repo}: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
        }
    }

    /**
     * Push the operator-managed, allow-listed per-Work env (Stripe keys & co.,
     * see `WORK_RUNTIME_ENV_ALLOWED_KEYS`) as GitHub Actions repo secrets so
     * the workflow deploy paths can forward them: `deploy_k8s.yaml` copies
     * every non-CI repo secret into the `${slug}-runtime-env` k8s Secret, and
     * the Vercel workflows can read them the same way. Provider-agnostic on
     * purpose (unlike `ensureRuntimeEnv`, which is k8s-only): the values are
     * the Work owner's own payment config for their own site repo.
     *
     * Best-effort — a missing encryption key / decrypt failure / GitHub error
     * logs and continues; the deploy itself must not fail because a Stripe
     * key could not be pushed. Logs key NAMES only, never values.
     */
    private async pushWorkRuntimeEnvSecrets(ctx: RepoContext, work: Work) {
        let vars: Record<string, string>;
        try {
            vars = await this.workRuntimeEnvService.getRuntimeEnvVars(work.id);
        } catch (error: unknown) {
            this.logger.warn(
                `Per-Work runtime env lookup failed for work ${work.id}; skipping env secret push: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
            return;
        }
        const entries = Object.entries(vars);
        if (entries.length === 0) {
            return;
        }
        const results = await Promise.allSettled(
            entries.map(([key, value]) => this.setSecret(ctx, key, value)),
        );
        const pushed: string[] = [];
        results.forEach((result, index) => {
            const key = entries[index][0];
            if (result.status === 'fulfilled') {
                pushed.push(key);
            } else {
                this.logger.error(
                    `Failed to push per-Work runtime env secret ${key} for work ${work.id} on ${ctx.owner}/${ctx.repo}: ${
                        result.reason instanceof Error
                            ? result.reason.message
                            : String(result.reason)
                    }`,
                );
            }
        });
        if (pushed.length > 0) {
            this.logger.debug(
                `Pushed ${pushed.length} per-Work runtime env secret(s) for work ${work.id} to ${ctx.owner}/${ctx.repo}: ${pushed.join(', ')}`,
            );
        }
    }

    private generateSecureToken(): string {
        return randomBytes(this.CRON_SECRET_LENGTH).toString('hex');
    }

    private async findMissingWorkflowFiles(
        owner: string,
        repo: string,
        token: string,
        branch: string,
        workflowFiles: readonly string[],
    ): Promise<string[] | null> {
        const plugin = this.getGitHubPlugin();
        if (typeof plugin.getFileContent !== 'function') {
            return null;
        }

        const missing: string[] = [];
        for (const workflowFile of workflowFiles) {
            const workflowPath = `.github/workflows/${workflowFile}`;
            try {
                // `IGitProviderPlugin.getFileContent(owner, repo, path, ref?, token?)`
                // takes the ref BEFORE the token. Passing them the other way
                // round asked GitHub for the token as a ref and authenticated
                // with the branch name, so every preflight failed with 401 and
                // was skipped. The GitHub plugin answers `null` (not a throw)
                // for a 404, so `null` is the "missing" signal; the catch
                // below still honours providers that throw a not-found error.
                // `undefined` is not an answer the contract gives (a lazy
                // plugin proxy over-reporting the method yields it), so it
                // makes the preflight inconclusive rather than "missing".
                const file = await plugin.getFileContent(owner, repo, workflowPath, branch, token);
                if (file === null) {
                    missing.push(workflowFile);
                } else if (file === undefined) {
                    return null;
                }
            } catch (error: any) {
                if (this.isRepositoryFileNotFound(error)) {
                    missing.push(workflowFile);
                    continue;
                }

                this.logger.warn(
                    `Could not preflight workflow file "${workflowPath}" in ${owner}/${repo}@${branch}: ${
                        error instanceof Error ? error.message : String(error)
                    }`,
                );
                return null;
            }
        }

        return missing;
    }

    private isRepositoryFileNotFound(error: unknown): boolean {
        const maybeError = error as {
            status?: number;
            response?: { status?: number };
            message?: string;
        };
        const status = maybeError?.status ?? maybeError?.response?.status;
        if (status === 404) return true;

        return typeof maybeError?.message === 'string' && /not found/i.test(maybeError.message);
    }

    private async areAllWorkflowFilesMissing(params: {
        owner: string;
        repo: string;
        token: string;
        branch: string;
        workflowFiles: readonly string[];
        phase: 'initial' | 'post-update';
    }): Promise<boolean> {
        const missing = await this.findMissingWorkflowFiles(
            params.owner,
            params.repo,
            params.token,
            params.branch,
            params.workflowFiles,
        );

        if (!missing || missing.length === 0) {
            return false;
        }

        const missingList = missing.join(', ');
        if (missing.length === params.workflowFiles.length) {
            this.logger.warn(
                `Deployment workflow preflight (${params.phase}) found no configured workflow files in ${params.owner}/${params.repo}@${params.branch}: ${missingList}`,
            );
            return true;
        }

        this.logger.warn(
            `Deployment workflow preflight (${params.phase}) found missing optional workflow file(s) in ${params.owner}/${params.repo}@${params.branch}: ${missingList}`,
        );
        return false;
    }

    private async dispatchWithRetry(
        work: Work,
        user: User,
        gitToken: string,
        plugin?: IDeploymentPlugin,
        environment: DeploymentEnvironment = DeploymentEnvironment.PRODUCTION,
        branchOverride?: string,
        prNumber?: number,
        commitSha?: string,
    ): Promise<boolean> {
        // The plugin may be a lazy proxy (EW-693 dynamic distribution) that
        // wraps every method call to return a Promise so it can materialize
        // the real plugin on first use. `getWorkflowFilenames` is declared
        // synchronous, so without normalizing here the value reaching the
        // `for…of` in findMissingWorkflowFiles would be a Promise (or
        // `undefined` when the proxy over-reports a method the underlying
        // plugin lacks) — which threw `TypeError: workflowFiles is not
        // iterable` and blocked every k8s deploy. `Promise.resolve` collapses
        // both the sync-array and proxied-Promise cases; the Array guard falls
        // back to the defaults if the result is still not a usable list.
        const rawWorkflowFiles = plugin?.getWorkflowFilenames
            ? await Promise.resolve(plugin.getWorkflowFilenames())
            : [...DEFAULT_WORKFLOW_FILES];
        const workflowFilesToTry =
            Array.isArray(rawWorkflowFiles) && rawWorkflowFiles.length > 0
                ? rawWorkflowFiles
                : [...DEFAULT_WORKFLOW_FILES];
        const owner = work.getRepoOwner('website');
        const repo = work.getWebsiteRepo();
        const template = await this.websiteTemplateResolver.resolveForWork(work);
        const dispatchBranch = branchOverride ?? template.branch;

        const inputs: Record<string, string> = { environment };
        if (prNumber !== undefined) {
            inputs.pr_number = String(prNumber);
        }
        if (commitSha) {
            inputs.commit_sha = commitSha;
        }

        const tryDispatch = async (): Promise<boolean> => {
            for (const workflowFile of workflowFilesToTry) {
                try {
                    this.logger.log(
                        `Attempting to dispatch workflow "${workflowFile}" for ${owner}/${repo} on ${dispatchBranch} (${environment})`,
                    );

                    await this.dispatchWorkflow(
                        {
                            workflow: workflowFile,
                            inputs,
                            branch: dispatchBranch,
                            owner,
                            repo,
                        },
                        gitToken,
                    );

                    this.logger.log(
                        `Successfully dispatched workflow "${workflowFile}" for ${owner}/${repo}`,
                    );
                    return true;
                } catch (error: any) {
                    this.logger.warn(
                        `Failed to dispatch workflow "${workflowFile}" for ${owner}/${repo}: ${error.message}`,
                    );
                }
            }
            return false;
        };

        // First attempt. If the repo is missing every expected workflow,
        // skip the doomed dispatch and sync from the selected template first.
        const skipFirstAttempt = await this.areAllWorkflowFilesMissing({
            owner,
            repo,
            token: gitToken,
            branch: dispatchBranch,
            workflowFiles: workflowFilesToTry,
            phase: 'initial',
        });
        const firstAttemptSuccess = skipFirstAttempt ? false : await tryDispatch();
        if (firstAttemptSuccess) {
            return true;
        }

        // If dispatch fails, update the repository
        try {
            this.logger.log(`Workflow dispatch failed. Updating repository for ${owner}/${repo}`);
            await this.websiteUpdateService.updateRepository(work, user);
            await this.createTriggerCommit(work, user);
            await this.delay(3000);

            const stillMissingAllWorkflows = await this.areAllWorkflowFilesMissing({
                owner,
                repo,
                token: gitToken,
                branch: dispatchBranch,
                workflowFiles: workflowFilesToTry,
                phase: 'post-update',
            });
            if (stillMissingAllWorkflows) {
                this.logger.error(
                    `Deployment cannot continue because ${owner}/${repo}@${dispatchBranch} does not contain any expected deployment workflow: ${workflowFilesToTry.join(', ')}`,
                );
                return false;
            }

            const retrySuccess = await tryDispatch();
            if (retrySuccess) {
                return true;
            }

            this.logger.warn(`Workflow dispatch still failed after updating ${owner}/${repo}`);
            return false;
        } catch (error: any) {
            this.logger.error(`Failed to update repository for ${owner}/${repo}: ${error.message}`);
            return false;
        }
    }

    private delay(ms: number): Promise<void> {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    private async createTriggerCommit(work: Work, user: User): Promise<void> {
        const workOwner = work.user as User;
        const websiteOwner = work.getRepoOwner('website');
        const websiteRepo = work.getWebsiteRepo();
        const template = await this.websiteTemplateResolver.resolveForWork(work);

        try {
            const repoDir = await this.gitFacade.cloneOrPull(
                {
                    owner: websiteOwner,
                    repo: websiteRepo,
                    branch: getWebsiteTemplateBranch(template, work.websiteTemplateUseBeta),
                    committer: work.resolveCommitter(user),
                },
                {
                    userId: workOwner.id,
                    providerId: work.gitProvider,
                    workId: work.id,
                },
            );

            const triggerFile = `${repoDir}/.deployment-trigger`;
            const fs = await import('node:fs/promises');
            await fs.writeFile(
                triggerFile,
                `Deployment triggered at ${new Date().toISOString()}\n`,
            );

            await this.gitFacade.add(work.gitProvider, repoDir, '.deployment-trigger');
            await this.gitFacade.commit(
                work.gitProvider,
                repoDir,
                `chore: trigger deployment\n\nTriggered by Ever Works platform`,
                work.resolveCommitter(user),
            );
            await this.gitFacade.push(
                { dir: repoDir },
                {
                    userId: workOwner.id,
                    providerId: work.gitProvider,
                    workId: work.id,
                },
            );

            this.logger.log(`Created trigger commit for ${websiteOwner}/${websiteRepo}`);
        } catch (error: any) {
            this.logger.warn(
                `Failed to create trigger commit for ${websiteOwner}/${websiteRepo}: ${error.message}`,
            );
        }
    }

    // GitHub Actions operations via plugin

    private getGitHubPlugin(): any {
        const registered = this.pluginRegistry.get('github');
        if (!registered || registered.state !== 'loaded') {
            throw new Error('GitHub plugin not available for CI/CD operations');
        }
        return registered.plugin;
    }

    private async getRepositoryPublicKey(
        owner: string,
        repo: string,
        token: string,
    ): Promise<{ key_id: string; key: string }> {
        const plugin = this.getGitHubPlugin();
        return plugin.getRepositoryPublicKey(owner, repo, token);
    }

    private async setActionSecret(
        data: { key: string; value: string; owner: string; repo: string },
        publicKey: { key_id: string; key: string },
        token: string,
    ): Promise<void> {
        const plugin = this.getGitHubPlugin();
        return plugin.setActionSecret(data, publicKey, token);
    }

    /** `true` when the secret was deleted, `false` when the repository had none by that name. */
    private async deleteActionSecret(
        data: { key: string; owner: string; repo: string },
        token: string,
    ): Promise<boolean> {
        const plugin = this.getGitHubPlugin();
        return plugin.deleteActionSecret(data, token);
    }

    private async setActionVariable(
        data: { key: string; value: string; owner: string; repo: string },
        token: string,
    ): Promise<void> {
        const plugin = this.getGitHubPlugin();
        return plugin.setActionVariable(data, token);
    }

    /** `true` when the variable was deleted, `false` when the repository had none by that name. */
    private async deleteActionVariable(
        data: { key: string; owner: string; repo: string },
        token: string,
    ): Promise<boolean> {
        const plugin = this.getGitHubPlugin();
        return plugin.deleteActionVariable(data, token);
    }

    private async enableWorkflows(params: {
        owner: string;
        repo: string;
        token: string;
        withDelay?: boolean;
    }): Promise<void> {
        const plugin = this.getGitHubPlugin();
        return plugin.enableDeploymentWorkflows(
            params.owner,
            params.repo,
            params.token,
            params.withDelay,
        );
    }

    private async dispatchWorkflow(
        data: {
            workflow: string;
            inputs?: Record<string, unknown>;
            branch: string;
            owner: string;
            repo: string;
        },
        token: string,
    ): Promise<void> {
        const plugin = this.getGitHubPlugin();
        return plugin.dispatchWorkflow(data, token);
    }
}
