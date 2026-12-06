import { HttpException, HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import {
    APP_DEPLOY_TARGET_CHOICES,
    APP_ENV_NAME_PATTERN,
    APP_ENV_VALUE_MAX_BYTES,
    EVER_PLATFORM_INSTALL_ID_PATTERN,
    type AppBlueprintPreview,
    type AppDeployTargetChoice,
    type AppRepositoryMode,
    type AppSourceInspectResponse,
} from '@ever-works/contracts';
import { ActivityLogService } from '@ever-works/agent/activity-log';
import { AppDeployRequestService, AppTargetService } from '@ever-works/agent/app-runtime';
import { AppSourceInspectorService } from '@ever-works/agent/app-works';
import { config as agentConfig } from '@ever-works/agent/config';
import { UserRepository } from '@ever-works/agent/database';
import { CreateWorkDto } from '@ever-works/agent/dto';
import {
    ActivityActionType,
    ActivityStatus,
    EverConnectLink,
    type Organization,
    type User,
} from '@ever-works/agent/entities';
import {
    IDEMPOTENCY_KEY_MAX_LENGTH,
    IdempotencyConflictError,
    IntegrationIdempotencyService,
    idempotencyRequestHash,
} from '@ever-works/agent/integrations-api';
import {
    WorkLifecycleService,
    WorkOwnershipService,
    WorkQueryService,
} from '@ever-works/agent/services';
import type { AuthenticatedUser, EverIdDelegationBinding } from '../../auth/types/auth.types';
import { config } from '../../config/constants';
import { OrganizationMembershipService } from '../../organizations/organization-membership.service';
import { ScopeContextService } from '../../scope/scope-context.service';
import { APP_OWNER_REQUIRED_CODE, appTargetChangeRequiresOwner } from '../../works/app-owner-gate';
import { AppsCatalogManifestService } from '../../works/apps-catalog-manifest.service';
import { EverConnectService } from '../ever-connect.service';
import { isAppsRepositoryEnabled } from '../ever-connect.switches';

/** The path of the create route: part of what makes two requests "the same request". */
export const EVER_CONNECT_APPS_PATH = '/api/ever-connect/apps';

/** A tenant link id as Ever Platform issues it (a ULID). */
const LINK_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
/** A Blueprint's id in the Apps catalog, as `CreateWorkDto.blueprintId` reads it. */
const BLUEPRINT_ID = /^[a-z0-9][a-z0-9-]{0,99}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The longest name a Work takes (`CreateWorkDto.name`). */
const NAME_MAX = 100;
/** The longest description a Work takes (`CreateWorkDto.description`). */
const DESCRIPTION_MAX = 500;
/** The longest repository address the create path parses (`parseRepositoryWorkSource`). */
const REPOSITORY_URL_MAX = 400;

/**
 * Every refusal these two routes give on their own, by code. A refusal of the
 * creation path or of the deploy service keeps the code that path gave it
 * (`app_works_disabled`, `provider_not_connected`, `app_work_exists`,
 * `APP_DEPLOY_PRECONDITIONS`, …).
 */
export const EVER_CONNECT_APPS_CODES = {
    validation: 'validation',
    notConnected: 'not_connected',
    linkNotFound: 'link_not_found',
    linkNotActive: 'link_not_active',
    blueprintRequired: 'blueprint_required',
    blueprintNotFound: 'blueprint_not_found',
    blueprintNotAvailable: 'blueprint_not_available',
    catalogUnavailable: 'catalog_unavailable',
    appWorksDisabled: 'app_works_disabled',
    targetOwnerUnavailable: 'target_owner_unavailable',
    targetUnavailable: 'target_unavailable',
    slugUnavailable: 'slug_unavailable',
    createRefused: 'create_refused',
    idempotencyKeyReused: 'idempotency_key_reused_with_different_body',
    requestInProgress: 'request_in_progress',
    notFound: 'not_found',
    notAnAppWork: 'notAnAppWork',
    ownerRequired: APP_OWNER_REQUIRED_CODE,
    sessionRequired: 'session_required',
    deployRefused: 'deploy_refused',
    previewRefused: 'preview_refused',
} as const;

/** `POST /api/ever-connect/apps`: the App that was created (or made before). */
export interface EverConnectAppCreated {
    /** The App's id here (the Work's id): what the apps mirror reports it under. */
    id: string;
    name: string;
    /** The App's page in Ever Works. */
    url: string;
    /**
     * Where the App runs, as it was created: `none` (nothing is deployed until a
     * target is chosen in Ever Works), `ever-works-apps` or `your-cluster`.
     */
    target: AppDeployTargetChoice;
}

/**
 * `POST /api/ever-connect/apps/preview`: what creating an App from a Blueprint
 * asks of the person, before anything is created. Names and descriptions only:
 * nothing of the repository's or the platform's own.
 */
export interface EverConnectAppPreview {
    /**
     * The Blueprint the App starts from: the one asked for, or, for a repository,
     * the Blueprint of the Apps catalog the repository matched (left out when none).
     */
    blueprint_id?: string;
    /**
     * For a repository the person named (`repository_url`): which one it is, and
     * how it becomes the App's own, as the create will do it (`link`: the App uses
     * it as it is; `fork` or `private-copy`: a repository is made in `owner`, the
     * first GitHub account of the person's that can take one).
     */
    repository?: { full_name: string; mode: AppRepositoryMode; owner?: string };
    /** The Blueprint's display name and version, when the catalog has them. */
    name?: string;
    version?: string;
    /** The values the Blueprint asks the person for: `app_env`'s names. */
    prompts: { name: string; description?: string; required: boolean }[];
    /** Each target `target` may name, and whether it is offered to the person here. */
    targets: Record<AppDeployTargetChoice, { available: boolean; reason?: string }>;
    /** The person's own App from the same repository, when they already have one. */
    existing_app_id?: string;
}

/** Where an App may start from: a Blueprint of the Apps catalog, or a repository the person names. */
export type EverConnectAppSource = 'blueprint' | 'repository';

/**
 * `POST /api/ever-connect/apps/sources`: what a create here may start an App
 * from, so the calling app offers only that (`repository` only with
 * `EVER_CONNECT_APPS_REPOSITORY_ENABLED`).
 */
export interface EverConnectAppSources {
    sources: EverConnectAppSource[];
}

/** `POST /api/ever-connect/apps/:workId/deploy`: the deployment that was asked for. */
export interface EverConnectAppDeployRequested {
    deployment_id: string;
    /** `accepted`: created and handed to the worker. `queued`: waits behind a running one. */
    status: 'accepted' | 'queued';
}

/** What a caller is: the person, and the app acting for them. */
export interface DelegatedCaller {
    readonly auth: AuthenticatedUser;
    readonly delegation: EverIdDelegationBinding;
}

/** A refusal: the platform's error body with a stable code, never a value of anyone's. */
function problem(status: number, code: string, message: string, extra?: object): HttpException {
    return new HttpException({ status: 'error', code, message, ...extra }, status);
}

const invalid = (field: string, message: string) =>
    problem(HttpStatus.BAD_REQUEST, EVER_CONNECT_APPS_CODES.validation, message, {
        details: { field },
    });

/**
 * What another Ever app may do here for a person who allowed it (an Ever ID
 * access token carrying `apps:write`), behind `EVER_CONNECT_APPS_WRITE_ENABLED`:
 * create an App in an Organization linked to an Ever organization, and start a
 * deployment of one.
 *
 * Both act **as the person**, and decide nothing of their own about the App:
 *
 * - {@link create} resolves the Organization from the link the request names,
 *   checks that the person is a member of it, and calls the creation path a
 *   signed-in person uses (`WorkLifecycleService.createWork`, `kind: 'app'`)
 *   inside that Organization's scope. Whether App Works are on, the person's
 *   Git connection, the mode the repository allows, the Blueprint, a Work that
 *   already exists: each is checked there, and its refusal is passed on with
 *   the code it has.
 * - {@link deploy} calls the deploy service of `POST /api/works/:id/deploy`
 *   with the same preconditions, as a caller that is **not** an interactive
 *   session: a deployment that needs the Work owner's own session (a cluster
 *   credential another member saved, a change of the cluster an App runs on)
 *   stays refused, and nothing is confirmed on anyone's behalf.
 *
 * A create is repeat-safe under its `Idempotency-Key`: the same key and body
 * answer the App made before; the same key with another body is refused.
 *
 * Three more things hold for both:
 *
 * - **A link is not confirmed to anyone outside it.** A person who is not a
 *   member of the Organization a link is for is told exactly what a person
 *   naming a link that does not exist is told (`404 link_not_found`); only a
 *   member learns that a link was removed.
 * - **Nothing starts on its own.** A create does not start the agent run that
 *   works out how to run a repository unless the request asks for it
 *   (`auto_provision: true`): nobody is at a keyboard to watch it.
 * - **What was done is written down.** Each create and each deployment asked
 *   for leaves an Activity row for the person, naming the app that acted for
 *   them (its client id) and nothing of its token.
 */
@Injectable()
export class EverConnectAppsService {
    private readonly logger = new Logger('EverConnectApps');

    constructor(
        @InjectDataSource() private readonly dataSource: DataSource,
        private readonly connection: EverConnectService,
        private readonly membership: OrganizationMembershipService,
        private readonly users: UserRepository,
        private readonly scope: ScopeContextService,
        private readonly catalog: AppsCatalogManifestService,
        private readonly inspector: AppSourceInspectorService,
        private readonly works: WorkLifecycleService,
        private readonly workQuery: WorkQueryService,
        private readonly ownership: WorkOwnershipService,
        private readonly deployRequest: AppDeployRequestService,
        private readonly idempotency: IntegrationIdempotencyService,
        // Without it nothing can say that a cluster credential waits for its owner; the
        // deploy preconditions still refuse such a credential for every caller.
        @Optional() private readonly targets?: AppTargetService,
        // The person's record of what an app did for them. Optional so a lean graph
        // builds the service; a store that is down never fails the request.
        @Optional() private readonly activity?: ActivityLogService,
    ) {}

    // ── Create ───────────────────────────────────────────────────────────────

    /**
     * Create an App for the person. `status` is 201 for a new App and 200 for
     * one an identical request already made (the creation path's own answer);
     * `replayed` says the answer is the stored one of an earlier request with
     * the same `Idempotency-Key`.
     */
    async create(
        caller: DelegatedCaller,
        idempotencyKey: unknown,
        body: unknown,
    ): Promise<{ status: number; body: EverConnectAppCreated; replayed: boolean }> {
        const key = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
        if (key.length < 1 || key.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
            throw invalid(
                'Idempotency-Key',
                `The Idempotency-Key header is required (1 to ${IDEMPOTENCY_KEY_MAX_LENGTH} characters).`,
            );
        }
        const repositories = isAppsRepositoryEnabled();
        const request = readCreate(body, repositories);
        if (!request.blueprintId && !request.repositoryUrl) {
            throw problem(
                HttpStatus.UNPROCESSABLE_ENTITY,
                EVER_CONNECT_APPS_CODES.blueprintRequired,
                repositories
                    ? 'An App is started from a Blueprint of the Apps catalog (blueprint_id) or from a repository (repository_url): name one.'
                    : 'An App is started from a Blueprint of the Apps catalog: name one in blueprint_id.',
            );
        }
        // Before anything is looked up: the answer of an installation that does not make Apps.
        this.assertAppWorksEnabled();
        const { link, organization } = await this.resolveLink(caller, request.linkId);

        try {
            const result = await this.idempotency.run(
                {
                    // One person's creates: a key is theirs, whichever app sends it.
                    integrationKeyId: caller.auth.userId,
                    idempotencyKey: key,
                    requestHash: idempotencyRequestHash('POST', EVER_CONNECT_APPS_PATH, {
                        link_id: request.linkId,
                        name: request.name,
                        blueprint_id: request.blueprintId,
                        install_id: request.installId,
                        auto_provision: request.autoProvision,
                        // Only when given, so a request without it hashes as it did before.
                        ...(request.target ? { target: request.target } : {}),
                        // The names answered, never the values: the key store keeps no
                        // trace of a secret (a hash of a short password can be guessed).
                        ...(request.appEnv ? { app_env: Object.keys(request.appEnv).sort() } : {}),
                        // Only when given, so a create from a Blueprint hashes as it did before.
                        ...(request.repositoryUrl ? { repository_url: request.repositoryUrl } : {}),
                    }),
                },
                () => this.createOnce(caller, request, link, organization),
            );
            return {
                status: result.status,
                body: result.body as EverConnectAppCreated,
                replayed: result.replayed,
            };
        } catch (error) {
            if (error instanceof IdempotencyConflictError) {
                throw error.reason === 'request_mismatch'
                    ? problem(
                          HttpStatus.CONFLICT,
                          EVER_CONNECT_APPS_CODES.idempotencyKeyReused,
                          'This Idempotency-Key was already used with other values.',
                      )
                    : problem(
                          HttpStatus.CONFLICT,
                          EVER_CONNECT_APPS_CODES.requestInProgress,
                          'A request with this Idempotency-Key is still running; try again in a moment.',
                      );
            }
            throw error;
        }
    }

    /**
     * The create itself: what runs once per `Idempotency-Key`. From a Blueprint,
     * the repository is the one the catalog names for it; from a repository the
     * person named, that repository, read fresh (never a preview of a minute ago),
     * and the Blueprint is the one of the Apps catalog it matched, if any: what the
     * create form sends for the same repository.
     */
    private async createOnce(
        caller: DelegatedCaller,
        request: CreateRequest,
        link: EverConnectLink,
        organization: Organization,
    ): Promise<{ status: number; body: EverConnectAppCreated }> {
        const upstreamUrl = request.blueprintId
            ? await this.blueprintUpstream(request.blueprintId)
            : (request.repositoryUrl as string);
        const user = await this.personOf(caller);
        // The Blueprint the App is created with, and the repository it was named by (set
        // inside the scope below: a holder, so neither is read as its first value after it).
        const settled: { blueprintId: string | null; repository: string | null } = {
            blueprintId: request.blueprintId,
            repository: null,
        };

        // The Organization's scope, as `/org/<slug>/…` gives a signed-in person's request:
        // the Work is created in the Organization the link names, nowhere else.
        const scope = { tenantId: link.tenantId, organizationId: link.organizationId };
        const created = await this.scope
            .runWith(scope, async () => {
                const preview = await this.inspector.inspect(
                    upstreamUrl,
                    user,
                    request.blueprintId ? { blueprintId: request.blueprintId } : { fresh: true },
                );
                if (!request.blueprintId) {
                    settled.blueprintId = matchedBlueprintOf(preview);
                    settled.repository = preview.repository.fullName;
                }
                const blueprintId = settled.blueprintId;
                const { mode, targetOwner } = chooseRelation(preview);
                const deployProvider = deployProviderOf(preview, request.target);
                assertPromptsAsked(preview, request.appEnv);
                const availability = await this.workQuery.checkSlugAvailability(request.name, user);
                const slug = availability.available ? availability.slug : availability.suggestion;
                if (!slug) {
                    throw problem(
                        HttpStatus.UNPROCESSABLE_ENTITY,
                        EVER_CONNECT_APPS_CODES.slugUnavailable,
                        'No address could be made from this name; choose another name.',
                    );
                }
                const dto: CreateWorkDto = Object.assign(new CreateWorkDto(), {
                    slug,
                    name: request.name,
                    description: descriptionOf(request.name, preview),
                    organization: false,
                    gitProvider: 'github',
                    kind: 'app',
                    repositoryUrl: preview.repository.url,
                    repositoryMode: mode,
                    ...(targetOwner ? { targetOwner } : {}),
                    // From a repository that matches no Blueprint: none, as the create form
                    // sends it, and the App is worked out from the repository itself.
                    ...(blueprintId ? { blueprintId } : {}),
                    // The plugin the inspection offers for the target, as the create form
                    // sends it; none for `none`, which the create path records as None.
                    ...(deployProvider ? { deployProvider } : {}),
                    // The person's answers to the Blueprint's prompts, write-only: the
                    // creation path hands them to the App's env store and never echoes them.
                    ...(request.appEnv ? { appEnv: { ...request.appEnv } } : {}),
                    // Off unless asked for: the session route's default is on, because a
                    // person is there to see it; here nobody is.
                    ...(request.autoProvision ? {} : { autoProvision: false }),
                });
                // The install is this route's to vouch for: it came with a link the
                // person is a member of, and the create path keeps it only with the
                // Blueprint it settles. It never travels in the DTO.
                return request.installId
                    ? this.works.createWork(dto, user, { marketplaceInstallId: request.installId })
                    : this.works.createWork(dto, user);
            })
            .catch((error: unknown) => {
                throw coded(error, EVER_CONNECT_APPS_CODES.createRefused);
            });

        const work = (created as { work?: { id?: string; name?: string } } | null)?.work;
        if (!work?.id) {
            throw problem(
                HttpStatus.INTERNAL_SERVER_ERROR,
                'create_failed',
                'The App could not be created; try again.',
            );
        }
        const existed = (created as { alreadyExisted?: boolean }).alreadyExisted === true;
        const target = targetOf(created);
        this.logger.log(
            `ever_connect.apps.${existed ? 'existing' : 'created'} ${work.id} (client ${
                caller.delegation.clientId ?? 'unknown'
            })`,
        );
        if (!existed) {
            this.record(caller, link, {
                workId: work.id,
                actionType: ActivityActionType.WORK_CREATED,
                action: 'app.created.delegated',
                summary: `App created by ${clientOf(caller)}, acting for you`,
                metadata: {
                    // From a repository the person named: which one, and the Blueprint it
                    // matched (none when it matched none).
                    ...repositoryMetadata(settled),
                    autoProvision: request.autoProvision,
                    target,
                    // Which prompts were answered: names only, never a value.
                    ...(request.appEnv
                        ? { promptsAnswered: Object.keys(request.appEnv).sort().join(',') }
                        : {}),
                    ...(request.installId ? { installId: request.installId } : {}),
                },
            });
        }
        return {
            status: existed ? HttpStatus.OK : HttpStatus.CREATED,
            body: {
                id: work.id,
                name: work.name ?? request.name,
                url: appUrl(organization, work.id),
                target,
            },
        };
    }

    // ── Preview ──────────────────────────────────────────────────────────────

    /**
     * What creating an App from a Blueprint asks of the person, read as the
     * create reads it and before anything is created: the Blueprint's prompts
     * (what `app_env` may answer) and the targets offered to the person (what
     * `target` may name). The same checks as {@link create} run first, with the
     * same refusals: the link, the membership, App Works on, the Blueprint in the
     * catalog, and a way for the repository to become the person's App. Nothing
     * is kept, and no `Idempotency-Key` is asked for.
     *
     * With `EVER_CONNECT_APPS_REPOSITORY_ENABLED`, the request may name a
     * repository instead (`repository_url`): the same read for that repository,
     * as the create form's preview reads it, with the Blueprint it matched (if
     * any) and how it becomes the App's own (`repository`).
     */
    async preview(caller: DelegatedCaller, body: unknown): Promise<EverConnectAppPreview> {
        const request = readPreview(body, isAppsRepositoryEnabled());
        this.assertAppWorksEnabled();
        const { link } = await this.resolveLink(caller, request.linkId);
        const upstreamUrl = request.blueprintId
            ? await this.blueprintUpstream(request.blueprintId)
            : (request.repositoryUrl as string);
        const user = await this.personOf(caller);
        const scope = { tenantId: link.tenantId, organizationId: link.organizationId };
        const { inspected, relation } = await this.scope
            .runWith(scope, async () => {
                const answer = await this.inspector.inspect(
                    upstreamUrl,
                    user,
                    request.blueprintId ? { blueprintId: request.blueprintId } : {},
                );
                // A repository that cannot become the person's App is refused as the
                // create would refuse it, so the form is never shown for nothing.
                return { inspected: answer, relation: chooseRelation(answer) };
            })
            .catch((error: unknown) => {
                throw coded(error, EVER_CONNECT_APPS_CODES.previewRefused);
            });
        if (request.blueprintId) return previewOf(request.blueprintId, inspected);
        return {
            ...previewOf(matchedBlueprintOf(inspected), inspected),
            repository: {
                full_name: inspected.repository.fullName,
                mode: relation.mode,
                ...(relation.targetOwner ? { owner: relation.targetOwner } : {}),
            },
        };
    }

    /**
     * What a create here may start an App from (`blueprint`, and `repository`
     * with `EVER_CONNECT_APPS_REPOSITORY_ENABLED`), so the calling app offers only
     * that. The checks every route runs come first (App Works on, the link and
     * the membership); nothing about the person or their repositories is read.
     */
    async sources(caller: DelegatedCaller, body: unknown): Promise<EverConnectAppSources> {
        const linkId = linkIdOf(objectOf(body, SOURCES_FIELDS));
        this.assertAppWorksEnabled();
        await this.resolveLink(caller, linkId);
        return { sources: isAppsRepositoryEnabled() ? ['blueprint', 'repository'] : ['blueprint'] };
    }

    /** The repository a Blueprint of the Apps catalog is for, or the refusal that says why not. */
    private async blueprintUpstream(blueprintId: string): Promise<string> {
        const entry = await this.catalog.get(blueprintId);
        if (!entry) {
            const { available } = await this.catalog.list({ limit: 1 });
            throw available
                ? problem(
                      HttpStatus.NOT_FOUND,
                      EVER_CONNECT_APPS_CODES.blueprintNotFound,
                      'This Blueprint is not in the Apps catalog of this installation.',
                  )
                : problem(
                      HttpStatus.SERVICE_UNAVAILABLE,
                      EVER_CONNECT_APPS_CODES.catalogUnavailable,
                      'The Apps catalog cannot be read right now. Try again in a minute.',
                  );
        }
        if (!entry.selectable || !entry.upstream) {
            throw problem(
                HttpStatus.UNPROCESSABLE_ENTITY,
                EVER_CONNECT_APPS_CODES.blueprintNotAvailable,
                'This Blueprint cannot be used to start an App yet.',
            );
        }
        return entry.upstream.url;
    }

    // ── Deploy ───────────────────────────────────────────────────────────────

    /**
     * Ask for a deployment of an App for the person. Answers the deploy
     * service's own status: 202 with the deployment's id, or its refusal.
     */
    async deploy(
        caller: DelegatedCaller,
        workId: unknown,
        body: unknown,
    ): Promise<{ status: number; body: EverConnectAppDeployRequested }> {
        const id = typeof workId === 'string' && UUID.test(workId) ? workId : null;
        if (!id) throw invalid('workId', 'The App id in the address is not one.');
        const request = readDeploy(body);
        const { link } = await this.resolveLink(caller, request.linkId);
        const userId = caller.auth.userId;

        const access = await this.ownership.ensureCanEdit(id, userId).catch((error: unknown) => {
            // One answer for a missing Work, one the person cannot see and another account's.
            if (error instanceof HttpException && [403, 404].includes(error.getStatus())) {
                throw notFound();
            }
            throw error;
        });
        // The link names the Organization the request acts in: an App of another one is not there.
        if ((access.work.organizationId ?? null) !== link.organizationId) throw notFound();
        if (access.work.kind !== 'app') {
            throw problem(
                HttpStatus.UNPROCESSABLE_ENTITY,
                EVER_CONNECT_APPS_CODES.notAnAppWork,
                'This Work is not an App, so it has nothing to deploy this way.',
            );
        }
        await this.refuseWhatNeedsTheOwnerSession(id, access.role);

        const result = await this.deployRequest.request({
            workId: id,
            // The person the token is for: who the deployment is recorded as asked by.
            userId,
            trigger: 'manual',
            // Never `requestedByHumanSession`, never `confirmClusterChange`: this caller is
            // not a person at a keyboard, and what needs one stays with the preconditions.
            // The trigger stays `manual` (a person asked, through an app): which app is
            // on the Activity row written below, with the deployment's id.
        });

        if (result.status === 'refused' || !result.deploymentId) {
            throw new HttpException(
                {
                    status: 'error',
                    code: result.code ?? EVER_CONNECT_APPS_CODES.deployRefused,
                    message:
                        result.unmet[0]?.message ??
                        'The deployment was refused; nothing was started.',
                    ...(result.runningDeploymentId
                        ? { running_deployment_id: result.runningDeploymentId }
                        : {}),
                    unmet: result.unmet.map((entry) => ({
                        code: String(entry?.code ?? ''),
                        message: String(entry?.message ?? ''),
                    })),
                },
                result.httpStatus >= 400 ? result.httpStatus : HttpStatus.CONFLICT,
            );
        }
        this.logger.log(
            `ever_connect.apps.deploy_${result.status} ${id} (client ${
                caller.delegation.clientId ?? 'unknown'
            })`,
        );
        this.record(caller, link, {
            workId: id,
            actionType: ActivityActionType.APP_DEPLOY,
            action: 'app.deploy.requested.delegated',
            summary: `Deployment asked for by ${clientOf(caller)}, acting for you`,
            metadata: { deploymentId: result.deploymentId, status: result.status },
        });
        return {
            status: result.httpStatus,
            body: { deployment_id: result.deploymentId, status: result.status },
        };
    }

    /**
     * A cluster credential that someone other than the Work owner saved is used
     * only after the owner deployed it once from their own session; that
     * deployment is the confirmation. A delegated caller is never that session,
     * so such a deployment is refused here and nothing is confirmed: a member
     * who is not the owner gets the owner gate's own answer, the owner is told
     * that their session is needed.
     */
    private async refuseWhatNeedsTheOwnerSession(workId: string, role: unknown): Promise<void> {
        if (!appTargetChangeRequiresOwner()) return;
        if (!this.targets?.clusterCredentialNeedsOwnerConfirmation) return;
        if (!(await this.targets.clusterCredentialNeedsOwnerConfirmation(workId))) return;
        throw role === 'owner'
            ? problem(
                  HttpStatus.FORBIDDEN,
                  EVER_CONNECT_APPS_CODES.sessionRequired,
                  'The Work owner deploys this App once in Ever Works first: its cluster credential was saved by another member.',
              )
            : problem(
                  HttpStatus.FORBIDDEN,
                  EVER_CONNECT_APPS_CODES.ownerRequired,
                  'Only the Work owner can confirm a cluster credential another member saved (deploy it once yourself).',
              );
    }

    // ── Shared ───────────────────────────────────────────────────────────────

    private assertAppWorksEnabled(): void {
        if (!agentConfig.everWorks.apps.worksEnabled()) {
            throw problem(
                HttpStatus.BAD_REQUEST,
                EVER_CONNECT_APPS_CODES.appWorksDisabled,
                'Creating App Works is turned off on this installation.',
            );
        }
    }

    /**
     * The active link the request names, and its Organization for the person:
     * the installation is connected, the link exists and is active, and the
     * person is a member of the Organization's account (what lets a signed-in
     * person create a Work in it).
     *
     * **Whether a link exists is told to its members only.** A link id is not a
     * secret, and a token holder could otherwise learn which ids are links of
     * other accounts here from the difference between "no such link", "not
     * yours" and "removed". So a person who is not a member of the link's
     * Organization gets the answer of a link that does not exist, word for
     * word; that a link was removed is told only to a member.
     */
    private async resolveLink(
        caller: DelegatedCaller,
        linkId: string,
    ): Promise<{ link: EverConnectLink; organization: Organization }> {
        const connection = await this.connection.connection();
        if (connection.status !== 'active' || !connection.platformInstanceId) {
            throw problem(
                HttpStatus.CONFLICT,
                EVER_CONNECT_APPS_CODES.notConnected,
                'This installation is not connected to Ever Platform.',
            );
        }
        const links = await this.dataSource
            .getRepository(EverConnectLink)
            .find({ where: { platformLinkId: linkId } });
        // The active one when there is one; otherwise the removed one, for its members.
        const link = links.find((candidate) => candidate.status === 'active') ?? links[0];
        if (!link) throw linkNotFound();
        const organization = await this.membership
            .ensureMember(link.organizationId, caller.auth.userId)
            .catch((error: unknown) => {
                if (error instanceof HttpException && error.getStatus() === 404) {
                    throw linkNotFound();
                }
                throw error;
            });
        if (link.status !== 'active') {
            throw problem(
                HttpStatus.CONFLICT,
                EVER_CONNECT_APPS_CODES.linkNotActive,
                'This link was removed; link the Organization again first.',
            );
        }
        return { link, organization };
    }

    private async personOf(caller: DelegatedCaller): Promise<User> {
        const user = await this.users.findById(caller.auth.userId);
        if (!user) throw linkNotFound();
        return user;
    }

    /**
     * The person's record of what an app did for them: who the app is (its
     * client id), what it did and to which App. Identifiers only; nothing of
     * the token. Written in the Organization the link is for, and never the
     * request's failure: the action already happened.
     */
    private record(
        caller: DelegatedCaller,
        link: Pick<EverConnectLink, 'tenantId' | 'organizationId' | 'platformLinkId'>,
        entry: {
            workId: string;
            actionType: ActivityActionType;
            action: string;
            summary: string;
            metadata: Record<string, string | boolean | null>;
        },
    ): void {
        if (!this.activity?.log) return;
        const clientId = clientOf(caller);
        try {
            void this.activity
                .log({
                    userId: caller.auth.userId,
                    workId: entry.workId,
                    actionType: entry.actionType,
                    action: entry.action,
                    status: ActivityStatus.COMPLETED,
                    summary: entry.summary,
                    // Not the person at a keyboard: another app, named.
                    actorKind: 'external',
                    actorLabel: clientId,
                    metadata: {
                        via: 'ever-id-delegated',
                        clientId,
                        linkId: link.platformLinkId,
                        ...entry.metadata,
                    },
                    tenantId: link.tenantId,
                    organizationId: link.organizationId,
                })
                .catch(() => undefined);
        } catch {
            // A synchronous throw from a half-bound store is still not the caller's 500.
        }
    }
}

/** The app that acts for the person: its client id, as the token named it. */
function clientOf(caller: DelegatedCaller): string {
    return caller.delegation.clientId ?? 'unknown';
}

/** The one answer for a link that does not exist and for a link of someone else's Organization. */
function linkNotFound(): HttpException {
    return problem(
        HttpStatus.NOT_FOUND,
        EVER_CONNECT_APPS_CODES.linkNotFound,
        'This link is not known here.',
    );
}

/** A create request, read and checked. */
interface CreateRequest {
    linkId: string;
    name: string;
    blueprintId: string | null;
    /**
     * The repository the App starts from, as the person named it (trimmed), when
     * it is not a Blueprint (`EVER_CONNECT_APPS_REPOSITORY_ENABLED`); `null` otherwise.
     */
    repositoryUrl: string | null;
    installId: string | null;
    /** Start working out how to run the repository at once. Off unless asked for. */
    autoProvision: boolean;
    /** Where the App runs; `null` when left out, which is `none`. */
    target: AppDeployTargetChoice | null;
    /**
     * The person's answers to the Blueprint's prompts, by name; `null` when there
     * is none. Secrets: never logged, never in a refusal, never in an answer.
     */
    appEnv: Readonly<Record<string, string>> | null;
}

const CREATE_FIELDS = new Set([
    'link_id',
    'name',
    'blueprint_id',
    'install_id',
    'auto_provision',
    'target',
    'app_env',
]);
/** With `EVER_CONNECT_APPS_REPOSITORY_ENABLED`: the same, and the repository. */
const CREATE_FIELDS_WITH_REPOSITORY = new Set([...CREATE_FIELDS, 'repository_url']);
const DEPLOY_FIELDS = new Set(['link_id', 'environment']);
const PREVIEW_FIELDS = new Set(['link_id', 'blueprint_id']);
const PREVIEW_FIELDS_WITH_REPOSITORY = new Set([...PREVIEW_FIELDS, 'repository_url']);
const SOURCES_FIELDS = new Set(['link_id']);

function objectOf(body: unknown, allowed: ReadonlySet<string>): Record<string, unknown> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw invalid('body', 'The request body is a JSON object.');
    }
    for (const field of Object.keys(body)) {
        if (!allowed.has(field)) throw invalid(field, `Unknown field: ${field.slice(0, 64)}.`);
    }
    return body as Record<string, unknown>;
}

