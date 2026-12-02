import {
    BadRequestException,
    Body,
    ConflictException,
    Controller,
    Delete,
    Get,
    HttpCode,
    HttpStatus,
    Inject,
    NotFoundException,
    Param,
    Patch,
    Post,
    Put,
    Query,
    Req,
    Res,
    Logger,
    Optional,
    ServiceUnavailableException,
    UseGuards,
    UseInterceptors,
    UploadedFile,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import {
    ApiTags,
    ApiBearerAuth,
    ApiOperation,
    ApiResponse,
    ApiParam,
    ApiQuery,
} from '@nestjs/swagger';
import {
    CreateWorkDto,
    QuickCreateWorkDto,
    UpdateWorkDto,
    UpdateWorkAdvancedPromptsDto,
    CreateCategoryDto,
    UpdateCategoryDto,
    CreateCollectionDto,
    UpdateCollectionDto,
    CreateTagDto,
    UpdateTagDto,
    UpdateWebsiteSettingsDto,
} from '@ever-works/agent/dto';
import {
    CreateItemsGeneratorDto,
    DeleteWorkDto,
    DeleteWorkResponseDto,
    ExtractItemDetailsDto,
    ExtractItemDetailsResponseDto,
    ItemsGeneratorResponseDto,
    CancelGenerationResponseDto,
    RemoveItemDto,
    RemoveItemResponseDto,
    SubmitItemDto,
    SubmitItemResponseDto,
    UpdateItemsGeneratorDto,
    UpdateItemDto,
    CheckItemHealthDto,
    CheckItemHealthResponseDto,
    ItemExportService,
    ItemImportService,
    ItemImportExecutorService,
    EXPORT_FORMATS,
    MAX_IMPORT_ROWS_CEILING,
    type ExportFormat,
    type ExportSettingsResponse,
    type ColumnMapping,
    type ImportValidationResponse,
    type ImportRowValidation,
    type ImportDuplicateStrategy,
    type ImportResult,
    type ExecuteImportResult,
} from '@ever-works/agent/items-generator';
import { BulkCaptureImagesDto, BulkCaptureImagesResponseDto } from '@ever-works/agent/services';
import {
    WorkDetailService,
    WorkGenerationService,
    WorkLifecycleService,
    WorkQueryService,
    WorkScheduleService,
    WorkImportService,
    RepositoryManagementService,
    RepositoryStatus,
    RepositoryType,
    WorkOwnershipService,
    WorkAdvancedPromptsService,
    WorkTaxonomyService,
    GeneratorFormSchemaService,
    ItemHealthService,
    ItemSourceValidationSchedulerService,
    type SourceValidationSettingsDto,
    PlatformSyncSecretService,
    WorkSourceRepositoryRefreshService,
    assertNoCallerSuppliedTarget,
} from '@ever-works/agent/services';
import { ComparisonGenerationService } from '@ever-works/agent/comparison-generator';
import { TemplateCatalogService } from '@ever-works/agent/template-catalog';
import {
    AnalyzeRepositoryDto,
    AnalyzeRepositoryResponseDto,
    AnalyzeForLinkingResponseDto,
    ImportWorkDto,
    ImportWorkResponseDto,
    GetUserRepositoriesDto,
    GetUserRepositoriesResponseDto,
} from '@ever-works/agent/dto';
import {
    SwitchWebsiteTemplateResponseDto,
    UpdateWebsiteRepositoryResponseDto,
} from '@ever-works/agent/generators';
import {
    getDefaultWebsiteTemplateId,
    getWebsiteTemplateIdWithoutSavedDefault,
} from '@ever-works/agent/generators';
import { CommunityPrProcessorService } from '@ever-works/agent/community-pr';
import { WorkRepository } from '@ever-works/agent/database';
import { AuthService, CurrentUser, AuthSessionGuard } from '../auth';
import { CaptchaVerifierService } from '../auth/services/captcha-verifier.service';
import { MACHINE_PRINCIPAL_WORK_WRITABLE_FIELDS } from '@ever-works/contracts';
import {
    MACHINE_REFUSED_WORK_DELETE_FIELDS,
    refuseMachinePrincipalAction,
    refuseMachinePrincipalFields,
    refuseMachinePrincipalFieldsOutside,
    truthyFields,
    type MachinePrincipalRequest,
} from '../auth/machine-principal';
import { fleetRunOrganizationPin } from '../auth/fleet-run-scope';
import { ZeroFrictionFunnelService } from '@ever-works/agent/services';
import { ZERO_FRICTION_FUNNEL_EVENTS } from '@ever-works/contracts/telemetry';
import { buildSelectedProviders } from '@ever-works/plugin';
import { GenerateStatusType } from '@ever-works/contracts/api';

/**
 * The wording of the Generate form's provider refusal
 * (`GeneratorFormSchemaService.validateSelectedProviders`), reused by quick-create's upfront
 * gate so the onboarding wizard shows the same message for the same cause.
 */
const QUICK_CREATE_PROVIDER_GATE_MESSAGE = 'One or more selected providers are not available.';

/**
 * Whether a quick-create retry of the same funnel may reuse an earlier Work
 * with this generation status: one whose generation never started (no status)
 * or ended without content being generated (error, cancelled).
 */
function isQuickCreateRetryTarget(status: string | null | undefined): boolean {
    return (
        !status || status === GenerateStatusType.ERROR || status === GenerateStatusType.CANCELLED
    );
}
// EW-P2-4 — validates the works-list `kind` filter.
import { getWorkCapabilities, WORK_KINDS } from '@ever-works/contracts';
import { trustedClientIp } from '../config/trust-proxy';
import { AuthenticatedUser } from '@src/auth/types/auth.types';
import { GenerateWorkDetailDto } from './dto/generate-detail.dto';
import { MarketplaceInstallClaimService } from './marketplace-install-claim.service';
import { GenerateManualComparisonDto } from './dto/generate-manual-comparison.dto';
import { CACHE_MANAGER, Cache, CacheEntryRepository } from '@ever-works/agent/cache';
import { UpdateWorkScheduleDto, UpdateSourceValidationDto } from '@ever-works/agent/dto';
import { WorkScheduleStatus } from '@ever-works/agent/entities';
import { SubscriptionService } from '@ever-works/agent/subscriptions';
import { ActivityLogService, workDeletedActivity } from '@ever-works/agent/activity-log';
import { ActivityActionType, ActivityStatus } from '@ever-works/agent/entities';
import type { User } from '@ever-works/agent/entities';
import {
    WORK_CACHE_TTL_MS,
    getWorkCategoriesTagsCacheKey,
    getWorkConfigCacheKey,
    getWorkCountCacheKey,
    getWorkItemsCacheKey,
} from './work-cache.constants';

/**
 * Body shape for `POST /api/works/:id/import-items` (Phase 3 execute).
 * Validated structurally in the handler so we can keep the route DTO-free
 * and accept whatever Phase 2's validate endpoint returned.
 */
interface ExecuteImportRequestBody {
    rows: ImportRowValidation[];
    duplicate_strategy?: ImportDuplicateStrategy;
    default_status?: string;
}

function buildImportActivitySummary(result: ImportResult): string {
    const parts: string[] = [`Imported ${result.created} items`];
    if (result.updated > 0) parts.push(`${result.updated} updated`);
    if (result.skipped > 0) parts.push(`${result.skipped} skipped`);
    if (result.errors.length > 0) parts.push(`${result.errors.length} errors`);
    return parts.join(', ');
}

/**
 * Resolves the per-directory import row cap, clamping to the global
 * `MAX_IMPORT_ROWS_CEILING`. Used by both the validate and execute
 * endpoints so the limit is consistent regardless of where the request
 * enters the system.
 */
function effectiveImportMaxRows(setting: unknown): number {
    const configured = typeof setting === 'number' && setting > 0 ? setting : 500;
    return Math.min(configured, MAX_IMPORT_ROWS_CEILING);
}

/**
 * Parses the `mapping` form-data field on the import-validate endpoint.
 * Accepts either a JSON-encoded object or undefined; returns an empty
 * mapping on any parse error so the service falls back to auto-inference.
 */
function parseMappingField(value: string | undefined): ColumnMapping {
    if (!value) {
        return {};
    }
    try {
        const parsed = JSON.parse(value);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as ColumnMapping;
        }
    } catch {
        // Fall through to empty mapping.
    }
    return {};
}

/**
 * Minimal Express response surface used by file-download endpoints.
 * Mirrors the local style established in `activity-log.controller.ts`.
 */
type DownloadResponse = {
    setHeader(name: string, value: string): void;
    send(body: string | Buffer): void;
};

/**
 * Kinds whose website is generated from a website template (a data repository
 * plus a website repository): the kinds the Create-Work template picker
 * serves. `app` (code it did not generate) and the repo-less kinds are not.
 */
const GENERATED_SITE_WORK_KINDS = WORK_KINDS.filter((kind) => {
    const { repos } = getWorkCapabilities(kind);
    return repos.data && repos.website;
});

@ApiTags('Works')
@ApiBearerAuth('JWT-auth')
@Controller('api')
@UseGuards(AuthSessionGuard)
export class WorksController {
    private readonly logger = new Logger(WorksController.name);

    constructor(
        @Inject(CACHE_MANAGER) private cacheManager: Cache,
        private readonly cacheEntryRepository: CacheEntryRepository,
        private readonly workQueryService: WorkQueryService,
        private readonly workLifecycleService: WorkLifecycleService,
        private readonly workGenerationService: WorkGenerationService,
        private readonly authService: AuthService,
        private readonly workDetailService: WorkDetailService,
        private readonly workScheduleService: WorkScheduleService,
        private readonly workImportService: WorkImportService,
        private readonly repositoryManagementService: RepositoryManagementService,
        private readonly workOwnershipService: WorkOwnershipService,
        private readonly workAdvancedPromptsService: WorkAdvancedPromptsService,
        private readonly workTaxonomyService: WorkTaxonomyService,
        private readonly generatorFormSchemaService: GeneratorFormSchemaService,
        private readonly itemHealthService: ItemHealthService,
        private readonly communityPrProcessorService: CommunityPrProcessorService,
        private readonly comparisonGenerationService: ComparisonGenerationService,
        private readonly workRepository: WorkRepository,
        private readonly sourceValidationService: ItemSourceValidationSchedulerService,
        private readonly subscriptionService: SubscriptionService,
        private readonly activityLogService: ActivityLogService,
        private readonly templateCatalogService: TemplateCatalogService,
        private readonly itemExportService: ItemExportService,
        private readonly itemImportService: ItemImportService,
        private readonly itemImportExecutor: ItemImportExecutorService,
        private readonly platformSyncSecretService: PlatformSyncSecretService,
        private readonly captchaVerifier: CaptchaVerifierService,
        private readonly funnel: ZeroFrictionFunnelService,
        // Appended LAST and optional, so every positional construction keeps its
        // slots: without it a create is exactly what it was.
        @Optional() private readonly installClaims?: MarketplaceInstallClaimService,
        // Appended LAST and optional for the same reason: absent, the refresh route answers 503.
        @Optional() private readonly sourceRefresh?: WorkSourceRepositoryRefreshService,
    ) {}