function linkIdOf(fields: Record<string, unknown>): string {
    const linkId = fields.link_id;
    if (typeof linkId !== 'string' || !LINK_ID.test(linkId)) {
        throw invalid('link_id', 'link_id is the id of a link, as Ever Platform issued it.');
    }
    return linkId;
}

/** A value that may be left out: absent and `null` are the same. */
function optional(value: unknown): unknown {
    return value === undefined || value === null ? null : value;
}

/** An optional text field that matches `pattern`, or `null` when it is left out. */
function optionalText(
    fields: Record<string, unknown>,
    field: string,
    pattern: RegExp,
    message: string,
): string | null {
    const value = optional(fields[field]);
    if (value === null) return null;
    if (typeof value !== 'string' || !pattern.test(value)) throw invalid(field, message);
    return value;
}

/**
 * `repository_url`, when the request may name one: the address of a repository
 * as a person writes it (the inspection parses it, and refuses one it cannot
 * read with `invalid_url`), one line of at most {@link REPOSITORY_URL_MAX}
 * characters, trimmed; `null` when it is left out.
 */
function repositoryUrlOf(fields: Record<string, unknown>): string | null {
    const value = optional(fields.repository_url);
    if (value === null) return null;
    const url = typeof value === 'string' ? value.trim() : '';
    // eslint-disable-next-line no-control-regex
    if (!url || url.length > REPOSITORY_URL_MAX || /[\s\u0000-\u001f\u007f]/.test(url)) {
        throw invalid(
            'repository_url',
            `repository_url, when given, is the address of a repository (at most ${REPOSITORY_URL_MAX} characters, no spaces).`,
        );
    }
    return url;
}

/** A Blueprint or a repository, never both: what the App starts from. */
function oneSource(fields: Record<string, unknown>, repositoryUrl: string | null): void {
    if (repositoryUrl && optional(fields.blueprint_id) !== null) {
        throw invalid(
            'repository_url',
            'Name a Blueprint (blueprint_id) or a repository (repository_url), not both.',
        );
    }
}

function readCreate(body: unknown, repositories: boolean): CreateRequest {
    const fields = objectOf(body, repositories ? CREATE_FIELDS_WITH_REPOSITORY : CREATE_FIELDS);
    const linkId = linkIdOf(fields);
    const repositoryUrl = repositories ? repositoryUrlOf(fields) : null;
    oneSource(fields, repositoryUrl);
    // An install of the marketplace is settled by the Blueprint it is for; a repository has none.
    if (repositoryUrl && optional(fields.install_id) !== null) {
        throw invalid(
            'install_id',
            'install_id goes with a Blueprint (blueprint_id), not with a repository.',
        );
    }
    // Plain text: no control character, trimmed.
    const name =
        typeof fields.name === 'string'
            ? // eslint-disable-next-line no-control-regex
              fields.name.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim()
            : '';
    if (!name || Array.from(name).length > NAME_MAX) {
        throw invalid('name', `name is 1 to ${NAME_MAX} characters.`);
    }
    const autoProvision = optional(fields.auto_provision);
    if (autoProvision !== null && typeof autoProvision !== 'boolean') {
        throw invalid('auto_provision', 'auto_provision, when given, is true or false.');
    }
    const target = optional(fields.target);
    if (target !== null && !(APP_DEPLOY_TARGET_CHOICES as readonly unknown[]).includes(target)) {
        throw invalid(
            'target',
            `target, when given, is one of ${APP_DEPLOY_TARGET_CHOICES.join(', ')}.`,
        );
    }
    return {
        linkId,
        name,
        // Absent is off: nothing is started for a person who is not there to see it.
        autoProvision: autoProvision === true,
        // `none` is the same as leaving it out: nothing is deployed until a target is chosen.
        target: target === null || target === 'none' ? null : (target as AppDeployTargetChoice),
        appEnv: readAppEnv(optional(fields.app_env)),
        blueprintId: optionalText(
            fields,
            'blueprint_id',
            BLUEPRINT_ID,
            'blueprint_id is the id of a Blueprint of the Apps catalog.',
        ),
        repositoryUrl,
        installId: optionalText(
            fields,
            'install_id',
            EVER_PLATFORM_INSTALL_ID_PATTERN,
            'install_id is the id of an install, as Ever Platform issued it.',
        ),
    };
}