    private async invalidateWorkCaches(workId: string): Promise<void> {
        await this.cacheEntryRepository.typeormAdapter.deleteUnscopedEntriesLike(workId);
    }

    @Get('works')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'List works',
        description: 'Get all works accessible to the authenticated user',
    })
    @ApiQuery({ name: 'limit', required: false, description: '1 to 1000, default 20' })
    @ApiQuery({ name: 'offset', required: false, description: 'Number of results to skip' })
    @ApiQuery({ name: 'search', required: false, description: 'Search term to filter works' })
    @ApiQuery({
        name: 'kind',
        required: false,
        description:
            'Only Works of this kind (exact persisted kind, e.g. `project`). An unknown kind answers 400.',
    })
    @ApiResponse({ status: 200, description: 'List of works' })
    async getWorks(
        @CurrentUser() auth: AuthenticatedUser,
        @Query('limit') limit?: string,
        @Query('offset') offset?: string,
        @Query('search') search?: string,
        // EW-P2-4 — the works-list kind filter (additive; absent = every kind).
        @Query('kind') kind?: string,
        // Appended LAST so positional callers (specs) keep their meaning.
        @Req() req?: MachinePrincipalRequest,
    ) {
        const kindFilter = kind?.trim().toLowerCase() || undefined;
        if (kindFilter && !(WORK_KINDS as readonly string[]).includes(kindFilter)) {
            throw new BadRequestException(
                `Unknown work kind "${kindFilter}". Known kinds: ${WORK_KINDS.join(', ')}.`,
            );
        }
        const parsedLimit = limit !== undefined ? Number(limit) : undefined;
        const parsedOffset = offset !== undefined ? Number(offset) : undefined;

        const user = await this.authService.getUser(auth.userId);

        // Works-security (run-token scope) — a fleet-run token lists only the
        // Works of the Organization it was minted for (`null` = personal
        // scope). Every other credential lists exactly what it always did.
        const pin = fleetRunOrganizationPin(req);

        return this.workQueryService.getWorks(
            {
                limit: parsedLimit && !isNaN(parsedLimit) ? parsedLimit : undefined,
                offset: parsedOffset && !isNaN(parsedOffset) ? parsedOffset : undefined,
                search: search || undefined,
                kind: kindFilter,
                ...(pin ? { organizationId: pin.organizationId } : {}),
            },
            user,
        );
    }

    @Get('works/stats')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Get work stats',
        description:
            'Get aggregated stats (total works, total items, active websites) for the authenticated user',
    })
    @ApiResponse({ status: 200, description: 'Work stats' })
    async getWorkStats(@CurrentUser() auth: AuthenticatedUser) {
        const user = await this.authService.getUser(auth.userId);
        return this.workQueryService.getStats(user);
    }

    @Get('works/website-templates')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'List website templates',
        description: 'Get the available website templates for work website generation',
    })
    @ApiResponse({ status: 200, description: 'Available website templates' })
    async getWebsiteTemplates(@CurrentUser() auth: AuthenticatedUser) {
        const templateCatalog = await this.templateCatalogService.listTemplatesForUser(
            'website',
            auth.userId,
        );
        const hasExplicitDefault = templateCatalog.templates.some((template) => template.isDefault);
        // The template a NEW Work of each kind builds with when the form names
        // none ("use my default"), as `WebsiteTemplateResolverService
        // .resolveForWork` resolves it: the saved default for every kind, else
        // the kind's own default — `web` for website / landing-page / blog,
        // which is NOT the `isDefault` row (`classic`).
        const savedDefaultTemplateId = templateCatalog.savedDefaultTemplateId ?? null;
        const newWorkTemplateIdByKind = GENERATED_SITE_WORK_KINDS.map(
            (kind) =>
                [
                    kind,
                    savedDefaultTemplateId ?? getWebsiteTemplateIdWithoutSavedDefault(kind),
                ] as const,
        );

        return {
            status: 'success',
            templates: templateCatalog.templates.map((template) => ({
                id: template.id,
                name: template.name,
                description: template.description,
                sourceType: template.sourceType,
                originType: template.originType,
                // The repository the template is built from. The Create-Work
                // picker matches a manifest blueprint (`template.repo`) to the
                // catalog row built from the same repository and submits that
                // row's id: a blueprint slug is not a catalog id, and
                // `POST /api/works` refuses one with "Unsupported website
                // template".
                repositoryOwner: template.repositoryOwner,
                repositoryName: template.repositoryName,
                isDefault:
                    template.isDefault ||
                    (!hasExplicitDefault && template.id === getDefaultWebsiteTemplateId()),
                // The kinds whose new Work builds with this template when the
                // Create-Work picker is left alone; the picker highlights it.
                defaultForWorkKinds: newWorkTemplateIdByKind
                    .filter(([, templateId]) => templateId === template.id)
                    .map(([kind]) => kind),
            })),
        };
    }

    @Get('works/check-slug')
    @HttpCode(HttpStatus.OK)
    // Live slug-availability check for the create-Work form (GitHub-style
    // "repository name" check). Throttled because the form fires it on a
    // debounced keystroke; the per-IP envelope is generous enough for normal
    // typing but caps abuse. Declared BEFORE `GET works/:id` so the static
    // `check-slug` segment isn't swallowed by the `:id` param route.
    @Throttle({ long: { limit: 60, ttl: 60_000 } })
    @ApiOperation({
        summary: 'Check work slug availability',
        description:
            'Checks whether the given slug is free for the authenticated user (Work slugs are unique per user). Returns the normalized slug and, when taken, a free `<slug>-N` suggestion.',
    })
    @ApiQuery({ name: 'slug', type: String, required: true })
    @ApiResponse({ status: 200, description: 'Slug availability result' })
    @ApiResponse({ status: 400, description: 'Missing slug query parameter' })
    async checkWorkSlug(
        @CurrentUser() auth: AuthenticatedUser,
        @Query('slug') slug?: string,
    ): Promise<{ available: boolean; slug: string; suggestion?: string }> {
        if (!slug || slug.trim().length === 0) {
            throw new BadRequestException('Missing required `slug` query parameter');
        }
        const user = await this.authService.getUser(auth.userId);
        return this.workQueryService.checkSlugAvailability(slug, user);
    }

    @Post('works')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({ summary: 'Create work', description: 'Create a new work' })
    @ApiResponse({ status: 200, description: 'Work created successfully' })
    @ApiResponse({ status: 400, description: 'Invalid input data' })
    // APW-01 T18 — the two statuses an `app`-kind create adds to this route
    // (plan §4.2, `plan.md:492-619`). Documentation only: every one of these
    // is thrown by `AppWorkCreateService` through
    // `WorkLifecycleService.createWork`, and the body is always
    // `{ status: 'error', code, message, details? }`.
    @ApiResponse({
        status: 409,
        description:
            '`install_organization_mismatch`: the request names a marketplace install of an Ever ' +
            'organization the Organization it is made in is not linked to (only where that hand-off is ' +
            'switched on). Otherwise ' +
            'an App Work create conflicted with something that already exists: `create_in_progress` (the ' +
            'same upstream is being created right now, plan §4.2 step 7), `in_use_by_another_account` (that ' +
            'repository is already another account’s App Work, step 6), `app_work_exists` (+ ' +
            '`details.workId` / `details.workName` when it is the caller’s own, step 8) or ' +
            '`copy_name_unavailable` (every candidate name for the private copy is taken, step 9).',
    })
    @ApiResponse({
        status: 503,
        description:
            'A provider-side problem the caller retries rather than fixes: `rate_limited` (with ' +
            '`details.retryAfter`, plan §4.2 step 6) or `target_owner_unavailable` (the fork request could ' +
            'not be completed, step 9).',
    })
    async createWork(@CurrentUser() auth: AuthenticatedUser, @Body() createWorkDto: CreateWorkDto) {
        const user = await this.authService.getUser(auth.userId);
        // A marketplace install named in the request is a claim. It is read only
        // where `MarketplaceInstallClaimService` says so (switched off by default);
        // otherwise it is ignored and the create is called exactly as before.
        const vouched = await this.installClaims?.forSessionCreate(createWorkDto);
        return vouched
            ? this.workLifecycleService.createWork(createWorkDto, user, vouched)
            : this.workLifecycleService.createWork(createWorkDto, user);
    }

    @Post('works/quick-create')
    @HttpCode(HttpStatus.ACCEPTED)
    // EW-617 G4: one-call combined create-Work + start-generation for the
    // wizard's "Generate now" button. Throttled because each call kicks off
    // an AI pipeline + repo provisioning — same per-IP envelope as the
    // existing /works/:id/generate path.
    @Throttle({ long: { limit: 10, ttl: 60_000 } })
    @ApiOperation({
        summary: 'Quick-create + generate a work',
        description:
            'Creates a Work using onboarding defaults and immediately kicks off AI item generation in a single request. Returns the new work id + generation history id; the client polls /works/:id/generation-history for status.',
    })
    @ApiResponse({ status: 202, description: 'Work created and generation started' })
    @ApiResponse({ status: 400, description: 'Invalid input data' })
    @ApiResponse({ status: 409, description: 'Slug already taken' })
    async quickCreateWork(
        @CurrentUser() auth: AuthenticatedUser,
        @Body() dto: QuickCreateWorkDto,
        @Req() req?: { ip?: string; headers?: Record<string, string | string[] | undefined> },
    ): Promise<{
        status: 'pending';
        work: { id: string; slug: string; name: string };
        generation: { historyId: string; message: string };
    }> {
        // EW-617 G7: captcha gate. No-ops in dev when CAPTCHA_PROVIDER is unset.
        if (this.captchaVerifier.isEnabled()) {
            const ipAddress = trustedClientIp(req ?? {});
            const result = await this.captchaVerifier.verify({
                token: dto.captchaToken,
                remoteIp: ipAddress,
            });
            if (!result.success) {
                throw new BadRequestException('captcha verification failed');
            }
        }

        const user = await this.authService.getUser(auth.userId);

        // 0a. Refuse BEFORE anything is created when the pipeline's REQUIRED providers
        //     have no usable keys (no Work, no managed repository, no activity row, no
        //     funnel step). Checked at user scope on the same form selection the run uses;
        //     platform-level keys (environment values) count, so the home-page prompt on a
        //     configured install passes. A keyless install gets the Generate form's provider
        //     envelope naming each missing provider, instead of a run that fails later
        //     without saying what is missing.
        const gateSelection = await this.resolveGenerateFormProviders(undefined, user.id);
        if (gateSelection) {
            await this.assertQuickCreateRequiredProviders(gateSelection.providers, user.id);
        }

        // 0b. A retry of the same funnel — another "Generate now" click after a
        //    start was refused or a run failed — reuses the Work that funnel
        //    already created. Every click sends a fresh slug, so creating again
        //    left one more Work AND one more managed repository behind per
        //    click, and after three the visitor hit the Ever Works Deploy quota
        //    (3 active Works) and could not go on. Reused: a Work whose
        //    generation never started (a refused start sets no status) or
        //    ended in error / was cancelled. Not reused: one generating now or
        //    already generated — a new Work is a new request.
        const earlier = dto.correlationId
            ? await this.workRepository.findLatestByUserAndCorrelationId(user.id, dto.correlationId)
            : null;
        let work: { id: string; slug: string; name: string };
        if (earlier && isQuickCreateRetryTarget(earlier.generateStatus?.status)) {
            work = earlier;
        } else {
            work = await this.createQuickCreateWork(dto, user);
        }

        // 2. Kick off generation async — the standard generation pipeline
        //    handles persistence + dispatch.  awaitCompletion=false means
        //    we return immediately with the historyId for status polling.
        //
        // TODO(EW-617 G8): the downstream generation flow eventually calls
        // `DeployService.deploy(workId, userId, options)` from a different
        // entry point (deploy.controller / workflow listener). Threading the
        // correlationId through `workGenerationService.generateItems` and on
        // into deploy options is non-trivial and out of scope for this PR.
        // For now, DEPLOY_STARTED is only emitted when callers explicitly
        // pass `options.correlationId`. The DEPLOY_READY poller still emits
        // with `work.lastDeployCorrelationId`, which we persisted above.
        const generatorDto = Object.assign(new CreateItemsGeneratorDto(), {
            name: dto.name,
            prompt: dto.prompt,
            ...(dto.model ? { model: dto.model } : {}),
        });
        const selection = await this.resolveGenerateFormProviders(work.id, user.id);
        if (selection) {
            generatorDto.providers = selection.providers;
            generatorDto.pluginConfig = selection.pluginConfig;
        }
        const generation = await this.workGenerationService.generateItems(
            work.id,
            generatorDto,
            user,
            false,
        );

        return {
            status: 'pending',
            work: { id: work.id, slug: work.slug, name: work.name },
            generation: {
                historyId: generation.historyId ?? '',
                message: generation.message ?? 'Generation started',
            },
        };
    }

    /**
     * 1. Create the Work via the existing pipeline. Provider defaults
     *    (storage/deploy/git) are resolved from the user's onboardingState
     *    inside createWork — no special handling here.
     *
     * EW-617 G8: thread the funnel correlationId all the way through so
     * `WorkLifecycleService.createWork` emits the REPOS_PUSHED event with the
     * same id and persists it on `work.lastDeployCorrelationId` for the async
     * DEPLOY_READY poller (and for a retry of the same funnel to find it).
     */
    private async createQuickCreateWork(
        dto: QuickCreateWorkDto,
        user: User,
    ): Promise<{ id: string; slug: string; name: string }> {
        const createDto: CreateWorkDto = Object.assign(new CreateWorkDto(), {
            slug: dto.slug,
            name: dto.name,
            description: dto.description,
            owner: dto.owner,
            organization: dto.organization ?? false,
            gitProvider: dto.gitProvider ?? 'github',
            deployProvider: dto.deployProvider,
            storageProvider: dto.storageProvider,
            websiteTemplateId: dto.websiteTemplateId,
            // Work-kind choice → kind-aware default website template
            // (already normalized/whitelisted by the QuickCreateWorkDto
            // transform; createWork re-normalizes defensively).
            kind: dto.kind,
            readmeConfig: dto.readmeConfig,
            correlationId: dto.correlationId,
        });
        const created = await this.workLifecycleService.createWork(createDto, user);
        if (!created || created.status !== 'success' || !created.work) {
            throw new BadRequestException('Failed to create work');
        }
        const work = created.work;

        this.activityLogService
            .log({
                userId: user.id,
                workId: work.id,
                actionType: ActivityActionType.WORK_CREATED,
                action: 'work.quick_create',
                status: ActivityStatus.COMPLETED,
                summary: `Quick-create kicked off generation for ${work.slug}`,
            })
            .catch(() => {});

        // EW-617 G8 — funnel step 4: work created (via quick-create).
        if (dto.correlationId) {
            this.funnel.emit({
                event: ZERO_FRICTION_FUNNEL_EVENTS.WORK_CREATED,
                funnelStep: 4,
                timestamp: new Date().toISOString(),
                correlationId: dto.correlationId,
                userId: user.id,
                workId: work.id,
                workSlug: work.slug,
                viaQuickCreate: true,
            });
        }

        return work;
    }

    /**
     * The provider selection the Generate form and the chat tool send for this
     * Work: `buildSelectedProviders` over its generator form schema — the
     * resolved default pipeline (the user's enforced one first, as the form
     * pre-selects it) plus each category's default — and the schema's default
     * values as `pluginConfig`.
     *
     * Quick-create used to send no `providers` at all. Then
     * `GeneratorFormSchemaService.validateSelectedProviders` demands that the
     * default provider of EVERY category be configured, so one empty optional
     * platform key (production's `PLUGIN_TAVILY_API_KEY`) refused every
     * quick-create with "Default provider \"Tavily\" is not configured" — after
     * the Work and its managed repository had been created. With a pipeline
     * selected, only the pipeline is validated, exactly as for a Work started
     * from the form.
     *
     * `null` (start with the defaults, as before) when the schema cannot be
     * read: a missing selection must not stop a start that may still succeed.
     */
    private async resolveGenerateFormProviders(
        workId: string | undefined,
        userId: string,
    ): Promise<{
        providers: CreateItemsGeneratorDto['providers'];
        pluginConfig: CreateItemsGeneratorDto['pluginConfig'];
    } | null> {
        try {
            // Without a Work (the quick-create gate runs before one exists) the schema is
            // resolved at user scope.
            const schema = await this.generatorFormSchemaService.getFormSchema(
                undefined,
                workId ? { workId, userId } : { userId },
            );
            const providers = buildSelectedProviders(
                schema.enforcedPipelineId ? { pipeline: schema.enforcedPipelineId } : {},
                schema,
            );
            return {
                providers: providers as CreateItemsGeneratorDto['providers'],
                pluginConfig: schema.defaultValues,
            };
        } catch (error) {
            this.logger.warn(
                `quick-create: the generator form schema of ${workId ? `work ${workId}` : `user ${userId}`} could not be read; ` +
                    `starting its generation with the default providers: ${
                        error instanceof Error ? error.message : String(error)
                    }`,
            );
            return null;
        }
    }

    /**
     * Quick-create's upfront gate: the providers the selected pipeline REQUIRES must be
     * usable for this user (`GeneratorFormSchemaService.validateRequiredProvidersForPipeline`,
     * the rule works-config imports apply). A refusal is answered with the same envelope the
     * Generate form gets for an unavailable provider (`message` + `providerErrors`), so the
     * onboarding wizard names each missing provider. Anything other than that refusal is
     * rethrown as it is.
     */
    private async assertQuickCreateRequiredProviders(
        providers: CreateItemsGeneratorDto['providers'],
        userId: string,
    ): Promise<void> {
        try {
            await this.generatorFormSchemaService.validateRequiredProvidersForPipeline(
                providers?.pipeline,
                providers,
                { userId },
            );
        } catch (error) {
            if (!(error instanceof BadRequestException)) {
                throw error;
            }
            const refused = error.getResponse() as { providerErrors?: Record<string, string> };
            throw new BadRequestException({
                message: QUICK_CREATE_PROVIDER_GATE_MESSAGE,
                providerErrors: refused?.providerErrors ?? {},
            });
        }
    }

    @Get('works/:id')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({ summary: 'Get work', description: 'Get a specific work by ID' })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 200, description: 'Work details' })
    @ApiResponse({ status: 404, description: 'Work not found' })
    async getWork(@CurrentUser() auth: AuthenticatedUser, @Param('id') id: string) {
        const user = await this.authService.getUser(auth.userId);
        return this.workQueryService.getWork(id, user);
    }

    @Put('works/:id')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Update work',
        description: 'Update work settings and configuration',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 200, description: 'Work updated successfully' })
    async updateWork(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() updateWorkDto: UpdateWorkDto,
        // Appended LAST so positional callers (specs) keep their meaning.
        @Req() req?: MachinePrincipalRequest,
    ) {
        // Works-security lane 3a — an ALLOWLIST: a fleet-run token (the model
        // on the owner's PC) or an integration key may change only the Work's
        // descriptive text (`MACHINE_PRINCIPAL_WORK_WRITABLE_FIELDS`). Every
        // other setting decides what the platform later does without a person
        // — the merge gate (a Work-level policy overrides every broader scope),
        // the commands a node runs, task-branch routing, community-PR
        // processing, ownership, template, deploy target, committer identity —
        // and a field added later is refused until it is listed.
        refuseMachinePrincipalFieldsOutside(
            auth,
            req,
            updateWorkDto as unknown as Record<string, unknown>,
            MACHINE_PRINCIPAL_WORK_WRITABLE_FIELDS,
            'a Work',
            "only a Work's name and description are open to automated credentials; a person changes its settings in the app.",
        );
        const user = await this.authService.getUser(auth.userId);
        const result = await this.workLifecycleService.updateWork(id, updateWorkDto, user);
        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.WORK_UPDATED,
                action: 'work.updated',
                status: ActivityStatus.COMPLETED,
                summary: `Updated work settings`,
            })
            .catch(() => {});
        return result;
    }

    // PATCH is a thin alias for PUT so REST consumers that prefer partial-
    // update semantics (e.g. concurrent-update-conflict.spec.ts) hit the
    // same handler. Stacking @Patch + @Put on the same method registers
    // only one route in NestJS, so split into a separate handler.
    @Patch('works/:id')
    @HttpCode(HttpStatus.OK)
    async patchWork(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() updateWorkDto: UpdateWorkDto,
        @Req() req?: MachinePrincipalRequest,
    ) {
        return this.updateWork(auth, id, updateWorkDto, req);
    }

    @Post('works/:id/source/refresh')
    @HttpCode(HttpStatus.OK)
    // Each call is one GitHub read made with the Work OWNER's credential, and an editor can
    // trigger it: capped so a loop cannot spend the owner's GitHub rate limit.
    @Throttle({ long: { limit: 10, ttl: 60_000 } })
    @ApiOperation({
        summary: 'Follow a moved repository',
        description:
            "Asks GitHub whether the Work's linked repository was transferred or renamed and, when it answers a different name for the same repository id, points the Work (its source URL, owner, repo and every related repository that named the old one) at the new name. The new name is read from GitHub only: a request body that names a target is refused. Owner / editor only.",
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({
        status: 200,
        description: '`{ outcome: "updated" | "unchanged", changed, previous, current }`',
    })
    @ApiResponse({ status: 400, description: 'The body names a repository' })
    @ApiResponse({
        status: 409,
        description:
            'Not a GitHub Work with a linked repository, or GitHub could not confirm a move of the same repository (nothing changed)',
    })
    async refreshWorkSource(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() body?: unknown,
        @Req() req?: MachinePrincipalRequest,
    ) {
        assertNoCallerSuppliedTarget(body);
        // What a Task pushes to is the owner's call; an automated credential does not repoint it.
        refuseMachinePrincipalAction(
            auth,
            req,
            "refresh a Work's repository",
            'a person refreshes it in the app.',
        );
        await this.workOwnershipService.ensureCanEdit(id, auth.userId);
        if (!this.sourceRefresh) {
            throw new ServiceUnavailableException('Repository refresh is not available.');
        }
        const result = await this.sourceRefresh.followMovedRepository(id, {
            trigger: 'manual',
            actorUserId: auth.userId,
        });
        if (result.outcome === 'unsupported' || result.outcome === 'refused') {
            throw new ConflictException({
                status: 'error',
                outcome: result.outcome,
                reason: result.reason,
                previous: result.previous,
                message:
                    result.outcome === 'unsupported'
                        ? 'This Work has no linked GitHub repository to follow.'
                        : 'GitHub could not confirm that this repository moved; the Work was not changed.',
            });
        }
        return {
            status: 'success',
            outcome: result.outcome,
            changed: result.changed,
            previous: result.previous,
            current: result.current,
        };
    }

    @Post('works/:id/activity-sync/rotate-secret')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Rotate the per-Work pull-transport HMAC secret',
        description:
            'Generates a fresh `PLATFORM_SYNC_SECRET` and persists it AES-256-GCM-encrypted on the Work row. The new value only reaches the deployed site at the next deploy — the response includes `redeployRequired: true` so the settings UI can surface that warning. Pull-mode Works only; 409 returned for push/disabled.',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 200, description: 'Secret rotated; redeploy required to propagate' })
    @ApiResponse({ status: 403, description: 'Caller is not a Work owner / manager' })
    @ApiResponse({ status: 409, description: 'Work is not in pull mode' })
    async rotateActivitySyncSecret(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
    ) {
        await this.workOwnershipService.ensureAccess(id, auth.userId);
        const work = await this.workRepository.findById(id);
        if (!work) {
            throw new NotFoundException({ status: 'error', message: 'Work not found' });
        }
        if (work.activitySyncMode !== 'pull') {
            throw new ConflictException({
                error: 'mode-mismatch',
                mode: work.activitySyncMode,
                message: `Activity-sync secret rotation is only supported for pull-mode Works; current mode is "${work.activitySyncMode}".`,
            });
        }
        try {
            await this.platformSyncSecretService.rotate(id);
        } catch (error) {
            // PLATFORM_ENCRYPTION_KEY may be missing or misconfigured in
            // dev/CI environments. Surface as 422 (configuration issue)
            // rather than a raw 500 so the contract stays <500.
            const message =
                error instanceof Error ? error.message : 'Failed to rotate activity-sync secret';
            throw new ConflictException({
                error: 'rotation-unavailable',
                message,
            });
        }
        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.WORK_UPDATED,
                action: 'work.activity_sync.secret_rotated',
                status: ActivityStatus.COMPLETED,
                summary: 'Rotated Activity Feed sync secret (pull transport)',
            })
            .catch(() => {});
        return { status: 'success', redeployRequired: true };
    }

    @Get('works/:id/items')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({ summary: 'Get work items', description: 'Get all items in a work' })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 200, description: 'List of work items' })
    async getWorkItems(@CurrentUser() auth: AuthenticatedUser, @Param('id') id: string) {
        const cacheKey = getWorkItemsCacheKey(id, auth.userId);

        return this.cacheManager.wrap(
            cacheKey,
            async () => {
                const user = await this.authService.getUser(auth.userId);
                return this.workQueryService.workItems(id, user);
            },
            WORK_CACHE_TTL_MS,
        );
    }

    @Get('works/:id/export-items/settings')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Get export-items feature flag',
        description:
            'Returns whether CSV/Excel item export is enabled for this directory. The UI uses this to hide the export button when the feature is off.',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 200, description: 'Export feature flag' })
    async getExportItemsSettings(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
    ): Promise<ExportSettingsResponse> {
        const user = await this.authService.getUser(auth.userId);
        const result = await this.workQueryService.workConfig(id, user);
        return { export_enabled: !!result.config?.settings?.export_enabled };
    }

    @Get('works/:id/export-items')
    @ApiOperation({
        summary: 'Export work items as CSV or Excel',
        description:
            'Downloads all items of a directory as a CSV or XLSX file. Gated by `settings.export_enabled` in the directory config — returns 404 when disabled.',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiQuery({ name: 'format', enum: EXPORT_FORMATS, description: 'csv or xlsx' })
    @ApiResponse({ status: 200, description: 'Item export download' })
    @ApiResponse({ status: 404, description: 'Export is not enabled for this directory' })
    async exportWorkItems(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Query('format') formatParam: string | undefined,
        @Res() res: DownloadResponse,
    ): Promise<void> {
        const format = (formatParam ?? '').toLowerCase();
        if (format !== 'csv' && format !== 'xlsx') {
            throw new BadRequestException({
                status: 'error',
                message: "Query parameter 'format' must be 'csv' or 'xlsx'",
            });
        }
        const user = await this.authService.getUser(auth.userId);
        const configResult = await this.workQueryService.workConfig(id, user);
        if (!configResult.config?.settings?.export_enabled) {
            throw new NotFoundException({
                status: 'error',
                message: 'Item export is not enabled for this directory',
            });
        }
        const itemsResult = await this.workQueryService.workItems(id, user);
        const items = itemsResult.items ?? [];
        const payload = await this.itemExportService.exportItems(items, format as ExportFormat);
        res.setHeader('Content-Type', payload.contentType);
        res.setHeader('Content-Disposition', `attachment; filename="${payload.filename}"`);
        res.send(payload.data);
        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.EXPORT,
                action: 'items.exported',
                status: ActivityStatus.COMPLETED,
                summary: `Exported ${items.length} items as ${format.toUpperCase()}`,
            })
            .catch(() => {});
    }

    @Get('works/:id/import-items/settings')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Get import-items feature flag',
        description:
            'Returns whether CSV/Excel item import is enabled for this directory, plus the per-directory max-rows cap. The UI uses this to hide the import button and to validate file size client-side.',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 200, description: 'Import feature flag + max rows' })
    async getImportItemsSettings(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
    ): Promise<{ import_enabled: boolean; import_max_rows: number }> {
        const user = await this.authService.getUser(auth.userId);
        const result = await this.workQueryService.workConfig(id, user);
        const settings = result.config?.settings;
        return {
            import_enabled: !!settings?.import_enabled,
            import_max_rows: effectiveImportMaxRows(settings?.import_max_rows),
        };
    }

    @Get('works/:id/import-items/sample')
    @ApiOperation({
        summary: 'Download an item import template',
        description:
            'Returns a sample CSV / XLSX template the user can fill in and upload via the import wizard. Same column contract as export.',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiQuery({ name: 'format', enum: EXPORT_FORMATS, description: 'csv or xlsx' })
    @ApiResponse({ status: 200, description: 'Sample template download' })
    @ApiResponse({ status: 404, description: 'Import is not enabled for this directory' })
    async getImportItemsSample(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Query('format') formatParam: string | undefined,
        @Res() res: DownloadResponse,
    ): Promise<void> {
        const format = (formatParam ?? '').toLowerCase();
        if (format !== 'csv' && format !== 'xlsx') {
            throw new BadRequestException({
                status: 'error',
                message: "Query parameter 'format' must be 'csv' or 'xlsx'",
            });
        }
        const user = await this.authService.getUser(auth.userId);
        const configResult = await this.workQueryService.workConfig(id, user);
        if (!configResult.config?.settings?.import_enabled) {
            throw new NotFoundException({
                status: 'error',
                message: 'Item import is not enabled for this directory',
            });
        }
        const payload = await this.itemExportService.generateSample(format as ExportFormat);
        res.setHeader('Content-Type', payload.contentType);
        res.setHeader('Content-Disposition', `attachment; filename="${payload.filename}"`);
        res.send(payload.data);
    }

    @Post('works/:id/import-items/validate')
    @HttpCode(HttpStatus.OK)
    @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024 } }))
    // Validate parses the whole file synchronously; cap at 10/min/IP so a
    // user can't tie up the API by spamming large uploads.
    @Throttle({ long: { limit: 10, ttl: 60_000 } })
    @ApiOperation({
        summary: 'Parse + validate an item import file (dry-run, no writes)',
        description:
            'Accepts a multipart CSV/XLSX upload, parses it, applies the user-supplied column mapping (or auto-infers one), validates each row against the column contract, and detects duplicates against existing items. Performs no writes — Phase 3 will add the execute endpoint.',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 200, description: 'Per-row validation result + summary' })
    @ApiResponse({ status: 404, description: 'Import is not enabled for this directory' })
    @ApiResponse({ status: 413, description: 'File exceeds per-directory row cap' })
    async validateImportItems(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @UploadedFile() file: Express.Multer.File | undefined,
        @Body('mapping') mappingJson: string | undefined,
    ): Promise<ImportValidationResponse> {
        if (!file) {
            throw new BadRequestException({
                status: 'error',
                message: "Multipart field 'file' is required",
            });
        }
        const user = await this.authService.getUser(auth.userId);
        const configResult = await this.workQueryService.workConfig(id, user);
        const settings = configResult.config?.settings;
        if (!settings?.import_enabled) {
            throw new NotFoundException({
                status: 'error',
                message: 'Item import is not enabled for this directory',
            });
        }
        const maxRows = effectiveImportMaxRows(settings.import_max_rows);

        const filename = (file.originalname ?? '').toLowerCase();
        const isXlsx = filename.endsWith('.xlsx') || filename.endsWith('.xls');
        const isCsv = filename.endsWith('.csv') || file.mimetype === 'text/csv';
        if (!isXlsx && !isCsv) {
            throw new BadRequestException({
                status: 'error',
                message: 'File must be .csv, .xls, or .xlsx',
            });
        }

        let parsed;
        try {
            parsed = isXlsx
                ? await this.itemImportService.parseXLSX(file.buffer)
                : this.itemImportService.parseCSV(file.buffer);
        } catch (error) {
            // ExcelJS throws on legacy .xls (BIFF8 binary format), corrupted
            // OOXML containers, and password-protected workbooks; PapaParse
            // throws on non-UTF-8 byte sequences. Surface as a friendly 400
            // rather than the raw 500 the framework would otherwise emit.
            throw new BadRequestException({
                status: 'error',
                code: 'ParseError',
                message: isXlsx
                    ? 'Failed to parse XLSX file. Save it as .xlsx (the legacy .xls binary format and password-protected files are not supported).'
                    : 'Failed to parse CSV file. Make sure it is a well-formed UTF-8 CSV.',
                details: error instanceof Error ? error.message : String(error),
            });
        }

        if (parsed.rows.length > maxRows) {
            throw new BadRequestException({
                status: 'error',
                code: 'RowCountExceeded',
                message: `File has ${parsed.rows.length} rows; the per-directory cap is ${maxRows}`,
            });
        }

        const mapping = parseMappingField(mappingJson);
        const itemsResult = await this.workQueryService.workItems(id, user);
        const existingItems = (itemsResult.items ?? []).map((item) => ({
            slug: item.slug,
            source_url: item.source_url,
        }));

        return this.itemImportService.validateRows(parsed, mapping, existingItems);
    }

    @Post('works/:id/import-items')
    @HttpCode(HttpStatus.OK)
    // Execute clones the data repo, writes N YAMLs, commits + pushes, and
    // (usually) opens a PR. Cap aggressively at 3/min/IP — anyone needing
    // more should split their file.
    @Throttle({ long: { limit: 3, ttl: 60_000 } })
    @ApiOperation({
        summary: 'Execute a validated bulk item import',
        description:
            'Writes the validated rows to the directory data repository under a single commit, then either pushes directly (when `autoapproval` is true) or opens a PR. Honors the per-row `duplicate_strategy` (skip or update).',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 200, description: 'Import result + optional PR details' })
    @ApiResponse({ status: 404, description: 'Import is not enabled for this directory' })
    async executeImportItems(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() body: ExecuteImportRequestBody,
    ): Promise<ExecuteImportResult> {
        // Validate ownership BEFORE body shape: a stranger probing this
        // route with any payload (even a malformed one) must get a
        // 403/404, not a leak of "your body is missing a rows field".
        const user = await this.authService.getUser(auth.userId);
        const configResult = await this.workQueryService.workConfig(id, user);

        if (!Array.isArray(body?.rows)) {
            throw new BadRequestException({
                status: 'error',
                message: 'Body must include a `rows` array',
            });
        }
        const duplicateStrategy: ImportDuplicateStrategy =
            body.duplicate_strategy === 'update' ? 'update' : 'skip';
        const defaultStatus =
            typeof body.default_status === 'string' ? body.default_status : 'pending';

        const settings = configResult.config?.settings;
        if (!settings?.import_enabled) {
            throw new NotFoundException({
                status: 'error',
                message: 'Item import is not enabled for this directory',
            });
        }
        const maxRows = effectiveImportMaxRows(settings.import_max_rows);
        if (body.rows.length > maxRows) {
            throw new BadRequestException({
                status: 'error',
                code: 'RowCountExceeded',
                message: `Submitted ${body.rows.length} rows; the per-directory cap is ${maxRows}`,
            });
        }
        const { work } = await this.workOwnershipService.ensureCanEdit(id, user.id);

        const result = await this.itemImportExecutor.executeImport(work, user, {
            rows: body.rows,
            duplicate_strategy: duplicateStrategy,
            default_status: defaultStatus,
        });

        await this.invalidateWorkCaches(id);
        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.IMPORT,
                action: 'items.imported',
                status: ActivityStatus.COMPLETED,
                summary: buildImportActivitySummary(result),
            })
            .catch(() => {});
        return result;
    }

    @Get('works/:id/config')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Get work config',
        description: 'Get work configuration and metadata',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 200, description: 'Work configuration' })
    async getWorkConfig(@CurrentUser() auth: AuthenticatedUser, @Param('id') id: string) {
        const cacheKey = getWorkConfigCacheKey(id, auth.userId);

        return this.cacheManager.wrap(
            cacheKey,
            async () => {
                const user = await this.authService.getUser(auth.userId);
                return this.workQueryService.workConfig(id, user);
            },
            WORK_CACHE_TTL_MS,
        );
    }

    @Get('works/:id/website-settings')
    @HttpCode(HttpStatus.OK)
    async getWebsiteSettings(@CurrentUser() auth: AuthenticatedUser, @Param('id') id: string) {
        const user = await this.authService.getUser(auth.userId);
        return this.workQueryService.getWebsiteSettings(id, user);
    }

    @Put('works/:id/website-settings')
    @HttpCode(HttpStatus.OK)
    async updateWebsiteSettings(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() dto: UpdateWebsiteSettingsDto,
    ) {
        const user = await this.authService.getUser(auth.userId);
        const result = await this.workQueryService.updateWebsiteSettings(id, user, dto);
        await this.invalidateWorkCaches(id);
        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.WEBSITE_SETTINGS_UPDATED,
                action: 'work.website_settings_updated',
                status: ActivityStatus.COMPLETED,
                summary: `Updated website settings`,
            })
            .catch(() => {});
        return result;
    }

    @Get('works/:id/count')
    @HttpCode(HttpStatus.OK)
    async getWorkStatus(@CurrentUser() auth: AuthenticatedUser, @Param('id') id: string) {
        const cacheKey = getWorkCountCacheKey(id, auth.userId);

        return this.cacheManager.wrap(
            cacheKey,
            async () => {
                const user = await this.authService.getUser(auth.userId);
                return this.workQueryService.workCount(id, user);
            },
            WORK_CACHE_TTL_MS,
        );
    }

    @Get('works/:id/categories-tags')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Get categories and tags',
        description: 'Get categories and tags for a work',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 200, description: 'Categories and tags' })
    async getWorkCategoriesTags(@CurrentUser() auth: AuthenticatedUser, @Param('id') id: string) {
        const cacheKey = getWorkCategoriesTagsCacheKey(id, auth.userId);

        return this.cacheManager.wrap(
            cacheKey,
            async () => {
                const user = await this.authService.getUser(auth.userId);
                return this.workQueryService.workCategoriesTags(id, user);
            },
            WORK_CACHE_TTL_MS,
        );
    }

    @Get('works/:id/history')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Get work history',
        description: 'Get generation and update history for a work',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiQuery({ name: 'limit', required: false, description: 'Maximum number of results' })
    @ApiQuery({ name: 'offset', required: false, description: 'Number of results to skip' })
    @ApiQuery({
        name: 'activityType',
        required: false,
        description:
            'Optional history activity filter (generation, items, comparisons, taxonomy, community_pr)',
    })
    @ApiResponse({ status: 200, description: 'Generation history' })
    async getWorkHistory(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Query('limit') limit?: string,
        @Query('offset') offset?: string,
        @Query('activityType') activityType?: string,
    ) {
        const user = await this.authService.getUser(auth.userId);

        const parsedLimit = limit !== undefined ? Number(limit) : undefined;
        const parsedOffset = offset !== undefined ? Number(offset) : undefined;

        const result = await this.workQueryService.workGenerationHistory(id, user, {
            limit: parsedLimit && !isNaN(parsedLimit) ? parsedLimit : undefined,
            offset: parsedOffset && !isNaN(parsedOffset) ? parsedOffset : undefined,
            activityType,
        });

        return {
            status: 'success',
            ...result,
        };
    }

    @Post('works/generate-details')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Generate work details',
        description: 'AI-generate work name, description, and categories from a prompt',
    })
    @ApiResponse({ status: 200, description: 'Generated work details' })
    async generateWorkDetails(
        @CurrentUser() auth: AuthenticatedUser,
        @Body() generateWorkDetailDto: GenerateWorkDetailDto,
    ) {
        const user = await this.authService.getUser(auth.userId);
        return this.workDetailService.generateWorkDetails(
            generateWorkDetailDto.work_name,
            generateWorkDetailDto.prompt,
            user,
            generateWorkDetailDto.ai_provider,
        );
    }

    @Get('generator-form')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Get global generator form schema',
        description:
            'Get the dynamic form schema for the generator without a specific work context',
    })
    @ApiQuery({ name: 'pipelineId', required: false, description: 'Selected pipeline plugin ID' })
    @ApiResponse({ status: 200, description: 'Generator form schema' })
    async getGlobalGeneratorFormSchema(
        @CurrentUser() auth: AuthenticatedUser,
        @Query('pipelineId') pipelineId?: string,
    ) {
        const user = await this.authService.getUser(auth.userId);

        return this.generatorFormSchemaService.getFormSchema(pipelineId, {
            userId: user.id,
        });
    }

    @Get('works/:id/generator-form')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Get generator form schema',
        description:
            'Get the dynamic form schema for the generator based on the selected pipeline plugin',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiQuery({ name: 'pipelineId', required: false, description: 'Selected pipeline plugin ID' })
    @ApiResponse({ status: 200, description: 'Generator form schema' })
    async getGeneratorFormSchema(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Query('pipelineId') pipelineId?: string,
    ) {
        const user = await this.authService.getUser(auth.userId);
        await this.workOwnershipService.ensureAccess(id, user.id);

        return this.generatorFormSchemaService.getFormSchema(pipelineId, {
            workId: id,
            userId: user.id,
        });
    }

    @Post('works/:id/generate')
    @HttpCode(HttpStatus.ACCEPTED)
    @ApiOperation({
        summary: 'Generate items',
        description: 'Start AI-powered item generation for a work',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 202, description: 'Generation started' })
    async generateItems(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() createItemsGeneratorDto: CreateItemsGeneratorDto,
    ): Promise<ItemsGeneratorResponseDto> {
        const user = await this.authService.getUser(auth.userId);

        // Recorded only once the run really started: a refused start (no
        // provider set up, a run already in progress) used to leave a
        // "Started item generation" entry for a run that never existed.
        const started = await this.workGenerationService.generateItems(
            id,
            createItemsGeneratorDto,
            user,
            false,
        );

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.GENERATION,
                action: 'generation.started',
                status: ActivityStatus.IN_PROGRESS,
                summary: `Started item generation`,
            })
            .catch(() => {});

        return started;
    }

    @Post('works/:id/update')
    @HttpCode(HttpStatus.ACCEPTED)
    @ApiOperation({
        summary: 'Update items',
        description: 'Update existing items in a work using AI',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 202, description: 'Update started' })
    async updateItemsGenerator(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() updateItemsGeneratorDto: UpdateItemsGeneratorDto,
    ): Promise<ItemsGeneratorResponseDto> {
        const user = await this.authService.getUser(auth.userId);

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.GENERATION,
                action: 'generation.update_started',
                status: ActivityStatus.IN_PROGRESS,
                summary: `Started item update`,
            })
            .catch(() => {});

        return this.workGenerationService.updateItemsGenerator({
            workId: id,
            updateDto: updateItemsGeneratorDto,
            user,
            awaitCompletion: false,
        });
    }

    @Post('works/:id/cancel-generation')
    @HttpCode(HttpStatus.ACCEPTED)
    @ApiOperation({
        summary: 'Cancel generation',
        description: 'Request cancellation of the active generation for a work',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 202, description: 'Generation cancellation requested' })
    async cancelGeneration(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
    ): Promise<CancelGenerationResponseDto> {
        const user = await this.authService.getUser(auth.userId);
        return this.workGenerationService.cancelGeneration(id, user);
    }

    @Get('works/:id/schedule')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Get schedule',
        description: 'Get scheduled update configuration for a work',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 200, description: 'Schedule configuration' })
    async getWorkSchedule(@CurrentUser() auth: AuthenticatedUser, @Param('id') id: string) {
        const user = await this.authService.getUser(auth.userId);
        const result = await this.workScheduleService.getSchedule(id, user);

        return {
            status: 'success',
            ...result,
        };
    }

    @Put('works/:id/schedule')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Update schedule',
        description:
            'Update scheduled update configuration (cadence, enable/disable, billing mode)',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 200, description: 'Schedule updated' })
    async updateWorkSchedule(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() updateScheduleDto: UpdateWorkScheduleDto,
    ) {
        const user = await this.authService.getUser(auth.userId);
        const schedule = await this.workScheduleService.updateSchedule(id, updateScheduleDto, user);

        if (updateScheduleDto.runImmediately && schedule.status === WorkScheduleStatus.ACTIVE) {
            const scheduleEntity = await this.workScheduleService.getScheduleEntity(id, user);
            void this.workGenerationService.runScheduledUpdate(scheduleEntity).catch((error) => {
                this.logger.error(
                    `Failed to start immediate scheduled update for work ${id}`,
                    error instanceof Error ? error.stack : String(error),
                );
            });
        }

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.SCHEDULE_UPDATED,
                action: 'schedule.updated',
                status: ActivityStatus.COMPLETED,
                summary: `Updated schedule`,
            })
            .catch(() => {});

        return {
            status: 'success',
            schedule,
        };
    }

    @Delete('works/:id/schedule')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Cancel schedule',
        description: 'Cancel and remove scheduled updates for a work',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 200, description: 'Schedule cancelled' })
    async cancelWorkSchedule(@CurrentUser() auth: AuthenticatedUser, @Param('id') id: string) {
        const user = await this.authService.getUser(auth.userId);
        const schedule = await this.workScheduleService.cancelSchedule(id, user);

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.SCHEDULE_DELETED,
                action: 'schedule.deleted',
                status: ActivityStatus.COMPLETED,
                summary: `Deleted schedule`,
            })
            .catch(() => {});

        return {
            status: 'success',
            schedule,
        };
    }

    @Post('works/:id/schedule/run')
    @HttpCode(HttpStatus.ACCEPTED)
    @ApiOperation({
        summary: 'Run scheduled update',
        description: 'Manually trigger a scheduled update now',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 202, description: 'Scheduled update triggered' })
    @ApiResponse({ status: 400, description: 'Schedule must be active to run' })
    async runScheduledUpdate(@CurrentUser() auth: AuthenticatedUser, @Param('id') id: string) {
        const user = await this.authService.getUser(auth.userId);
        const schedule = await this.workScheduleService.getScheduleEntity(id, user);

        if (schedule.status !== WorkScheduleStatus.ACTIVE) {
            throw new BadRequestException({
                status: 'error',
                message: 'Schedule must be active to run',
            });
        }

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.SCHEDULE_EXECUTED,
                action: 'schedule.executed',
                status: ActivityStatus.COMPLETED,
                summary: `Triggered scheduled update`,
            })
            .catch(() => {});

        void this.workGenerationService.runScheduledUpdate(schedule).catch((error) => {
            this.logger.error(
                `Failed to run scheduled update for work ${id}`,
                error instanceof Error ? error.stack : String(error),
            );
        });

        return {
            status: 'pending',
            slug: schedule.work?.slug ?? id,
            message: 'Scheduled update started',
        };
    }

    @Post('works/:id/submit-item')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({ summary: 'Submit item', description: 'Add a single item to a work' })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 200, description: 'Item submitted successfully' })
    async submitItem(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() submitItemDto: SubmitItemDto,
    ): Promise<SubmitItemResponseDto> {
        const user = await this.authService.getUser(auth.userId);
        const result = await this.workGenerationService.submitItem(id, submitItemDto, user);
        await this.invalidateWorkCaches(id);
        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.ITEM_ADDED,
                action: 'item.submitted',
                status: ActivityStatus.COMPLETED,
                summary: `Added item: ${submitItemDto.name || 'New item'}`,
            })
            .catch(() => {});
        return result;
    }

    @Post('works/:id/remove-item')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({ summary: 'Remove item', description: 'Remove an item from a work' })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 200, description: 'Item removed successfully' })
    async removeItem(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() removeItemDto: RemoveItemDto,
    ): Promise<RemoveItemResponseDto> {
        const user = await this.authService.getUser(auth.userId);
        const result = await this.workGenerationService.removeItem(id, removeItemDto, user);
        await this.invalidateWorkCaches(id);
        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.ITEM_REMOVED,
                action: 'item.removed',
                status: ActivityStatus.COMPLETED,
                summary: `Removed item`,
            })
            .catch(() => {});
        return result;
    }

    @Post('works/:id/update-item')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Update item',
        description: 'Update item metadata (featured status, display order)',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 200, description: 'Item updated successfully' })
    async updateItemMetadata(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() updateItemDto: UpdateItemDto,
    ) {
        const user = await this.authService.getUser(auth.userId);
        const result = await this.workGenerationService.updateItemMetadata(id, updateItemDto, user);
        await this.invalidateWorkCaches(id);

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.ITEM_UPDATED,
                action: 'item.updated',
                status: ActivityStatus.COMPLETED,
                summary: `Updated item metadata`,
                details: {
                    itemSlug: updateItemDto.item_slug,
                    featured: updateItemDto.featured,
                    order: updateItemDto.order,
                },
            })
            .catch(() => {});

        return result;
    }

    @Post('works/:id/check-item-health')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Check item health',
        description: 'Run a source URL health check for a single item and persist the result',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 200, description: 'Item health checked successfully' })
    async checkItemHealth(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() checkItemHealthDto: CheckItemHealthDto,
    ): Promise<CheckItemHealthResponseDto> {
        const user = await this.authService.getUser(auth.userId);
        const result = await this.itemHealthService.checkItem(
            id,
            checkItemHealthDto.item_slug,
            user,
        );
        await this.invalidateWorkCaches(id);

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.ITEM_UPDATED,
                action: 'item.source_rechecked',
                status: ActivityStatus.COMPLETED,
                summary: `Re-checked item source: ${result.item_name || checkItemHealthDto.item_slug}`,
                details: {
                    itemSlug: result.item_slug,
                    itemName: result.item_name,
                    health: result.health,
                    message: result.message,
                },
            })
            .catch(() => {});

        return result;
    }

    @Get('works/:id/source-validation')
    @ApiOperation({ summary: 'Get source validation settings' })
    @ApiParam({ name: 'id', description: 'Work ID' })
    async getSourceValidationSettings(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
    ): Promise<SourceValidationSettingsDto> {
        const user = await this.authService.getUser(auth.userId);
        await this.workOwnershipService.ensureAccess(id, user.id);
        const allowances = await this.subscriptionService.getCadenceAllowances(user);
        return this.sourceValidationService.getSettings(id, allowances);
    }

    @Put('works/:id/source-validation')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({ summary: 'Update source validation settings' })
    @ApiParam({ name: 'id', description: 'Work ID' })
    async updateSourceValidationSettings(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() dto: UpdateSourceValidationDto,
    ): Promise<SourceValidationSettingsDto> {
        const user = await this.authService.getUser(auth.userId);
        await this.workOwnershipService.ensureCanEdit(id, user.id);
        const allowances = await this.subscriptionService.getCadenceAllowances(user);
        const result = await this.sourceValidationService.updateSettings(id, dto, allowances);

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.SETTINGS_UPDATED,
                action: 'work.source_validation_updated',
                status: ActivityStatus.COMPLETED,
                summary: `Updated source validation settings`,
                details: {
                    cadence: dto.cadence,
                    enabled: dto.enabled,
                },
            })
            .catch(() => {});

        return result;
    }

    @Post('extract-item-details')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Extract item details',
        description: 'Extract item details from a URL using AI',
    })
    @ApiResponse({ status: 200, description: 'Extracted item details' })
    async extractItemDetails(
        @CurrentUser() auth: AuthenticatedUser,
        @Body() extractItemDetailsDto: ExtractItemDetailsDto,
    ): Promise<ExtractItemDetailsResponseDto> {
        const user = await this.authService.getUser(auth.userId);
        return this.workGenerationService.extractItemDetails(extractItemDetailsDto, user);
    }

    // ============================================
    // Bulk Image Capture Endpoints
    // ============================================

    @Post('works/:id/bulk-capture-images')
    @HttpCode(HttpStatus.OK)
    async bulkCaptureImages(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() dto: BulkCaptureImagesDto,
    ): Promise<BulkCaptureImagesResponseDto> {
        const user = await this.authService.getUser(auth.userId);

        const result = await this.workGenerationService.bulkCaptureImages(id, dto, user);

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.ITEM_UPDATED,
                action: 'items.images_captured',
                status: ActivityStatus.COMPLETED,
                summary: `Captured item images`,
            })
            .catch(() => {});

        return result;
    }

    @Put('works/:id/domain-type')
    @HttpCode(HttpStatus.OK)
    async updateDomainType(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() dto: { domainType: string; manuallySet?: boolean },
    ) {
        const user = await this.authService.getUser(auth.userId);

        return this.workGenerationService.updateDomainType(
            id,
            dto.domainType,
            user,
            dto.manuallySet ?? true,
        );
    }

    @Post('works/:id/regenerate-markdown')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Regenerate markdown',
        description: 'Regenerate markdown files for all items in a work',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 200, description: 'Markdown regenerated' })
    async regenerateMarkdown(@CurrentUser() auth: AuthenticatedUser, @Param('id') id: string) {
        const user = await this.authService.getUser(auth.userId);

        const result = await this.workGenerationService.regenerateMarkdown(id, user);

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.SETTINGS_UPDATED,
                action: 'work.markdown_regenerated',
                status: ActivityStatus.COMPLETED,
                summary: `Regenerated markdown`,
            })
            .catch(() => {});

        return result;
    }

    @Post('works/:id/update-readme')
    @HttpCode(HttpStatus.OK)
    async updateReadme(@CurrentUser() auth: AuthenticatedUser, @Param('id') id: string) {
        const user = await this.authService.getUser(auth.userId);

        const result = await this.workGenerationService.updateReadme(id, user);

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.SETTINGS_UPDATED,
                action: 'work.readme_updated',
                status: ActivityStatus.COMPLETED,
                summary: `Updated README`,
            })
            .catch(() => {});

        return result;
    }

    @Post('works/:id/update-website')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Update website',
        description: 'Trigger a website rebuild and update',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 200, description: 'Website update triggered' })
    async updateWebsiteRepository(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
    ): Promise<UpdateWebsiteRepositoryResponseDto> {
        const user = await this.authService.getUser(auth.userId);

        const result = await this.workGenerationService.updateWebsiteRepository(id, user);

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.WEBSITE_SETTINGS_UPDATED,
                action: 'work.website_updated',
                status: ActivityStatus.COMPLETED,
                summary: `Updated website repository`,
            })
            .catch(() => {});

        return result;
    }

    @Post('works/:id/switch-website-template')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Switch website template',
        description:
            'Update the selected website template and apply it to the existing website repository when it already exists',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 200, description: 'Website template switched' })
    async switchWebsiteTemplate(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() body: { websiteTemplateId: string | null },
    ): Promise<SwitchWebsiteTemplateResponseDto> {
        const user = await this.authService.getUser(auth.userId);

        const result = await this.workLifecycleService.switchWebsiteTemplate(
            id,
            body.websiteTemplateId,
            user,
        );

        const summaryByMode = {
            no_change: result.message,
            saved_for_initialization: `Saved website template change from ${result.previousWebsiteTemplateId} to ${result.websiteTemplateId} for first website creation`,
            repository_reset: `Switched website template from ${result.previousWebsiteTemplateId} to ${result.websiteTemplateId} and reset the existing website repository`,
            repository_recreated: `Switched website template from ${result.previousWebsiteTemplateId} to ${result.websiteTemplateId} and recreated the website repository`,
        } as const;

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.WEBSITE_SETTINGS_UPDATED,
                action: 'work.website_template_switched',
                status: ActivityStatus.COMPLETED,
                summary: summaryByMode[result.switchMode],
                details: {
                    previousWebsiteTemplateId: result.previousWebsiteTemplateId,
                    websiteTemplateId: result.websiteTemplateId,
                    switchMode: result.switchMode,
                    repositoryRecreated: result.repositoryRecreated,
                    repository: result.repository,
                },
            })
            .catch(() => {});

        return result;
    }

    @Post('works/:id/delete')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Delete work',
        description: 'Delete a work and optionally its repositories',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 200, description: 'Work deleted' })
    async deleteWork(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() deleteWorkDto: DeleteWorkDto,
        // Appended LAST so positional callers (specs) keep their meaning.
        @Req() req?: MachinePrincipalRequest,
    ): Promise<DeleteWorkResponseDto> {
        // Works-security lane 3a — deleting the owner's GitHub repositories
        // (or an App Work's stored data) is irreversible and never a machine
        // principal's call. Only a flag set to TRUE asks for it: the DTO
        // defaults every flag to `false`.
        refuseMachinePrincipalFields(
            auth,
            req,
            truthyFields(
                deleteWorkDto as unknown as Record<string, unknown>,
                MACHINE_REFUSED_WORK_DELETE_FIELDS,
            ),
            MACHINE_REFUSED_WORK_DELETE_FIELDS,
            'a Work delete',
            "deleting repositories or stored data is a person's decision; the Work itself can still be deleted without them.",
        );
        const user = await this.authService.getUser(auth.userId);
        const result = await this.workLifecycleService.deleteWork(id, deleteWorkDto, user);

        // ACC-NEG-07 — "Activity records the deletion and names what was kept". The record,
        // and why it names the Work as `workId` only while its row remains (the foreign key),
        // is `workDeletedActivity` — shared with the internal CLI (C-13). The END of an App
        // Work's removal is a different record: APW-06's `AppRuntimeDeletionService` writes
        // `app.deploy.removed` (`reason: 'app_work_deleted'`, `kept[]`, APW-06 plan §9.4)
        // before it calls `completeAppWorkDeletion`, which itself logs nothing.
        this.activityLogService.log(workDeletedActivity(auth.userId, id, result)).catch(() => {});
        return result;
    }

    @Post('works/:id/sync-data')
    @HttpCode(HttpStatus.OK)
    async syncWorkData(@CurrentUser() auth: AuthenticatedUser, @Param('id') id: string) {
        const user = await this.authService.getUser(auth.userId);

        const result = await this.workLifecycleService.syncFromDataRepository(id, user);

        // Every page mount of a website/directory Work calls this, and a kind
        // without a data repository (App Work) always gets the no-op answer. A
        // sync that changed nothing (`updated: []` — "Work already up to date."
        // or "Nothing to sync") invalidates nothing and records nothing: it
        // used to write a "Synced work data" activity row per page view.
        // The sync the page runs when a generation finishes is such a no-op
        // too (the generator has already written `itemsCount`); the caches are
        // cleared for that case by `WorkCleanupService.clearWorkCache`, the
        // `WorkGenerationCompletedEvent` listener, which every generation path
        // fires — in-process, and from Trigger.dev over the worker's RPC
        // `WorkOperationsService.emitGenerationCompleted`.
        if (result.updated.length === 0) {
            return result;
        }

        await this.invalidateWorkCaches(id);

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.WORK_UPDATED,
                action: 'work.synced_from_data_repo',
                status: ActivityStatus.COMPLETED,
                summary: `Synced work data`,
                details: {
                    syncStatus: result.status,
                    updatedFields: result.updated,
                    message: result.message,
                },
            })
            .catch(() => {});

        return result;
    }

    // ============================================
    // Repository Visibility Endpoints
    // ============================================

    @Get('works/:id/repositories/visibility')
    @HttpCode(HttpStatus.OK)
    async getRepositoryVisibility(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
    ): Promise<RepositoryStatus[]> {
        const user = await this.authService.getUser(auth.userId);
        const { work } = await this.workOwnershipService.ensureAccess(id, user.id);

        return this.repositoryManagementService.getRepositoriesStatus(work, user);
    }

    @Put('works/:id/repositories/visibility')
    @HttpCode(HttpStatus.OK)
    async updateRepositoryVisibility(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() body: { repoType: RepositoryType; isPrivate: boolean },
    ): Promise<RepositoryStatus> {
        const user = await this.authService.getUser(auth.userId);
        const { work } = await this.workOwnershipService.ensureAccess(id, user.id);

        return this.repositoryManagementService.updateRepositoryVisibility(
            work,
            user,
            body.repoType,
            body.isPrivate,
        );
    }

    // ============================================
    // Advanced Prompts Endpoints
    // ============================================

    @Get('works/:id/advanced-prompts')
    @HttpCode(HttpStatus.OK)
    async getAdvancedPrompts(@CurrentUser() auth: AuthenticatedUser, @Param('id') id: string) {
        return this.workAdvancedPromptsService.getAdvancedPrompts(id, auth.userId);
    }

    @Put('works/:id/advanced-prompts')
    @HttpCode(HttpStatus.OK)
    // Abuse-rate hardening: advanced prompts are persisted per-Work and feed
    // into AI generation. Content-injection is already mitigated at the
    // DTO/service layer; this caps write spam at the same per-IP envelope used
    // by the other mutation routes in this controller.
    @Throttle({ long: { limit: 20, ttl: 60_000 } })
    async updateAdvancedPrompts(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() dto: UpdateWorkAdvancedPromptsDto,
    ) {
        const result = await this.workAdvancedPromptsService.updateAdvancedPrompts(
            id,
            dto,
            auth.userId,
        );
        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.PROMPTS_UPDATED,
                action: 'work.prompts_updated',
                status: ActivityStatus.COMPLETED,
                summary: `Updated advanced prompts`,
            })
            .catch(() => {});
        return result;
    }

    // ============================================
    // Import endpoints
    // ============================================

    @Post('works/import/analyze')
    @HttpCode(HttpStatus.OK)
    async analyzeRepository(
        @CurrentUser() auth: AuthenticatedUser,
        @Body() analyzeDto: AnalyzeRepositoryDto,
    ): Promise<AnalyzeRepositoryResponseDto> {
        const user = await this.authService.getUser(auth.userId);
        return this.workImportService.analyzeRepository(analyzeDto, user);
    }

    @Post('works/import/analyze-for-linking')
    @HttpCode(HttpStatus.OK)
    async analyzeForLinking(
        @CurrentUser() auth: AuthenticatedUser,
        @Body() analyzeDto: AnalyzeRepositoryDto,
    ): Promise<AnalyzeForLinkingResponseDto> {
        const user = await this.authService.getUser(auth.userId);
        return this.workImportService.analyzeForLinking(analyzeDto, user);
    }

    @Post('works/import')
    @HttpCode(HttpStatus.ACCEPTED)
    async importWork(
        @CurrentUser() auth: AuthenticatedUser,
        @Body() importDto: ImportWorkDto,
    ): Promise<ImportWorkResponseDto> {
        const user = await this.authService.getUser(auth.userId);
        const result = await this.workImportService.initiateImport(importDto, user);

        this.activityLogService
            .log({
                userId: auth.userId,
                actionType: ActivityActionType.IMPORT,
                action: 'work.import_started',
                status: ActivityStatus.COMPLETED,
                summary: `Triggered work import`,
                details: {
                    sourceUrl: importDto.sourceUrl,
                    sourceType: importDto.sourceType,
                    gitProvider: importDto.gitProvider,
                },
            })
            .catch(() => {});

        return result;
    }

    @Get('works/import/repositories')
    @HttpCode(HttpStatus.OK)
    async getUserRepositories(
        @CurrentUser() auth: AuthenticatedUser,
        @Query('gitProvider') gitProvider: string,
        @Query('page') page?: string,
        @Query('perPage') perPage?: string,
        @Query('search') search?: string,
        @Query('owner') owner?: string,
        @Query('type') type?: 'user' | 'org',
    ): Promise<GetUserRepositoriesResponseDto> {
        const user = await this.authService.getUser(auth.userId);

        const dto: GetUserRepositoriesDto = {
            gitProvider,
            page: page ? parseInt(page, 10) : undefined,
            perPage: perPage ? parseInt(perPage, 10) : undefined,
            search: search || undefined,
            owner: owner || undefined,
            type: type || undefined,
        };

        return this.workImportService.getUserRepositories(dto, user);
    }

    // ============================================
    // Taxonomy CRUD Endpoints (Categories & Tags)
    // ============================================

    // Categories
    @Post('works/:id/categories')
    @HttpCode(HttpStatus.OK)
    async createCategory(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() dto: CreateCategoryDto,
    ) {
        const result = await this.workTaxonomyService.createCategory(id, dto, auth.userId);
        await this.invalidateWorkCaches(id);

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.SETTINGS_UPDATED,
                action: 'taxonomy.category_created',
                status: ActivityStatus.COMPLETED,
                summary: `Created category: ${dto.name}`,
            })
            .catch(() => {});

        return result;
    }

    @Put('works/:id/categories/:categoryId')
    @HttpCode(HttpStatus.OK)
    async updateCategory(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Param('categoryId') categoryId: string,
        @Body() dto: UpdateCategoryDto,
    ) {
        const result = await this.workTaxonomyService.updateCategory(
            id,
            categoryId,
            dto,
            auth.userId,
        );
        await this.invalidateWorkCaches(id);

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.SETTINGS_UPDATED,
                action: 'taxonomy.category_updated',
                status: ActivityStatus.COMPLETED,
                summary: `Updated category`,
                details: { categoryId, name: dto.name },
            })
            .catch(() => {});

        return result;
    }

    @Delete('works/:id/categories/:categoryId')
    @HttpCode(HttpStatus.OK)
    async deleteCategory(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Param('categoryId') categoryId: string,
    ) {
        const result = await this.workTaxonomyService.deleteCategory(id, categoryId, auth.userId);
        await this.invalidateWorkCaches(id);

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.SETTINGS_UPDATED,
                action: 'taxonomy.category_deleted',
                status: ActivityStatus.COMPLETED,
                summary: `Deleted category`,
                details: { categoryId },
            })
            .catch(() => {});

        return result;
    }

    // Tags
    @Post('works/:id/tags')
    @HttpCode(HttpStatus.OK)
    async createTag(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() dto: CreateTagDto,
    ) {
        const result = await this.workTaxonomyService.createTag(id, dto, auth.userId);
        await this.invalidateWorkCaches(id);

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.SETTINGS_UPDATED,
                action: 'taxonomy.tag_created',
                status: ActivityStatus.COMPLETED,
                summary: `Created tag: ${dto.name}`,
            })
            .catch(() => {});

        return result;
    }

    @Put('works/:id/tags/:tagId')
    @HttpCode(HttpStatus.OK)
    async updateTag(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Param('tagId') tagId: string,
        @Body() dto: UpdateTagDto,
    ) {
        const result = await this.workTaxonomyService.updateTag(id, tagId, dto, auth.userId);
        await this.invalidateWorkCaches(id);

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.SETTINGS_UPDATED,
                action: 'taxonomy.tag_updated',
                status: ActivityStatus.COMPLETED,
                summary: `Updated tag`,
                details: { tagId, name: dto.name },
            })
            .catch(() => {});

        return result;
    }

    @Delete('works/:id/tags/:tagId')
    @HttpCode(HttpStatus.OK)
    async deleteTag(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Param('tagId') tagId: string,
    ) {
        const result = await this.workTaxonomyService.deleteTag(id, tagId, auth.userId);
        await this.invalidateWorkCaches(id);

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.SETTINGS_UPDATED,
                action: 'taxonomy.tag_deleted',
                status: ActivityStatus.COMPLETED,
                summary: `Deleted tag`,
                details: { tagId },
            })
            .catch(() => {});

        return result;
    }

    @Post('works/:id/collections')
    @HttpCode(HttpStatus.OK)
    async createCollection(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() dto: CreateCollectionDto,
    ) {
        const result = await this.workTaxonomyService.createCollection(id, dto, auth.userId);
        await this.invalidateWorkCaches(id);

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.SETTINGS_UPDATED,
                action: 'taxonomy.collection_created',
                status: ActivityStatus.COMPLETED,
                summary: `Created collection: ${dto.name}`,
            })
            .catch(() => {});

        return result;
    }

    @Put('works/:id/collections/:collectionId')
    @HttpCode(HttpStatus.OK)
    async updateCollection(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Param('collectionId') collectionId: string,
        @Body() dto: UpdateCollectionDto,
    ) {
        const result = await this.workTaxonomyService.updateCollection(
            id,
            collectionId,
            dto,
            auth.userId,
        );
        await this.invalidateWorkCaches(id);

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.SETTINGS_UPDATED,
                action: 'taxonomy.collection_updated',
                status: ActivityStatus.COMPLETED,
                summary: `Updated collection`,
                details: { collectionId, name: dto.name },
            })
            .catch(() => {});

        return result;
    }

    @Delete('works/:id/collections/:collectionId')
    @HttpCode(HttpStatus.OK)
    async deleteCollection(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Param('collectionId') collectionId: string,
    ) {
        const result = await this.workTaxonomyService.deleteCollection(
            id,
            collectionId,
            auth.userId,
        );
        await this.invalidateWorkCaches(id);

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.SETTINGS_UPDATED,
                action: 'taxonomy.collection_deleted',
                status: ActivityStatus.COMPLETED,
                summary: `Deleted collection`,
                details: { collectionId },
            })
            .catch(() => {});

        return result;
    }

    @Post('works/:id/process-community-prs')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Process community PRs',
        description: 'Manually trigger processing of community pull requests for a work',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 200, description: 'Community PRs processed' })
    @ApiResponse({ status: 400, description: 'Community PR processing not enabled' })
    async processCommunityPrs(@CurrentUser() auth: AuthenticatedUser, @Param('id') id: string) {
        // Verify user has access
        const user = await this.authService.getUser(auth.userId);
        await this.workQueryService.getWork(id, user);

        // Get full entity and check if community PR processing is enabled
        const work = await this.workRepository.findById(id);
        if (!work) {
            throw new NotFoundException('Work not found');
        }
        if (!work.communityPrEnabled) {
            throw new BadRequestException('Community PR processing is not enabled for this work.');
        }

        const itemsAdded = await this.communityPrProcessorService.processWork(work);
        await this.invalidateWorkCaches(id);

        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.COMMUNITY_PR_MERGED,
                action: 'community_pr.processed',
                status: ActivityStatus.COMPLETED,
                summary: `Processed community PRs`,
                details: { itemsAdded },
            })
            .catch(() => {});

        return { itemsAdded };
    }

    // ─── Comparisons ────────────────────────────────────────────────

    @Get('works/:id/comparisons')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'List comparisons',
        description: 'List all generated comparisons for a work',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    async listComparisons(@CurrentUser() auth: AuthenticatedUser, @Param('id') id: string) {
        const user = await this.authService.getUser(auth.userId);
        await this.workQueryService.getWork(id, user);

        return this.comparisonGenerationService.listComparisons(id, user.id);
    }

    @Get('works/:id/comparisons/remaining-count')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Get remaining comparison count',
        description: 'Count how many un-generated comparison pairs remain',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    async getRemainingComparisonCount(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
    ) {
        const user = await this.authService.getUser(auth.userId);
        await this.workQueryService.getWork(id, user);

        const count = await this.comparisonGenerationService.getRemainingCount(id, user.id);
        return { count };
    }

    @Get('works/:id/comparisons/generation-status')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Get comparison generation status',
        description: 'Check the current progress of an in-flight comparison generation',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    async getComparisonGenerationStatus(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
    ) {
        const user = await this.authService.getUser(auth.userId);
        // Security: enforce per-work access before leaking generation
        // progress. Mirrors every sibling comparison endpoint (list /
        // remaining-count / get / generate*) which gate on the work owner
        // or a membership record; this was the lone unguarded handler (IDOR).
        await this.workOwnershipService.ensureAccess(id, user.id);
        return this.comparisonGenerationService.getGenerationStatus(id);
    }

    @Get('works/:id/comparisons/:slug')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({ summary: 'Get comparison', description: 'Get a single comparison by slug' })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiParam({ name: 'slug', description: 'Comparison slug' })
    async getComparison(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Param('slug') slug: string,
    ) {
        const user = await this.authService.getUser(auth.userId);
        await this.workQueryService.getWork(id, user);

        const result = await this.comparisonGenerationService.getComparison(id, user.id, slug);
        if (!result.comparison) {
            throw new NotFoundException('Comparison not found');
        }

        return result;
    }

    @Post('works/:id/comparisons/generate')
    @HttpCode(HttpStatus.ACCEPTED)
    @ApiOperation({
        summary: 'Generate next comparison',
        description: 'Auto-pick the next best pair and generate a comparison',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    async generateNextComparison(@CurrentUser() auth: AuthenticatedUser, @Param('id') id: string) {
        const user = await this.authService.getUser(auth.userId);
        await this.workOwnershipService.ensureCanEdit(id, user.id);

        const result = await this.comparisonGenerationService.generateNextComparison(id, user.id);
        await this.invalidateWorkCaches(id);
        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.COMPARISON_GENERATION,
                action: 'comparison.generated',
                status: ActivityStatus.COMPLETED,
                summary: `Generated comparison`,
                details: {
                    status: result.status,
                    slug: result.slug,
                    message: result.message,
                },
            })
            .catch(() => {});
        return result;
    }

    @Post('works/:id/comparisons/generate-manual')
    @HttpCode(HttpStatus.ACCEPTED)
    @ApiOperation({
        summary: 'Generate manual comparison',
        description: 'Generate a comparison between two specific items',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiResponse({ status: 202, description: 'Comparison generation started' })
    async generateManualComparison(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Body() body: GenerateManualComparisonDto,
    ) {
        const user = await this.authService.getUser(auth.userId);
        await this.workOwnershipService.ensureCanEdit(id, user.id);

        if (body.itemASlug === body.itemBSlug) {
            throw new BadRequestException('Cannot compare an item with itself');
        }

        const result = await this.comparisonGenerationService.generateManualComparison(
            id,
            user.id,
            body.itemASlug,
            body.itemBSlug,
        );
        await this.invalidateWorkCaches(id);
        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.COMPARISON_GENERATION,
                action: 'comparison.generated_manual',
                status: ActivityStatus.COMPLETED,
                summary: `Generated comparison: ${body.itemASlug} vs ${body.itemBSlug}`,
                details: {
                    status: result.status,
                    slug: result.slug,
                    itemASlug: body.itemASlug,
                    itemBSlug: body.itemBSlug,
                    message: result.message,
                },
            })
            .catch(() => {});
        return result;
    }

    @Delete('works/:id/comparisons/:slug')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({ summary: 'Delete comparison', description: 'Remove a generated comparison' })
    @ApiParam({ name: 'id', description: 'Work ID' })
    @ApiParam({ name: 'slug', description: 'Comparison slug' })
    async deleteComparison(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id') id: string,
        @Param('slug') slug: string,
    ) {
        const user = await this.authService.getUser(auth.userId);
        await this.workOwnershipService.ensureCanEdit(id, user.id);

        const result = await this.comparisonGenerationService.deleteComparison(id, user.id, slug);
        await this.invalidateWorkCaches(id);
        this.activityLogService
            .log({
                userId: auth.userId,
                workId: id,
                actionType: ActivityActionType.COMPARISON_GENERATION,
                action: 'comparison.deleted',
                status: ActivityStatus.COMPLETED,
                summary: `Deleted comparison: ${slug}`,
            })
            .catch(() => {});
        return result;
    }
}