function readDeploy(body: unknown): { linkId: string } {
    const fields = objectOf(body, DEPLOY_FIELDS);
    const linkId = linkIdOf(fields);
    const environment = optional(fields.environment);
    // An App has one deployment a person starts: its production one.
    if (environment !== null && environment !== 'production') {
        throw invalid('environment', 'environment, when given, is `production`.');
    }
    return { linkId };
}

type PreviewRequest =
    | { linkId: string; blueprintId: string; repositoryUrl: null }
    | { linkId: string; blueprintId: null; repositoryUrl: string };

function readPreview(body: unknown, repositories: boolean): PreviewRequest {
    const fields = objectOf(body, repositories ? PREVIEW_FIELDS_WITH_REPOSITORY : PREVIEW_FIELDS);
    const linkId = linkIdOf(fields);
    const repositoryUrl = repositories ? repositoryUrlOf(fields) : null;
    oneSource(fields, repositoryUrl);
    if (repositoryUrl) return { linkId, blueprintId: null, repositoryUrl };
    const blueprintId = fields.blueprint_id;
    if (typeof blueprintId !== 'string' || !BLUEPRINT_ID.test(blueprintId)) {
        throw invalid(
            'blueprint_id',
            repositories
                ? 'blueprint_id is the id of a Blueprint of the Apps catalog (or name a repository in repository_url).'
                : 'blueprint_id is the id of a Blueprint of the Apps catalog.',
        );
    }
    return { linkId, blueprintId, repositoryUrl: null };
}

/**
 * The Blueprint of the Apps catalog an inspected repository matched, as the
 * create form takes it (`blueprint.status: matched` with an id); `null` for none.
 */
function matchedBlueprintOf(preview: AppSourceInspectResponse): string | null {
    const blueprint = preview.blueprint;
    return blueprint?.status === 'matched' && typeof blueprint.id === 'string' && blueprint.id
        ? blueprint.id
        : null;
}

/**
 * The Activity row's words for where an App came from: the Blueprint, or the
 * repository the person named and the Blueprint it matched (none when none).
 */
function repositoryMetadata(settled: {
    blueprintId: string | null;
    repository: string | null;
}): Record<string, string | null> {
    if (!settled.repository) return { blueprintId: settled.blueprintId };
    return {
        source: 'repository',
        repository: settled.repository,
        ...(settled.blueprintId ? { blueprintId: settled.blueprintId } : {}),
    };
}

/**
 * The preview's answer: the Blueprint's prompts and the targets, in this
 * route's words. A deploy plugin's id is the installation's own and stays here.
 * `blueprintId` is `null` for a repository that matched no Blueprint.
 */
function previewOf(
    blueprintId: string | null,
    preview: AppSourceInspectResponse,
): EverConnectAppPreview {
    const blueprint: Partial<AppBlueprintPreview> = preview.blueprint ?? {};
    const prompts = (blueprint.prompts ?? [])
        .filter((prompt) => typeof prompt?.name === 'string' && prompt.name)
        .map((prompt) => ({
            name: prompt.name,
            ...(typeof prompt.description === 'string' && prompt.description
                ? { description: prompt.description }
                : {}),
            required: prompt.required === true,
        }));
    const offerOf = (target: Exclude<AppDeployTargetChoice, 'none'>) => {
        const offer = preview.deployTargets?.[target];
        return offer?.available === true &&
            typeof offer.providerId === 'string' &&
            offer.providerId.length > 0
            ? { available: true }
            : {
                  available: false,
                  reason: offer?.reason ?? EVER_CONNECT_APPS_CODES.targetUnavailable,
              };
    };
    const targets: EverConnectAppPreview['targets'] = {
        none: { available: true },
        'your-cluster': offerOf('your-cluster'),
        'ever-works-apps': offerOf('ever-works-apps'),
    };
    return {
        ...(blueprintId ? { blueprint_id: blueprintId } : {}),
        ...(typeof blueprint.name === 'string' && blueprint.name ? { name: blueprint.name } : {}),
        ...(typeof blueprint.version === 'string' && blueprint.version
            ? { version: blueprint.version }
            : {}),
        prompts,
        targets,
        ...(preview.existingAppWork?.id ? { existing_app_id: preview.existingAppWork.id } : {}),
    };
}

/**
 * How the repository becomes the App's own, chosen as the create form chooses
 * it before a person changes anything: the mode the inspection names as the
 * default, in the first account the person can create a repository in. A
 * repository that offers no mode is refused with the reason the inspection
 * gives (`provider_not_connected`, `not_found`, `rate_limited`, …), under the
 * status the creation path gives that reason.
 */
function chooseRelation(preview: AppSourceInspectResponse): {
    mode: AppRepositoryMode;
    targetOwner: string | null;
} {
    const mode = preview.defaultMode;
    if (!mode || !preview.modes[mode]?.available) {
        const reason =
            preview.modes.fork?.reason ?? preview.modes.link?.reason ?? ('not_found' as const);
        throw problem(
            reason === 'in_use_by_another_account'
                ? HttpStatus.CONFLICT
                : reason === 'rate_limited'
                  ? HttpStatus.SERVICE_UNAVAILABLE
                  : HttpStatus.BAD_REQUEST,
            reason,
            'This repository cannot be made into an App for this person right now.',
            preview.retryAfter ? { details: { retryAfter: preview.retryAfter } } : undefined,
        );
    }
    if (mode === 'link') return { mode, targetOwner: null };
    const owner = preview.targetOwners.find((candidate) => candidate.available);
    if (!owner) {
        throw problem(
            HttpStatus.BAD_REQUEST,
            EVER_CONNECT_APPS_CODES.targetOwnerUnavailable,
            'The connected GitHub account cannot create a repository in any of its accounts.',
        );
    }
    return { mode, targetOwner: owner.login };
}

/** The most answers one create carries: more than any Blueprint asks for. */
const APP_ENV_MAX_ANSWERS = 50;
const APP_ENV_NAME = new RegExp(APP_ENV_NAME_PATTERN);

/**
 * `app_env`: the person's answers to the Blueprint's prompts, by name, as the
 * create form sends them (`appEnv`). A name is spelled as an App env name; an
 * answer is text of at most `APP_ENV_VALUE_MAX_BYTES` bytes, and an empty
 * answer is no answer. `null` when nothing is left to keep. A refusal names the
 * field and, for an answer, its name: never the value.
 */
function readAppEnv(value: unknown): Readonly<Record<string, string>> | null {
    if (value === null) return null;
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw invalid(
            'app_env',
            "app_env, when given, is an object of the Blueprint prompts' answers.",
        );
    }
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > APP_ENV_MAX_ANSWERS) {
        throw invalid('app_env', `app_env holds at most ${APP_ENV_MAX_ANSWERS} answers.`);
    }
    const answers: Record<string, string> = {};
    for (const [name, answer] of entries) {
        if (!APP_ENV_NAME.test(name)) {
            throw invalid('app_env', `app_env names match ${APP_ENV_NAME_PATTERN}.`);
        }
        if (typeof answer !== 'string') {
            throw invalid('app_env', `The answer for ${name} is text.`);
        }
        if (Buffer.byteLength(answer, 'utf8') > APP_ENV_VALUE_MAX_BYTES) {
            throw invalid(
                'app_env',
                `The answer for ${name} is longer than ${APP_ENV_VALUE_MAX_BYTES} bytes.`,
            );
        }
        if (answer !== '') answers[name] = answer;
    }
    return Object.keys(answers).length > 0 ? answers : null;
}

/**
 * Only what the Blueprint asks for is answered here: every name in `app_env`
 * must be one of the prompts the inspection shows for it. Another app acting
 * for a person sets nothing else of the App's environment; the rest is the
 * person's own, in Ever Works.
 */
function assertPromptsAsked(
    preview: AppSourceInspectResponse,
    appEnv: Readonly<Record<string, string>> | null,
): void {
    if (!appEnv) return;
    const asked = new Set((preview.blueprint?.prompts ?? []).map((prompt) => prompt.name));
    const unasked = Object.keys(appEnv).filter((name) => !asked.has(name));
    if (unasked.length > 0) {
        throw invalid(
            'app_env',
            `The Blueprint does not ask for ${unasked.sort().slice(0, 10).join(', ')}.`,
        );
    }
}

/**
 * The deploy plugin to create the App with for `target`, as the create form
 * picks it: the one the inspection offers for that target. `null` for no target
 * (`none`). A target the inspection does not offer is refused with the reason it
 * gives (`managed_hosting_unavailable`: Ever Works Apps is not open here;
 * `cluster_target_unavailable`: the person has no cluster deploy provider), as the
 * create form shows it.
 */
function deployProviderOf(
    preview: AppSourceInspectResponse,
    target: AppDeployTargetChoice | null,
): string | null {
    if (!target || target === 'none') return null;
    const offer = preview.deployTargets?.[target];
    if (offer?.available === true && typeof offer.providerId === 'string' && offer.providerId) {
        return offer.providerId;
    }
    throw problem(
        HttpStatus.BAD_REQUEST,
        offer?.reason ?? EVER_CONNECT_APPS_CODES.targetUnavailable,
        target === 'ever-works-apps'
            ? 'Ever Works Apps hosting is not open for this App here; create it with target `none`.'
            : 'No cluster is available to this person here; create the App with target `none` and connect a cluster in Ever Works.',
        { details: { field: 'target' } },
    );
}

/**
 * Where the App runs, as the creation path recorded it (`appSource.deployTarget`,
 * also for an App that already existed); `none` when it says nothing.
 */
function targetOf(created: unknown): AppDeployTargetChoice {
    const recorded = (created as { appSource?: { deployTarget?: unknown } } | null)?.appSource
        ?.deployTarget;
    return (APP_DEPLOY_TARGET_CHOICES as readonly unknown[]).includes(recorded)
        ? (recorded as AppDeployTargetChoice)
        : 'none';
}

/** The Work's description: what the repository says of itself, else the name. */
function descriptionOf(name: string, preview: AppSourceInspectResponse): string {
    const text =
        (preview.repository.description ?? '').trim() || preview.repository.fullName || name;
    return Array.from(text).slice(0, DESCRIPTION_MAX).join('');
}

/** The App's page in Ever Works, in its Organization. */
function appUrl(organization: Pick<Organization, 'slug'>, workId: string): string {
    const base = config.webAppUrl().replace(/\/+$/, '');
    return `${base}/org/${encodeURIComponent(organization.slug)}/works/${encodeURIComponent(workId)}`;
}

function notFound(): HttpException {
    return problem(
        HttpStatus.NOT_FOUND,
        EVER_CONNECT_APPS_CODES.notFound,
        'This App is not found.',
    );
}

/**
 * A refusal of the path underneath, with a code: its own when it has one (the
 * creation path's `{ status: 'error', code, message, details? }`), otherwise
 * `fallback` under the same status and message. Anything that is not a refusal
 * (a fault) is passed on untouched.
 */
function coded(error: unknown, fallback: string): unknown {
    if (!(error instanceof HttpException) || error.getStatus() >= 500) return error;
    const response = error.getResponse();
    const body = (response && typeof response === 'object' ? response : {}) as {
        code?: unknown;
        message?: unknown;
        details?: unknown;
    };
    if (typeof body.code === 'string' && body.code) return error;
    const message = Array.isArray(body.message)
        ? body.message.map(String).join('; ')
        : typeof body.message === 'string'
          ? body.message
          : error.message;
    return problem(error.getStatus(), fallback, message);
}
