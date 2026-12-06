import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import { GitFacadeService } from '../../facades/git.facade';
import { Work } from '../../entities/work.entity';
import { User } from '../../entities/user.entity';
import {
    DataRepository,
    RuntimeYamlCompatibilityError,
    SITE_CONTENT_FILE,
} from './data-repository';
import type { IDataConfig, PRUpdate } from './data-repository';
import { slugifyText } from '../../utils/text.utils';
import type { Identifiable, ItemData, Category, Collection, Tag } from '@ever-works/contracts';
import { workKindHasRepository } from '@ever-works/contracts';
import { workHasDirectoryDataCache } from './data-cache-kind';
import {
    CreateItemsGeneratorDto,
    GenerationMethod,
    ItemsGeneratorMetrics,
} from '../../items-generator/dto';
import { format } from 'date-fns';
import { GenerateStatusType } from '../../entities/types';
import { LEGAL_NOTICE, LICENSE_TEXT } from './texts';
import { WorkOperationsService } from '@src/work-operations';
import { getWorkOwner } from '../../utils/work.utils';
import pMap from 'p-map';
import { config } from '../../config';
import { PipelineOrchestratorService } from '../../pipeline';
import { buildWorkChangelog } from '../../utils/work-changelog.utils';
import { cloneFreshRepository } from '../../utils/fresh-repository-clone.utils';
import { assertCreatedRepositoryTarget } from '../../utils/git-repository.utils';
import { extractPipelineUsageMetrics } from '../../utils/metrics.util';
import type {
    WorkReference,
    GenerationRequest,
    ExistingItems as PluginExistingItems,
    PipelineResult,
    PipelineProgress,
    ReferenceEntry,
    FacadeOptions,
} from '@ever-works/plugin';
import { CategoryIconService } from '../../services/category-icon';
import { mergeReferences } from '@ever-works/plugin';
import type { WorkHistoryChangeEntry } from '@ever-works/contracts/api';
import type { GenerationLogCollector } from './generation-log-collector';
import { throwIfGenerationCancelled } from '@src/utils';
import { WorksConfigWriterService } from '@src/works-config/services/works-config-writer.service';
import { worksConfigSpecSource } from '@src/works-config/works-config-spec';
import type { ResolvedWorksConfig } from '@src/works-config/services/works-config.service';
import { redactSecrets } from '../../utils/secret-scan';
import { PullRequestGateService } from '../../policy/pull-request-gate.service';
import { SiteContentGeneratorService } from '../site-content/site-content-generator.service';
import { isSiteContentProfile, resolveGenerationProfile } from '../site-content/generation-profile';
import { readEntriesPerRun, type EntriesPerRunSource } from '../site-content/entries-per-run';
import { SITE_CONTENT_OUTPUT_KEY, type SiteContent } from '../site-content/site-content.types';
import { STORE_DATA_CONFIG, withStoreCatalogBrief, withStorePrices } from './store-catalog';

const PARALLEL_WRITE_CONCURRENCY = 10;

// Security (markdown-link breakout): `item.source_url` is populated by the
// AI pipeline from externally-fetched, attacker-controllable web content and
// is interpolated into a Markdown link in BOTH the link text `[...]` and the
// link destination `(...)`. A hostile value (e.g. `https://x) <script>` or a
// `javascript:`/`data:` URI) would otherwise terminate the link early and
// inject extra Markdown/HTML when this body is later rendered. Mirror the
// house pattern from ReadmeBuilder (markdown-generator): only emit http(s)
// destinations (anything else collapses to an inert `#`), percent-encode the
// few chars that break out of `(...)`, and escape Markdown control chars in
// the visible link text. Benign http(s) URLs contain none of these and pass
// through byte-for-byte unchanged. (Stored XSS via the broader markdown body /
// name / description is intentionally NOT escaped here — that belongs at the
// HTML render layer; see this file's audit note.)
const escapeMarkdownInline = (value: string): string =>
    String(value ?? '').replace(/[\\`[\]]/g, '\\$&');

const sanitizeMarkdownUrl = (value: string): string => {
    const raw = String(value ?? '');
    let parsed: URL;
    try {
        parsed = new URL(raw);
    } catch {
        return '#';
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return '#';
    }
    return raw.replace(/[()<>\s]/g, encodeURIComponent);
};

const DEFAULT_ITEM_MARKDOWN = (item: ItemData) => {
    const linkText = escapeMarkdownInline(item.source_url);
    const linkUrl = sanitizeMarkdownUrl(item.source_url);
    return `# ${item.name}\n\n${item.description}\n\n[${linkText}](${linkUrl})`;
};

export type InitializeErrorCode =
    | 'CLONE_FAILED'
    | 'REPO_CREATE_FAILED'
    | 'DATA_REPO_FAILED'
    | 'GENERATION_FAILED'
    | 'PUSH_FAILED';

export type InitializeError = {
    code: InitializeErrorCode;
    message: string;
    cause?: Error;
};

export type GenerationStats = {
    newItemsCount: number;
    updatedItemsCount: number;
    totalItemsCount: number;
    metrics?: ItemsGeneratorMetrics;
    changelog?: ReturnType<typeof buildWorkChangelog>;
};

/**
 * Snapshot of the cache columns `refreshDataCache` populated on the
 * Work row. Each field is `null` when the corresponding read off the
 * data repo failed (e.g. missing YAML, transient git error).
 */
export type RefreshedDataCache = {
    configCache: IDataConfig | null;
    companyWebsite: string | null;
    categoriesCount: number | null;
    tagsCount: number | null;
    comparisonsCount: number | null;
    itemsCount: number | null;
};

const getWorkDefaultDataConfig = (work: Work): Partial<IDataConfig> => ({
    company_name: work.name || work.slug,
    // A store's items are products (labels the directory template shows).
    ...(resolveGenerationProfile(work.kind) === 'store' ? STORE_DATA_CONFIG : {}),
});

/**
 * Does this clone failure (or anything in its `cause` chain) say the remote
 * repository was not found? Matches isomorphic-git's `HttpError` with status
 * 404 (`HTTP Error: 404 Not Found`) and `RepositoryNotReadyError`
 * (`code: 'repository_not_ready'`). Auth failures (401/403) and every other
 * error are NOT a missing repository.
 */
export const isRepositoryNotFoundError = (error: unknown): boolean => {
    const seen = new Set<unknown>();
    let current: unknown = error;
    while (current && typeof current === 'object' && !seen.has(current)) {
        seen.add(current);
        const candidate = current as {
            code?: unknown;
            message?: unknown;
            data?: { statusCode?: unknown };
            cause?: unknown;
        };
        if (candidate.code === 'repository_not_ready') return true;
        if (candidate.code === 'HttpError' && candidate.data?.statusCode === 404) return true;
        if (
            typeof candidate.message === 'string' &&
            /\bHTTP Error: 404\b/i.test(candidate.message)
        ) {
            return true;
        }
        current = candidate.cause;
    }
    return false;
};

export type InitializeResult =
    | {
          success: true;
          prUpdate: PRUpdate | null;
          stats: GenerationStats;
          hasExistingItems: boolean;
          warnings?: string[];
          /**
           * A content kind's site copy was written (`site.yml`). A landing page
           * has no items, so this — not an item count — is what tells the
           * orchestrators its website needs generating.
           */
          siteContentWritten?: boolean;
      }
    | {
          success: false;
          error: InitializeError;
          hasExistingItems?: boolean;
          warnings?: string[];
      };

type UpdateMarkdownTemplateResult = {
    updated: boolean;
    reason?: 'not_initialized' | 'no_changes';
    message?: string;
};

@Injectable()
export class DataGeneratorService {
    private readonly logger = new Logger(DataGeneratorService.name);

    constructor(
        private readonly gitFacade: GitFacadeService,
        private readonly pipelineOrchestrator: PipelineOrchestratorService,
        private readonly workOperations: WorkOperationsService,
        private readonly worksConfigWriter: WorksConfigWriterService,
        private readonly categoryIconService: CategoryIconService,
        // Quality gates (audit W3 M3) — @Optional() and APPENDED LAST so
        // existing positional constructions keep working; absent behaves as
        // `checksPolicy: 'off'`, i.e. the pre-gate behaviour.
        @Optional() private readonly prGate?: PullRequestGateService,
        // Kind-aware generation — @Optional() and APPENDED LAST for the same
        // reason. Every module that hosts this service provides it; absent,
        // every kind runs the item pipeline (the pre-switch behaviour).
        @Optional() private readonly siteContentGenerator?: SiteContentGeneratorService,
    ) {}

    /**
     * Quality gates (audit W3 M3) — may this generation open its update PR?
     *
     * The branch is already committed and pushed when this runs, so a
     * refusal only withholds the pull request: it logs loudly and leaves
     * `lastPullRequest` untouched, which is what makes the caller's
     * `prUpdate: null` an honest answer rather than a silent drop.
     */
    private async prAllowed(work: Work, cwd: string): Promise<boolean> {
        if (!this.prGate) return true;
        const decision = await this.prGate.evaluate({
            work,
            cwd,
            context: `data-generator work=${work.id}`,
        });
        if (decision.allowed) return true;
        this.logger.error(
            `No pull request opened for ${work.slug}: the Work's quality gate is ` +
                `'${decision.gateStatus}'. ${decision.reason ?? ''} ` +
                `The generated changes are committed and pushed on their branch.`,
        );
        return false;
    }

    private getWorkOwner(work: Work): User {
        return getWorkOwner(work);
    }

    private runtimeCertificationFailure(error: unknown): InitializeError {
        const cause = error instanceof Error ? error : new Error(String(error));

        return {
            code: 'DATA_REPO_FAILED',
            message:
                error instanceof RuntimeYamlCompatibilityError
                    ? error.message
                    : 'Failed to certify data repository for runtime compatibility',
            cause,
        };
    }

    async initialize(
        work: Work,
        user: User,
        createItemsGeneratorDto: CreateItemsGeneratorDto,
        options?: {
            tryResume?: boolean;
            logCollector?: GenerationLogCollector;
            signal?: AbortSignal;
            worksConfig?: ResolvedWorksConfig | null;
        },
    ): Promise<InitializeResult> {
        this.logger.debug(
            `Initializing data repository for work: ${JSON.stringify(createItemsGeneratorDto)}`,
        );

        const throwIfCancelled = () => throwIfGenerationCancelled(options?.signal);

        let existingData = {
            existingItems: [],
            existingCategories: [],
            existingTags: [],
            existingCollections: [],
            existingReferences: [],
            existingConfig: null,
        };
        let existingItemsBeforeGeneration: ItemData[] = [];
        // The data repository's `.works/works.yml` as it stood before this run
        // (a recreate reads it too, though it then generates from nothing).
        let storedWorksConfig: EntriesPerRunSource | null = null;

        // Get existing data if available. Generation must use the strict YAML
        // contract of the generated website even though ordinary legacy reads
        // remain tolerant of duplicate keys.
        try {
            if (createItemsGeneratorDto.generation_method === GenerationMethod.CREATE_UPDATE) {
                existingData = await this.getExistingData(work, user, {
                    requireRuntimeCompatibility: true,
                });
                existingItemsBeforeGeneration = existingData.existingItems;
                storedWorksConfig = existingData.existingConfig;
            } else if (createItemsGeneratorDto.generation_method === GenerationMethod.RECREATE) {
                // Recreate intentionally replaces the old corpus, so retain
                // tolerant reads here to keep it available as a repair path.
                const previous = await this.getExistingData(work, user);
                existingItemsBeforeGeneration = previous.existingItems;
                storedWorksConfig = previous.existingConfig;
            }
        } catch (error) {
            this.logger.error('Data repository failed runtime YAML certification', error);
            return {
                success: false,
                error: this.runtimeCertificationFailure(error),
                warnings: [],
            };
        }

        throwIfCancelled();

        // A landing page has no items: its stored copy (`site.yml`, read only for
        // a content kind) is what makes a run an update — so update-with-PR and the
        // README/LICENSE/template preservation apply to it as to an items run.
        const existed =
            existingData.existingItems.length > 0 ||
            (existingData as { hasSiteContent?: boolean }).hasSiteContent === true;

        const logCollector = options?.logCollector;

        // A content kind's per-run count from `works.yml`, by the rule the writer
        // keeps the file by: the data repository's own `spec` once it has one, an
        // imported file's only to seed one without (so a re-sync whose source
        // says otherwise writes the same count as the runs before and after it).
        const profile = resolveGenerationProfile(work.kind);
        let entriesPerRun: number | undefined;
        if (isSiteContentProfile(profile)) {
            // A works_config import or re-sync runs without a generation method,
            // so nothing above read the stored file; the rule still needs it.
            if (options?.worksConfig && !createItemsGeneratorDto.generation_method) {
                storedWorksConfig = (await this.getExistingData(work, user)).existingConfig;
            }
            entriesPerRun = readEntriesPerRun(
                profile,
                worksConfigSpecSource(storedWorksConfig, options?.worksConfig, work.kind),
            );
        }

        // Execute pipeline to generate items
        const pipelineResult = await this.executePipeline(
            work,
            user,
            createItemsGeneratorDto,
            existingData,
            (progress) => {
                this.onGenerationProgress(progress, work, logCollector);
            },
            options?.tryResume,
            logCollector ? (entry) => logCollector.log(entry) : undefined,
            options?.signal,
            entriesPerRun,
        );

        if (!pipelineResult) {
            return {
                success: false,
                error: {
                    code: 'GENERATION_FAILED' as const,
                    message: 'Pipeline execution returned no result',
                    cause: new Error('Pipeline execution returned no result'),
                },
                warnings: [],
            };
        }

        const warnings = pipelineResult.warnings?.slice();

        // If pipeline failed or no items were generated, handle appropriately
        if (!pipelineResult.success) {
            return {
                success: false,
                error: {
                    code: 'GENERATION_FAILED' as const,
                    // The error's own message, not `toString()`: that prefixes the name
                    // ("AI_APICallError: …"), and the generation orchestrator then appends the
                    // cause's message again, so the Work read the provider's text twice behind it.
                    // An Error without a message is still named by `toString()` (its name).
                    message:
                        (pipelineResult.error instanceof Error
                            ? pipelineResult.error.message || pipelineResult.error.toString()
                            : pipelineResult.error?.toString()) || 'Pipeline execution failed',
                    cause:
                        pipelineResult.error instanceof Error
                            ? pipelineResult.error
                            : new Error(String(pipelineResult.error)),
                },
                warnings,
            };
        }

        throwIfCancelled();

        // A content kind's site copy (landing page, blog, …) — never present for a directory.
        const siteContent = this.extractSiteContent(work, pipelineResult);

        // If no items were generated, we don't need to do anything else — unless
        // the run wrote site copy (a landing page has no items at all).
        if (pipelineResult.outputs.items.length === 0 && !siteContent) {
            const generatedReferences = this.extractPipelineReferences(pipelineResult);
            if (generatedReferences.length > 0) {
                await this.persistReferencesToExistingDataRepository(
                    work,
                    user,
                    generatedReferences,
                    existingData.existingReferences,
                );
            }

            const stats: GenerationStats = {
                newItemsCount: 0,
                updatedItemsCount: 0,
                totalItemsCount: 0,
                metrics: this.convertPipelineMetrics(pipelineResult),
            };

            return { success: true, prUpdate: null, stats, warnings, hasExistingItems: existed };
        }

        const {
            categories: newCategories,
            items: newItems,
            tags: newTags,
            collections: newCollections,
        } = pipelineResult.outputs;
        const { existingCategories, existingTags, existingCollections } = existingData;
        const existingReferences = existingData.existingReferences;

        this.logger.debug(
            `Generated ${newCategories.length} categories, ${newItems.length} items, ${newTags.length} tags, ${newCollections.length} collections.`,
        );

        const description = `machine-readable data for ${work.slug}`;

        // Use work owner's credentials (they set up the repos)
        // but use current user as committer for attribution
        const workOwner = this.getWorkOwner(work);
        const committer = work.resolveCommitter(user);
        const owner = work.getRepoOwner();
        const repo = work.getDataRepo();

        throwIfCancelled();

        // Creating repository
        const createdRepository = assertCreatedRepositoryTarget(
            await this.gitFacade.createRepository(
                {
                    name: repo,
                    description,
                    organization: work.organization ? owner : undefined,
                    isPrivate: true,
                },
                {
                    userId: workOwner.id,
                    providerId: work.gitProvider,
                    workId: work.id,
                },
            ),
            owner,
            repo,
            'Data repository',
        );

        this.logger.log(`Successfully created repository: ${createdRepository.fullName}`);
        throwIfCancelled();

        // Cloning repository
        let dest: string;
        try {
            dest = await cloneFreshRepository(
                this.gitFacade,
                {
                    owner: createdRepository.owner,
                    repo: createdRepository.name,
                    committer,
                    userId: workOwner.id,
                    providerId: work.gitProvider,
                    workId: work.id,
                },
                this.logger,
            );
        } catch (err) {
            this.logger.error('Failed to clone repository', err);
            return {
                success: false,
                error: {
                    code: 'CLONE_FAILED' as const,
                    message: `Failed to clone repository ${createdRepository.fullName}`,
                    cause: err instanceof Error ? err : new Error(String(err)),
                },
                warnings,
            };
        }

        let data: DataRepository;
        try {
            data = await DataRepository.create(dest, getWorkDefaultDataConfig(work));
        } catch (err) {
            this.logger.error('Failed to create data repository', err);
            return {
                success: false,
                error: {
                    code: 'DATA_REPO_FAILED' as const,
                    message: 'Failed to create data repository from cloned work',
                    cause: err instanceof Error ? err : new Error(String(err)),
                },
                warnings,
            };
        }

        this.logger.log(`Cloned repository to ${dest}`);
        throwIfCancelled();

        try {
            // Ensure works exist
            await data.ensureWorksExist();
            await data.ensureDefaultConfig();

            // Name of the new branch if we are in update mode
            let newBranchName: string | null = null;

            const isRecreate =
                createItemsGeneratorDto.generation_method === GenerationMethod.RECREATE;

            const isUpdate =
                createItemsGeneratorDto.generation_method === GenerationMethod.CREATE_UPDATE;
            const shouldCreatePR = createItemsGeneratorDto.update_with_pull_request;

            const provider = work.gitProvider;
            const defaultBranch = await this.gitFacade
                .getMainBranch(provider, dest)
                .catch((err) => {
                    this.logger.error('Failed to get main branch', err);
                    return null;
                });

            // Determine branching strategy
            if (shouldCreatePR && (isRecreate || (existed && isUpdate))) {
                // Ensure we are on main before creating a new branch
                if (defaultBranch) {
                    await this.gitFacade
                        .switchBranch(provider, dest, defaultBranch)
                        .catch((err) => {
                            this.logger.error('Failed to switch to main branch', err);
                        });
                }

                newBranchName = `update-${Date.now()}`;
                await this.gitFacade.switchBranch(provider, dest, newBranchName, true);
                this.logger.log(`Created and switched to new branch: ${newBranchName}`);
            } else if (isRecreate) {
                // If Recreate and NO PR, switch to main
                this.logger.log('Recreating repository on main branch');
                if (defaultBranch) {
                    await this.gitFacade
                        .switchBranch(provider, dest, defaultBranch)
                        .catch((err) => {
                            this.logger.error('Failed to switch to main branch', err);
                        });
                }
            }

            // Clear files if we are recreating
            if (isRecreate) {
                this.logger.log('Recreating repository, clearing existing files');
                await data.resetFiles();
            }

            const mergedCategories = this.merge(existingCategories, [
                ...newCategories,
            ]) as Category[];
            const mergedCollections = this.merge(existingCollections, [
                ...newCollections,
            ]) as Collection[];

            // Auto-generate SVG icons for any category/collection that
            // doesn't already have one. Opt-out via pluginConfig flag.
            const facadeOptions: FacadeOptions = { userId: user.id, workId: work.id };
            const enrichedCategories = await this.maybeEnrichCategoryIcons(
                mergedCategories,
                createItemsGeneratorDto,
                facadeOptions,
            );
            const enrichedCollections = await this.maybeEnrichCollectionIcons(
                mergedCollections,
                createItemsGeneratorDto,
                facadeOptions,
            );

            const promises = [
                data.writeCategories(enrichedCategories),
                data.writeTags(this.merge(existingTags, [...newTags])),
                data.writeCollections(enrichedCollections),
            ];

            const generatedReferences = this.extractPipelineReferences(pipelineResult);
            if (generatedReferences.length > 0) {
                promises.push(
                    data.writeReferences(mergeReferences(existingReferences, generatedReferences)),
                );
            }

            if (siteContent) {
                promises.push(data.writeSiteContent(this.redactSiteContent(work, siteContent)));
            } else {
                // A run that keeps the stored copy (an update of a blog, website or
                // knowledge base) still keeps its `kind` in step with the Work.
                promises.push(this.alignStoredSiteContentKind(work, data));
            }

            const { title: prTitle, body: prBody } = this.getPRDetails(work);

            const isNewOrRecreate =
                !existed || createItemsGeneratorDto.generation_method === GenerationMethod.RECREATE;

            /**
             * Rewrite meta files only if we are creating new repository or we are recreating it
             */
            if (isNewOrRecreate) {
                const defaultReadme = await this.getDefaultReadme(work);
                promises.push(data.writeReadme(defaultReadme), data.writeLicense(LICENSE_TEXT));
            }

            // Write markdown template if new/recreate OR if creating a PR branch
            if (isNewOrRecreate || newBranchName) {
                promises.push(
                    data.writeMarkdownTemplate(this.getHeader(work), this.getFooter(work)),
                );
            }

            // Build metadata - store the request data for scheduled runs
            // Plugin config is stored as-is; plugins handle their own defaults
            const metadata: Record<string, unknown> = {
                last_request_data: createItemsGeneratorDto,
            };

            // Only set initial_prompt if it doesn't exist yet (first creation)
            if (!existingData.existingConfig?.metadata?.initial_prompt) {
                metadata.initial_prompt = createItemsGeneratorDto.prompt;
            }

            if (newBranchName) {
                metadata.pr_update = {
                    branch: newBranchName,
                    title: prTitle,
                    body: prBody,
                };
            }

            promises.push(
                data.mergeConfig({
                    version: await data.getNextVersion(),
                    metadata,
                }),
            );

            // write categories, tags, readme, license, config, markdown template
            await Promise.all(promises);
            await this.worksConfigWriter.writeToDataRepository({
                work,
                dataRepository: data,
                request: createItemsGeneratorDto,
                importedWorksConfig: options?.worksConfig,
                initialPrompt:
                    existingData.existingConfig?.metadata?.initial_prompt ??
                    createItemsGeneratorDto.prompt,
            });
            throwIfCancelled();

            // Commit changes
            await this.gitFacade.addAll(provider, data.dir);

            await this.gitFacade.commit(
                provider,
                data.dir,
                existed ? 'update items' : 'init repository',
                work.resolveCommitter(user),
            );

            this.logger.debug('files written and committed.');

            // Items already have markdown from pipeline - write to disk
            this.logger.debug(`Writing ${newItems.length} items to disk...`);

            const existingSlugSet = new Set(
                (existingData.existingItems || []).map((item) =>
                    slugifyText(item.slug || item.name),
                ),
            );
            const existingItemsBySlug = new Map(
                (existingData.existingItems || []).map((item) => [
                    slugifyText(item.slug || item.name),
                    item,
                ]),
            );

            // A `price` is written for a store's products only (`withStorePrices`
            // set it); any other kind's items never carry one, even when a
            // pipeline returns the key.
            const writesPrice = resolveGenerationProfile(work.kind) === 'store';

            // Prepare items with slugs and count new vs updated
            // Create mutable copies since pipeline returns readonly items
            const itemsWithSlugs: ItemData[] = newItems.map((item) => {
                // Create mutable copies of arrays from readonly source
                const category: string | string[] = Array.isArray(item.category)
                    ? [...(item.category as readonly string[])]
                    : (item.category as string);

                const tags: string[] | Tag[] = (item.tags as readonly (string | Tag)[]).every(
                    (t): t is string => typeof t === 'string',
                )
                    ? [...(item.tags as readonly string[])]
                    : [...(item.tags as readonly Tag[])];

                const mutableItem: ItemData = {
                    name: item.name,
                    description: item.description,
                    source_url: item.source_url,
                    slug: slugifyText(item.slug || item.name),
                    category,
                    tags,
                    collection: item.collection,
                    featured: item.featured,
                    order: item.order,
                    markdown: item.markdown,
                    badges: item.badges,
                    brand: item.brand,
                    brand_logo_url: item.brand_logo_url,
                    images: item.images ? [...item.images] : undefined,
                    health: existingItemsBySlug.get(slugifyText(item.slug || item.name))?.health,
                    source_validation: existingItemsBySlug.get(slugifyText(item.slug || item.name))
                        ?.source_validation,
                    // A store product's price (`withStorePrices`); no key for an item without one.
                    ...(writesPrice && typeof item.price === 'string' && item.price.trim()
                        ? { price: item.price }
                        : {}),
                };
                return mutableItem;
            });

            const newItemsCount = itemsWithSlugs.filter(
                (item) => !existingSlugSet.has(item.slug!),
            ).length;

            const updatedItemsCount = itemsWithSlugs.length - newItemsCount;
            const changelogEntries: WorkHistoryChangeEntry[] = itemsWithSlugs.map((item) => ({
                entityType: 'item',
                action: existingSlugSet.has(item.slug!) ? 'updated' : 'added',
                name: item.name,
                slug: item.slug,
            }));

            if (isRecreate && existingItemsBeforeGeneration.length > 0) {
                const generatedSlugSet = new Set(itemsWithSlugs.map((item) => item.slug!));
                const removedEntries = existingItemsBeforeGeneration
                    .filter((item) => {
                        const slug = slugifyText(item.slug || item.name);
                        return !generatedSlugSet.has(slug);
                    })
                    .map((item): WorkHistoryChangeEntry => ({
                        entityType: 'item',
                        action: 'removed',
                        name: item.name,
                        slug: slugifyText(item.slug || item.name),
                    }));

                changelogEntries.push(...removedEntries);
            }

            await pMap(
                itemsWithSlugs,
                (item) => {
                    return this.writeItemToDisk(data, item).catch((err) => {
                        this.logger.error(`Failed to write item ${item.slug}`, err);
                    });
                },
                { concurrency: PARALLEL_WRITE_CONCURRENCY },
            );
            throwIfCancelled();

            // Batch commit all items at once
            if (newItems.length > 0) {
                await this.gitFacade.addAll(provider, data.dir);
                const commitMessage =
                    newItemsCount > 0
                        ? `add ${newItemsCount} new item${newItemsCount > 1 ? 's' : ''}${updatedItemsCount > 0 ? `, update ${updatedItemsCount}` : ''}`
                        : `update ${updatedItemsCount} item${updatedItemsCount > 1 ? 's' : ''}`;

                await this.gitFacade.commit(
                    provider,
                    data.dir,
                    commitMessage,
                    work.resolveCommitter(user),
                );

                this.logger.debug(`Batch committed ${newItems.length} items`);
            }

            // Push changes
            await this.gitFacade.push(
                { dir: dest },
                {
                    userId: workOwner.id,
                    providerId: work.gitProvider,
                    workId: work.id,
                },
            );
            this.logger.log(`All processed and pushed to ${work.getRepoOwner()}/${repo}`);

            // The Work's item count: the items its data repository holds now,
            // counted on the checkout this run just pushed. Not this run's
            // items plus the existing ones it could read: an existing item
            // that does not read made that "none" (and an updated item was
            // counted twice), which stored 6, the items of one run, for a
            // directory of 4,239.
            const itemsCount = await this.countDataRepositoryItems(data, work);
            if (itemsCount !== null) {
                await this.workOperations.updateWork(work.id, { itemsCount });
            }

            // Refresh the denormalised cache columns (counts + parsed
            // config) so the Overview / Generator dashboard tabs can
            // render straight from Postgres on the next page load,
            // without re-cloning the data repo we just pushed to.
            await this.refreshDataCache(work, user);

            // Persist domain type if detected and not manually set
            if (pipelineResult.outputs.domainAnalysis && !work.domainTypeManuallySet) {
                await this.workOperations.updateWork(work.id, {
                    domainType: pipelineResult.outputs.domainAnalysis.domain_type,
                    domainTypeConfidence: pipelineResult.outputs.domainAnalysis.confidence,
                });
            }

            const stats: GenerationStats = {
                newItemsCount,
                updatedItemsCount,
                totalItemsCount: newItems.length,
                metrics: this.convertPipelineMetrics(pipelineResult),
                changelog: buildWorkChangelog(changelogEntries),
            };

            let prUpdate: PRUpdate | null = null;

            // create PR if we are in update mode and branch was created
            if (newBranchName && defaultBranch && (await this.prAllowed(work, dest))) {
                const pr = await this.gitFacade.createPullRequest(
                    {
                        owner: work.getRepoOwner(),
                        repo: repo,
                        head: newBranchName,
                        base: defaultBranch,
                        title: prTitle,
                        body: prBody,
                    },
                    {
                        userId: workOwner.id,
                        providerId: work.gitProvider,
                        workId: work.id,
                    },
                );

                prUpdate = {
                    branch: newBranchName,
                    title: prTitle,
                    body: prBody,
                    number: pr.number,
                    url: pr.url,
                };

                // Save PR details to the work
                await this.workOperations.updateLastPullRequest(work.id, {
                    data: {
                        branch: newBranchName,
                        title: prTitle,
                        body: prBody,
                        number: pr.number,
                        url: pr.url,
                    },
                });

                this.logger.log(
                    `Successfully created and pushed data repository - created PR ${newBranchName} to ${defaultBranch}`,
                );
            } else {
                this.logger.log(
                    `Successfully created and pushed data repository - initialized with ${newItems.length} items.`,
                );
            }

            const result: InitializeResult = {
                success: true,
                prUpdate,
                stats,
                hasExistingItems: existed,
                warnings,
            };
            if (siteContent) {
                result.siteContentWritten = true;
            }
            return result;
        } catch (err) {
            this.logger.error('Failed to initialize data repository', err);
            return {
                success: false,
                error: {
                    code: 'GENERATION_FAILED' as const,
                    message: 'Failed to complete data repository initialization',
                    cause: err instanceof Error ? err : new Error(String(err)),
                },
                warnings,
            };
        }
    }

    async updateMarkdownTemplate(work: Work, user: User): Promise<UpdateMarkdownTemplateResult> {
        // Use work owner's credentials (they set up the repos)
        const workOwner = this.getWorkOwner(work);
        const committer = work.resolveCommitter(user);
        const owner = work.getRepoOwner();
        const repo = work.getDataRepo();

        const repoExists = await this.gitFacade
            .repositoryExists(owner, repo, {
                userId: workOwner.id,
                providerId: work.gitProvider,
                workId: work.id,
            })
            .catch((error) => {
                this.logger.error(
                    `Failed to verify repository ${owner}/${repo} existence`,
                    error.message,
                );
                throw error;
            });

        if (!repoExists) {
            this.logger.warn(
                `Data repository ${owner}/${repo} not initialized. Skipping README template update.`,
            );
            return {
                updated: false,
                reason: 'not_initialized',
                message: 'Data repository is not initialized yet. Run a generation first.',
            };
        }

        const dest = await this.gitFacade.cloneOrPull(
            { owner, repo, committer },
            {
                userId: workOwner.id,
                providerId: work.gitProvider,
                workId: work.id,
            },
        );

        const dataRepo = await DataRepository.create(dest, getWorkDefaultDataConfig(work));

        await dataRepo.ensureWorksExist();

        await dataRepo.writeMarkdownTemplate(this.getHeader(work), this.getFooter(work));

        const changes = await this.gitFacade.getStatus(work.gitProvider, dataRepo.dir);
        const hasChanges = changes.length > 0;

        if (!hasChanges) {
            this.logger.log(`No README template changes detected for ${work.slug}`);
            return {
                updated: false,
                reason: 'no_changes',
                message: 'README template already up to date.',
            };
        }

        await this.gitFacade.addAll(work.gitProvider, dataRepo.dir);
        await this.gitFacade.commit(
            work.gitProvider,
            dataRepo.dir,
            'update README template',
            committer,
        );

        await this.gitFacade.push(
            { dir: dest },
            {
                userId: workOwner.id,
                providerId: work.gitProvider,
                workId: work.id,
            },
        );

        return {
            updated: true,
            message: 'README template updated successfully.',
        };
    }

    /**
     * Remove repository for a work
     * @param _user - Unused, kept for API consistency with other generator services
     */
    async removeRepository(work: Work, _user: User): Promise<void> {
        // Use work owner's credentials (they set up the repos)
        const workOwner = this.getWorkOwner(work);
        const repo = work.getDataRepo();

        try {
            // Delete the repository
            await this.gitFacade.deleteRepository(work.getRepoOwner(), repo, {
                userId: workOwner.id,
                providerId: work.gitProvider,
                workId: work.id,
            });

            this.logger.log(`Successfully deleted data repository: ${work.getRepoOwner()}/${repo}`);
        } catch (error) {
            this.logger.error(
                `Failed to delete data repository ${work.getRepoOwner()}/${repo}:`,
                error,
            );
            throw error;
        }
    }

    public async cleanup(work: Work) {
        const dataDir = await this.gitFacade.getLocalDir(
            work.gitProvider,
            work.getRepoOwner(),
            work.getDataRepo(),
        );

        return DataRepository.create(dataDir, getWorkDefaultDataConfig(work)).then((data) =>
            data.cleanup(),
        );
    }

    /**
     * Get existing items from the repository
     */

    async getItems(work: Work, user: User) {
        return (await this.getExistingData(work, user)).existingItems;
    }

    async getCategoriesTags(work: Work, user: User) {
        const data = await this.repositoryData(work, user);

        const [categories, tags, collections] = await Promise.all([
            data.getCategories(),
            data.getTags(),
            data.getCollections(),
        ]);

        return {
            categories,
            tags,
            collections,
        };
    }

    /**
     * Save categories to the data repository and push changes
     */
    async saveCategories(work: Work, user: User, categories: Category[]) {
        const workOwner = this.getWorkOwner(work);
        const committer = work.resolveCommitter(user);
        const repo = work.getDataRepo();

        const dest = await this.gitFacade.cloneOrPull(
            { owner: work.getRepoOwner(), repo, committer },
            {
                userId: workOwner.id,
                providerId: work.gitProvider,
                workId: work.id,
            },
        );

        const data = await DataRepository.create(dest, getWorkDefaultDataConfig(work));

        await data.writeCategories(categories);

        await this.gitFacade.addAll(work.gitProvider, data.dir);
        await this.gitFacade.commit(work.gitProvider, data.dir, 'update categories', committer);
        await this.gitFacade.push(
            { dir: dest },
            {
                userId: workOwner.id,
                providerId: work.gitProvider,
                workId: work.id,
            },
        );
    }

    /**
     * Save tags to the data repository and push changes
     */
    async saveTags(work: Work, user: User, tags: Tag[]) {
        const workOwner = this.getWorkOwner(work);
        const committer = work.resolveCommitter(user);
        const repo = work.getDataRepo();

        const dest = await this.gitFacade.cloneOrPull(
            { owner: work.getRepoOwner(), repo, committer },
            {
                userId: workOwner.id,
                providerId: work.gitProvider,
                workId: work.id,
            },
        );

        const data = await DataRepository.create(dest, getWorkDefaultDataConfig(work));

        await data.writeTags(tags);

        await this.gitFacade.addAll(work.gitProvider, data.dir);
        await this.gitFacade.commit(work.gitProvider, data.dir, 'update tags', committer);
        await this.gitFacade.push(
            { dir: dest },
            {
                userId: workOwner.id,
                providerId: work.gitProvider,
                workId: work.id,
            },
        );
    }

    /**
     * Save collections to the data repository and push changes
     */
    async saveCollections(work: Work, user: User, collections: Collection[]) {
        const workOwner = this.getWorkOwner(work);
        const committer = work.resolveCommitter(user);
        const repo = work.getDataRepo();

        const dest = await this.gitFacade.cloneOrPull(
            { owner: work.getRepoOwner(), repo, committer },
            {
                userId: workOwner.id,
                providerId: work.gitProvider,
                workId: work.id,
            },
        );

        const data = await DataRepository.create(dest, getWorkDefaultDataConfig(work));

        await data.writeCollections(collections);

        await this.gitFacade.addAll(work.gitProvider, data.dir);
        await this.gitFacade.commit(work.gitProvider, data.dir, 'update collections', committer);
        await this.gitFacade.push(
            { dir: dest },
            {
                userId: workOwner.id,
                providerId: work.gitProvider,
                workId: work.id,
            },
        );
    }

    async count(work: Work, user: User) {
        const data = await this.repositoryData(work, user);

        const [categories, tags, items, comparisons] = await Promise.allSettled([
            data.getCategories(),
            data.getTags(),
            data.countItems(),
            data.countComparisons(),
        ]);

        const getArrayCount = <T>(
            result: PromiseSettledResult<T[]>,
            label: 'categories' | 'tags',
        ): number => {
            if (result.status === 'fulfilled') {
                return result.value.length;
            }

            this.logger.warn(
                `Failed to count ${label} for work ${work.id}; defaulting to 0.`,
                result.reason instanceof Error ? result.reason.stack : undefined,
            );
            return 0;
        };

        const getNumberCount = (
            result: PromiseSettledResult<number>,
            label: 'items' | 'comparisons',
        ): number => {
            if (result.status === 'fulfilled') {
                return result.value;
            }

            this.logger.warn(
                `Failed to count ${label} for work ${work.id}; defaulting to 0.`,
                result.reason instanceof Error ? result.reason.stack : undefined,
            );
            return 0;
        };

        return {
            items: getNumberCount(items, 'items'),
            categories: getArrayCount(categories, 'categories'),
            tags: getArrayCount(tags, 'tags'),
            comparisons: getNumberCount(comparisons, 'comparisons'),
        };
    }

    async getConfig(work: Work, user: User) {
        const data = await this.repositoryData(work, user);
        return data.getConfig();
    }

    /**
     * Repopulate the denormalised cache columns on `works` (counts +
     * full parsed `.works/works.yml`) from the current state of the
     * data repo. One clone, four parallel reads, one DB write.
     *
     * Called from:
     *   - the generator's final step (after items push) so freshly
     *     generated Works land with the cache primed,
     *   - `updateWebsiteSettings` after a YAML edit is pushed so the
     *     cache stays in sync with the just-saved config, and
     *   - `WorkQueryService.getWork` as a lazy backfill when the
     *     cache columns are still NULL on an existing Work.
     *
     * Errors are swallowed (logged) — the cache is best-effort and
     * read paths must still tolerate NULL columns (e.g. a brand-new
     * Work whose data repo doesn't exist yet, or a transient git
     * outage). Returns `null` in that case.
     */
    async refreshDataCache(work: Work, user: User): Promise<RefreshedDataCache | null> {
        // An App, Repository or Project Work has no directory data repository: its
        // Work Repository is a code repository (or none at all), so cloning it as a
        // directory corpus can only 404 or misread a human's source tree. Answer the
        // documented "no cache" value without a clone and without the WARN line that
        // every `GET /api/works/:id` of such a Work used to log (live e2e, 2026-10-18).
        if (!workHasDirectoryDataCache(work)) {
            return null;
        }
        try {
            const data = await this.repositoryData(work, user);

            const [configResult, categoriesResult, tagsResult, itemsResult, comparisonsResult] =
                await Promise.allSettled([
                    data.getConfig(),
                    data.getCategories(),
                    data.getTags(),
                    data.countItems(),
                    data.countComparisons(),
                ]);

            const configCache = configResult.status === 'fulfilled' ? configResult.value : null;
            const categoriesCount =
                categoriesResult.status === 'fulfilled' ? categoriesResult.value.length : null;
            const tagsCount = tagsResult.status === 'fulfilled' ? tagsResult.value.length : null;
            const itemsCount = itemsResult.status === 'fulfilled' ? itemsResult.value : null;
            const comparisonsCount =
                comparisonsResult.status === 'fulfilled' ? comparisonsResult.value : null;

            const update: Partial<Work> = {};
            if (configCache !== null) {
                update.configCache = configCache as unknown as Work['configCache'];
                if (typeof configCache.company_website === 'string') {
                    update.companyWebsite = configCache.company_website;
                }
            }
            if (categoriesCount !== null) update.categoriesCount = categoriesCount;
            if (tagsCount !== null) update.tagsCount = tagsCount;
            if (comparisonsCount !== null) update.comparisonsCount = comparisonsCount;
            if (itemsCount !== null) update.itemsCount = itemsCount;

            if (Object.keys(update).length > 0) {
                await this.workOperations.updateWork(work.id, update);
            }

            return {
                configCache: (update.configCache ?? null) as IDataConfig | null,
                companyWebsite: update.companyWebsite ?? null,
                categoriesCount: update.categoriesCount ?? null,
                tagsCount: update.tagsCount ?? null,
                comparisonsCount: update.comparisonsCount ?? null,
                itemsCount: update.itemsCount ?? null,
            };
        } catch (error) {
            this.logger.warn(
                `Failed to refresh data cache for work ${work.id}: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
            return null;
        }
    }

    /**
     * Returns a lightweight snapshot of the data repository for sync purposes.
     * Uses the shared repositoryData() helper to respect cloning/pulling patterns.
     *
     * `itemsCount` is the repository's item directories, counted without
     * parsing a single item, so the sync stores the real count of a Work whose
     * stored one is stale (a past run's) even when an item does not read. It
     * used to be the length of every item parsed, where one unreadable item
     * turned the count into 0. `null` when the items cannot be counted: the
     * sync then leaves the stored count alone.
     */
    async getDataSyncSnapshot(work: Work, user: User) {
        const data = await this.repositoryData(work, user);

        const [itemsCount, config, markdownTemplate] = await Promise.all([
            this.countDataRepositoryItems(data, work),
            data.getConfig().catch(() => null),
            data.readMarkdownTemplate().catch(() => null),
        ]);

        return {
            itemsCount,
            prUpdate: config?.metadata?.pr_update,
            readmeTemplate: markdownTemplate,
        };
    }

    /**
     * How many items a data repository checkout holds: its non-empty item
     * directories ({@link DataRepository.countItems}), counted without reading
     * the items, so one item whose YAML does not parse, or a directory whose
     * name is not a slug, is still counted instead of making the whole count
     * "none". `null` when the checkout cannot be counted, so the caller keeps
     * the stored count instead of writing a wrong one.
     */
    private async countDataRepositoryItems(
        data: DataRepository,
        work: Work,
    ): Promise<number | null> {
        try {
            return await data.countItems();
        } catch (error) {
            this.logger.warn(
                `Could not count the items of work ${work.id}; its stored item count is kept: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
            return null;
        }
    }

    /**
     * Update website settings in .works/works.yml and push to git repository.
     */
    async updateWebsiteSettings(
        work: Work,
        user: User,
        settings: {
            categories_enabled?: boolean;
            collections_enabled?: boolean;
            companies_enabled?: boolean;
            tags_enabled?: boolean;
            surveys_enabled?: boolean;
            export_enabled?: boolean;
            import_enabled?: boolean;
            import_max_rows?: number;
            header?: {
                submit_enabled?: boolean;
                pricing_enabled?: boolean;
                layout_enabled?: boolean;
                language_enabled?: boolean;
                theme_enabled?: boolean;
                layout_default?: string;
                pagination_default?: string;
                theme_default?: string;
            };
            homepage?: {
                hero_enabled?: boolean;
                search_enabled?: boolean;
                default_view?: string;
                default_sort?: string;
            };
            footer?: {
                subscribe_enabled?: boolean;
                version_enabled?: boolean;
                theme_selector_enabled?: boolean;
            };
        },
        customMenu?: {
            header?: Array<{
                label: string;
                path: string;
                target?: '_self' | '_blank';
                icon?: string;
            }>;
            footer?: Array<{
                label: string;
                path: string;
                target?: '_self' | '_blank';
                icon?: string;
            }>;
        },
        companyName?: string,
        companyWebsite?: string,
    ): Promise<void> {
        const workOwner = this.getWorkOwner(work);
        const committer = work.resolveCommitter(user);

        const data = await this.repositoryData(work, user);
        const currentConfig = await data.getConfig();

        // Deep merge settings
        const newSettings = {
            ...currentConfig.settings,
            ...settings,
            header: settings.header
                ? { ...currentConfig.settings?.header, ...settings.header }
                : currentConfig.settings?.header,
            homepage: settings.homepage
                ? { ...currentConfig.settings?.homepage, ...settings.homepage }
                : currentConfig.settings?.homepage,
            footer: settings.footer
                ? { ...currentConfig.settings?.footer, ...settings.footer }
                : currentConfig.settings?.footer,
        };

        // Build new config
        const newConfig = {
            ...currentConfig,
            company_name: companyName !== undefined ? companyName : currentConfig.company_name,
            company_website:
                companyWebsite !== undefined ? companyWebsite : currentConfig.company_website,
            settings: newSettings,
            custom_menu: customMenu !== undefined ? customMenu : currentConfig.custom_menu,
        };

        await data.writeConfig(newConfig);

        await this.gitFacade.addAll(work.gitProvider, data.dir);
        await this.gitFacade.commit(
            work.gitProvider,
            data.dir,
            'update website settings',
            committer,
        );
        await this.gitFacade.push(
            { dir: data.dir },
            {
                userId: workOwner.id,
                providerId: work.gitProvider,
                workId: work.id,
            },
        );

        this.logger.log(`Successfully updated website settings for work ${work.slug}`);

        // Keep the denormalised cache (configCache, companyWebsite,
        // counts) in sync with the YAML we just pushed.
        await this.refreshDataCache(work, user);
    }

    private async repositoryData(work: Work, user: User) {
        // EW-P2-4 floor: a Work with no repository (a Project Work) must never
        // clone the derived `<slug>-data` name — it does not exist, or is an
        // unrelated repository. The read paths answer empty before getting
        // here; anything else is refused.
        if (!workKindHasRepository(work.kind)) {
            throw new BadRequestException(
                `Work "${work.slug}" has no repository (kind "${work.kind}") — there is no data repository to read or write.`,
            );
        }
        // Use work owner's credentials (they set up the repos)
        const workOwner = this.getWorkOwner(work);
        const committer = work.resolveCommitter(user);

        const repo = work.getDataRepo();

        const dest = await this.gitFacade.cloneOrPull(
            {
                owner: work.getRepoOwner(),
                repo,
                committer,
            },
            {
                userId: workOwner.id,
                providerId: work.gitProvider,
                workId: work.id,
            },
        );

        const data = await DataRepository.create(dest, getWorkDefaultDataConfig(work));

        return data;
    }

    /**
     * Execute the pipeline to generate items.
     * This method converts DTOs to plugin types and calls the pipeline orchestrator.
     *
     * @param work - The work entity
     * @param user - The user executing the generation (for multi-tenant context)
     * @param dto - The generation request DTO
     * @param existingData - Existing items for deduplication
     * @param onProgress - Progress callback
     * @returns Pipeline execution result
     */
    private async executePipeline(
        work: Work,
        user: User,
        dto: CreateItemsGeneratorDto,
        existingData: {
            existingItems: ItemData[];
            existingCategories: Category[];
            existingTags: Tag[];
            existingCollections: Collection[];
            existingReferences: ReferenceEntry[];
            existingConfig: any;
            hasSiteContent?: boolean;
        },
        onProgress?: (progress: PipelineProgress) => void,
        tryResume?: boolean,
        onLogEntry?: (log: import('@ever-works/contracts/api').GenerationStepLog) => void,
        signal?: AbortSignal,
        entriesPerRun?: number,
    ): Promise<PipelineResult> {
        // Handle existing data reset for RECREATE mode
        let existing = { ...existingData };
        if (dto.generation_method === GenerationMethod.RECREATE) {
            existing = {
                existingItems: [],
                existingCategories: [],
                existingTags: [],
                existingCollections: [],
                existingReferences: [],
                existingConfig: null,
            };
        }

        // Convert Work entity to WorkReference (plugin type)
        // This includes user context for multi-tenant resolution
        const workRef: WorkReference = {
            id: work.id,
            name: work.name ?? work.slug,
            slug: work.slug,
            description: work.description,
            user: { id: user.id }, // User context for multi-tenant plugin resolution
            // Memory upgrades M3 — the per-Work recall toggle rides the
            // WorkReference settings carrier to the pipeline dispatch
            // (`FullPipelineExecutorService.resolveMemoryRecallSafe`).
            // `?? true`: recall is on by default; only an explicit
            // `false` on the Work disables the preamble splice.
            settings: { memoryRecallEnabled: work.memoryRecallEnabled ?? true },
        };

        const request: GenerationRequest = {
            name: dto.name,
            prompt: dto.prompt,
            aiModel: dto.model,
            generationMethod: dto.generation_method,
            config: dto.pluginConfig || {},
            pluginConfig: dto._processedPluginConfig || undefined,
            providers: dto.providers
                ? {
                      ai: dto.providers.ai,
                      search: dto.providers.search,
                      screenshot: dto.providers.screenshot,
                      contentExtractor: dto.providers.contentExtractor,
                      pipeline: dto.providers.pipeline,
                  }
                : undefined,
        };

        // Convert existing data to ExistingItems (plugin type)
        const pluginExisting: PluginExistingItems = {
            items: existing.existingItems ?? [],
            categories: existing.existingCategories ?? [],
            tags: existing.existingTags ?? [],
            collections: existing.existingCollections ?? [],
            brands: [],
            references: existing.existingReferences ?? [],
            existingConfig: existing.existingConfig,
        };

        this.logger.log(`Executing pipeline for work "${work.slug}" (user: ${user.id})`);

        const pipelineOptions =
            onLogEntry || signal
                ? {
                      ...(onLogEntry ? { onLogEntry } : {}),
                      ...(signal ? { signal } : {}),
                  }
                : undefined;

        // The kind switch: a content kind (blog, …) generates its own content
        // instead of directory items. Every other kind — directory,
        // awesome-repo, the legacy `default`, anything unknown — runs the
        // item pipeline below exactly as before.
        const profile = resolveGenerationProfile(work.kind);
        if (isSiteContentProfile(profile)) {
            // Fail loudly rather than fall back: directory items for a blog is
            // exactly the wrong output this switch exists to stop.
            if (!this.siteContentGenerator) {
                throw new Error(
                    `Work "${work.slug}" is a ${profile}, but ${profile} generation is not available in ` +
                        'this runtime (SiteContentGeneratorService is not provided).',
                );
            }
            this.logger.log(
                `Work "${work.slug}" is a ${profile}: generating ${profile} content, not directory items`,
            );
            return this.siteContentGenerator.generate(profile, workRef, request, pluginExisting, {
                hasSiteContent: existing.hasSiteContent,
                entriesPerRun,
                onProgress,
                onLogEntry,
                signal,
            });
        }

        // A store runs the same pipeline with a product-catalog brief after
        // the member's prompt; every other kind gets the request unchanged.
        const pipelineRequest = profile === 'store' ? withStoreCatalogBrief(request) : request;
        if (profile === 'store') {
            this.logger.log(`Work "${work.slug}" is a store: generating its products`);
        }

        // Execute the pipeline - the orchestrator handles plugin resolution
        const result = await (tryResume
            ? this.pipelineOrchestrator.resumeOrExecute(
                  workRef,
                  pipelineRequest,
                  pluginExisting,
                  pipelineOptions,
                  onProgress,
              )
            : this.pipelineOrchestrator.execute(
                  workRef,
                  pipelineRequest,
                  pluginExisting,
                  pipelineOptions,
                  onProgress,
              ));
        // A store's products carry their price as a field, moved out of the end
        // of the description (see `store-catalog.ts`).
        return profile === 'store' ? withStorePrices(result) : result;
    }

    /**
     * Convert pipeline result metrics to legacy metrics format
     */
    private convertPipelineMetrics(result: PipelineResult): ItemsGeneratorMetrics | undefined {
        if (!result.metrics) {
            return undefined;
        }

        const usageMetrics = extractPipelineUsageMetrics(result.metrics);

        return {
            urls_scanned: 0,
            pages_processed: 0,
            items_extracted_current_run: result.outputs.items.length,
            new_items_added_to_store: result.outputs.items.length,
            total_items_in_store: result.outputs.items.length,
            ...usageMetrics,
        };
    }

    /**
     * Callback for generation progress
     */
    private async onGenerationProgress(
        progress: PipelineProgress,
        work: Work,
        logCollector?: GenerationLogCollector,
    ) {
        // Note: step_started/completed events are now emitted by pipeline executors
        // via onLogEntry → logCollector.log(), so we only update the generate status here.
        await this.workOperations.updateGenerateStatus(work.id, {
            status: GenerateStatusType.GENERATING,
            step: progress.message ?? progress.currentStepName,
            stepName: progress.currentStepName,
            stepIndex: progress.currentStepIndex,
            totalSteps: progress.totalSteps,
            progress: progress.percent,
            itemsProcessed: progress.itemsProcessed,
            recentLogs: logCollector?.getRecentLogs(),
        });
    }

    /**
     * Gets existing data from the repository if it exists, otherwise returns empty data.
     *
     * With `requireRuntimeCompatibility` (create-update generation) a repository
     * that EXISTS must clone and pass `assertRuntimeCompatible()`, or this throws.
     * A data repository that does not exist yet is not a failure: it is the
     * first generation of a new Work, whose repositories are created later in
     * the same run, so the answer is "no existing data".
     */
    private async getExistingData(
        work: Work,
        user: User,
        options: { requireRuntimeCompatibility?: boolean } = {},
    ) {
        const workOwner = this.getWorkOwner(work);
        const committer = work.resolveCommitter(user);
        const repo = work.getDataRepo();
        const gitOptions = {
            userId: workOwner.id,
            providerId: work.gitProvider,
            workId: work.id,
        };

        try {
            // EW-P2-4 floor: never clone the derived `<slug>-data` name of a
            // Work with no repository (a Project Work). Thrown into the catch
            // below, so a tolerant read answers empty and a strict one fails.
            if (!workKindHasRepository(work.kind)) {
                throw new BadRequestException(
                    `Work "${work.slug}" has no repository (kind "${work.kind}") — there is no data repository to read.`,
                );
            }
            let dest: string;
            try {
                dest = await this.gitFacade.cloneOrPull(
                    { owner: work.getRepoOwner(), repo, committer },
                    gitOptions,
                );
            } catch (cloneError) {
                if (
                    await this.isAbsentRepository(cloneError, work.getRepoOwner(), repo, gitOptions)
                ) {
                    this.logger.log(
                        `Data repository ${work.getRepoOwner()}/${repo} does not exist yet; generating without existing data`,
                    );
                    return {
                        existingItems: [],
                        existingCategories: [],
                        existingTags: [],
                        existingCollections: [],
                        existingReferences: [],
                        existingConfig: null,
                    };
                }
                throw cloneError;
            }
            const data = await DataRepository.create(dest, getWorkDefaultDataConfig(work));

            if (options.requireRuntimeCompatibility) {
                await data.assertRuntimeCompatible();
            }

            const [categories, tags, collections, references, existingItems, config] =
                await Promise.all([
                    data.getCategories().catch(() => []),
                    data.getTags().catch(() => []),
                    data.getCollections().catch(() => []),
                    data.getReferences().catch(() => []),
                    data.getItems().catch(() => []),
                    data.getConfig().catch(() => null),
                ]);

            // A content kind writes its copy on an update run when `site.yml`
            // is missing (or no longer parses). Never read for a directory.
            const hasSiteContent = isSiteContentProfile(resolveGenerationProfile(work.kind))
                ? await data.getSiteContent().then(
                      (site) => site !== null,
                      (error: unknown) => {
                          // Treated as missing so this run writes a fresh copy over it.
                          this.logger.warn(
                              `${SITE_CONTENT_FILE} of "${work.slug}" cannot be read, so this run ` +
                                  `rewrites it: ${error instanceof Error ? error.message : String(error)}`,
                          );
                          return false;
                      },
                  )
                : undefined;

            return {
                existingItems,
                existingCategories: categories,
                existingTags: tags,
                existingCollections: collections,
                existingReferences: references,
                existingConfig: config,
                hasSiteContent,
            };
        } catch (error) {
            if (options.requireRuntimeCompatibility) {
                throw error;
            }
            return {
                existingItems: [],
                existingCategories: [],
                existingTags: [],
                existingCollections: [],
                existingReferences: [],
                existingConfig: null,
            };
        }
    }

    /**
     * Did `cloneOrPull` fail because the repository does not exist?
     *
     * A clone of a missing GitHub repository fails with isomorphic-git's
     * `HttpError` (`HTTP Error: 404 Not Found`), possibly wrapped; a
     * `RepositoryNotReadyError` says the same. A 404 alone is not proof — a
     * repository the token cannot read answers 404 too, and so can a
     * flaky git frontend — so the provider API is asked whether the
     * repository exists. Only a definite "no" counts; when that check fails
     * the original clone error stands.
     */
    private async isAbsentRepository(
        error: unknown,
        owner: string,
        repo: string,
        gitOptions: { userId: string; providerId: string; workId: string },
    ): Promise<boolean> {
        if (!isRepositoryNotFoundError(error)) {
            return false;
        }
        try {
            return !(await this.gitFacade.repositoryExists(owner, repo, gitOptions));
        } catch (checkError) {
            this.logger.warn(
                `Could not confirm whether ${owner}/${repo} exists after a not-found clone: ${
                    checkError instanceof Error ? checkError.message : String(checkError)
                }`,
            );
            return false;
        }
    }

    /**
     * The site copy a content-kind generation returned, or null. Read only
     * for a content kind, so a directory pipeline that happened to put
     * something under the same `extra` key never writes a `site.yml`.
     */
    private extractSiteContent(work: Work, result: PipelineResult): object | null {
        if (!isSiteContentProfile(resolveGenerationProfile(work.kind))) {
            return null;
        }
        const value = result.outputs.extra?.[SITE_CONTENT_OUTPUT_KEY];
        return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    }

    /**
     * Write the `site.yml` a `data_repo` import or sync copied from its source,
     * rebuilt for the Work by `readImportedDataRepositoryContent`, with its
     * `kind` the Work's generation profile (the `web` template decides from it
     * whether the entries are posts, pages or sections) and secret-like values
     * redacted, as generated copy is. A Work that is not a content kind writes
     * nothing. Answers whether the stored copy changed.
     */
    private async writeImportedSiteContent(
        work: Work,
        data: DataRepository,
        site: SiteContent | null | undefined,
    ): Promise<boolean> {
        const profile = resolveGenerationProfile(work.kind);
        if (!site || !isSiteContentProfile(profile)) {
            return false;
        }
        const content = this.redactSiteContent(work, { ...site, kind: profile });
        // Unreadable counts as different: the copy is written over it.
        const stored = await data.getSiteContent().catch(() => null);
        if (stored && isDeepStrictEqual(stored, content)) {
            return false;
        }
        await data.writeSiteContent(content);
        return true;
    }

    /**
     * Rewrite the stored `site.yml`'s `kind` to the Work's generation profile
     * when the two differ, leaving every other key as stored (the member may
     * have edited the copy). The `web` template decides from `site.yml` `kind`
     * whether the entries are posts, pages or sections, while the website
     * renderer goes by the Work's kind, so a stale `kind` (a hand edit, a kind
     * changed in the database) would make the two publish different sites.
     * A Work that is not a content kind, or has no readable `site.yml`, is
     * left alone.
     */
    private async alignStoredSiteContentKind(work: Work, data: DataRepository): Promise<void> {
        const profile = resolveGenerationProfile(work.kind);
        if (!isSiteContentProfile(profile)) {
            return;
        }
        let stored: Record<string, unknown> | null;
        try {
            stored = await data.getSiteContent<Record<string, unknown>>();
        } catch {
            // Unreadable: the next run that writes the copy replaces it whole.
            return;
        }
        if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
            return;
        }
        if (stored.kind === profile) {
            return;
        }
        this.logger.warn(
            `${SITE_CONTENT_FILE} of "${work.slug}" has kind ${JSON.stringify(stored.kind ?? null)}; ` +
                `writing "${profile}", the Work's kind, so the website shows its entries as that kind.`,
        );
        try {
            await data.writeSiteContent({ ...stored, kind: profile });
        } catch (error) {
            // A fix-up, not the run's purpose: the run's own writes go on, and
            // the next run tries again. Never rejects (the caller awaits it later).
            this.logger.warn(
                `${SITE_CONTENT_FILE} of "${work.slug}" could not be rewritten with kind "${profile}": ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
        }
    }

    /**
     * The site copy with live-looking credentials redacted from every string,
     * as item markdown is before it is committed: the copy is model output
     * written from the member's brief and is published on the website.
     */
    private redactSiteContent(work: Work, content: object): object {
        let redactions = 0;
        const walk = (value: unknown): unknown => {
            if (typeof value === 'string') {
                const result = redactSecrets(value);
                redactions += result.redactions;
                return result.cleaned;
            }
            if (Array.isArray(value)) return value.map(walk);
            if (value && typeof value === 'object') {
                return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
            }
            return value;
        };
        const cleaned = walk(content) as object;
        if (redactions > 0) {
            this.logger.warn(
                `Redacted ${redactions} secret-like value(s) from the site copy of "${work.slug}" before commit.`,
            );
        }
        return cleaned;
    }

    private extractPipelineReferences(result: PipelineResult): ReferenceEntry[] {
        const references = result.outputs.extra?.references;
        return Array.isArray(references) ? (references as ReferenceEntry[]) : [];
    }

    private async persistReferencesToExistingDataRepository(
        work: Work,
        user: User,
        references: ReferenceEntry[],
        existingReferences: ReferenceEntry[],
    ): Promise<void> {
        const workOwner = this.getWorkOwner(work);
        const owner = work.getRepoOwner();
        const repo = work.getDataRepo();

        const repoExists = await this.gitFacade
            .repositoryExists(owner, repo, {
                userId: workOwner.id,
                providerId: work.gitProvider,
                workId: work.id,
            })
            .catch(() => false);

        if (!repoExists) {
            return;
        }

        const dest = await this.gitFacade.cloneOrPull(
            {
                owner,
                repo,
                committer: work.resolveCommitter(user),
            },
            {
                userId: workOwner.id,
                providerId: work.gitProvider,
                workId: work.id,
            },
        );

        const data = await DataRepository.create(dest, getWorkDefaultDataConfig(work));
        await data.writeReferences(mergeReferences(existingReferences, references));

        const changes = await this.gitFacade.getStatus(work.gitProvider, data.dir);
        if (changes.length === 0) {
            return;
        }

        await this.gitFacade.addAll(work.gitProvider, data.dir);
        await this.gitFacade.commit(
            work.gitProvider,
            data.dir,
            'update processed references',
            work.resolveCommitter(user),
        );
        await this.gitFacade.push(
            { dir: data.dir },
            {
                userId: workOwner.id,
                providerId: work.gitProvider,
                workId: work.id,
            },
        );
    }

    private async writeItemToDisk(data: DataRepository, item: ItemData) {
        await data.createItemDir(item);
        const rawMd = item.markdown || DEFAULT_ITEM_MARKDOWN(item);
        // Security (secrets): the item body originates from LLM output / hostile
        // web content the research pipeline (or import source) ingests. Redact any
        // live-looking credentials before it is written to disk, committed, and
        // pushed to the user's (and later public) Git data repo. Redact rather than
        // reject — dropping a whole generation over one matched token is hostile;
        // legitimate markdown without secrets is unchanged.
        const { cleaned: md, redactions } = redactSecrets(rawMd);
        if (redactions > 0) {
            this.logger.warn(
                `Redacted ${redactions} secret-like value(s) from item "${item.slug}" markdown before commit.`,
            );
        }
        await Promise.all([data.writeItem(item), data.writeItemMarkdown(item, md)]);
    }

    private getPRDetails(work: Work) {
        const title = `Update data - ${format(new Date(), 'MM/dd/yyyy HH:mm')}`;
        const appName = config.branding.getAppName();
        const platformWebsite = config.branding.getPlatformWebsite();
        const body = `Update data for ${work.slug}\n\nGenerated by [${appName}](${platformWebsite})`;
        return { title, body };
    }

    private merge(a: Identifiable[], b: Identifiable[]) {
        const map = new Map<string, Identifiable>();
        for (const item of a) {
            map.set(item.id, item);
        }
        for (const item of b) {
            map.set(item.id, item);
        }
        return Array.from(map.values());
    }

    /**
     * Resolve and attach `icon_svg` for each category lacking one.
     * Returns the input list unchanged when icon generation is disabled
     * via pluginConfig.generate_category_icons === false. Failures
     * inside the icon service never abort the generation pipeline —
     * worst case, categories ship without icons and the UI fallback
     * renders.
     */
    private async maybeEnrichCategoryIcons(
        categories: Category[],
        dto: CreateItemsGeneratorDto,
        facadeOptions: FacadeOptions,
    ): Promise<Category[]> {
        if (!this.shouldGenerateCategoryIcons(dto)) {
            return categories;
        }

        try {
            return await this.categoryIconService.enrichCategories(categories, {
                facadeOptions,
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(`Category icon enrichment skipped due to error: ${message}`);
            return categories;
        }
    }

    private async maybeEnrichCollectionIcons(
        collections: Collection[],
        dto: CreateItemsGeneratorDto,
        facadeOptions: FacadeOptions,
    ): Promise<Collection[]> {
        if (!this.shouldGenerateCategoryIcons(dto)) {
            return collections;
        }

        try {
            return await this.categoryIconService.enrichCollections(collections, {
                facadeOptions,
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(`Collection icon enrichment skipped due to error: ${message}`);
            return collections;
        }
    }

    private shouldGenerateCategoryIcons(dto: CreateItemsGeneratorDto): boolean {
        const pluginConfig = dto.pluginConfig as Record<string, unknown> | undefined;
        return pluginConfig?.generate_category_icons !== false;
    }

    private async getDefaultReadme(work: Work) {
        // Construct URL based on work's repo provider
        const owner = work.getRepoOwner('work');
        const repo = work.getMainRepo();
        const markdownURL = await this.gitFacade.getWebUrl(work.gitProvider, owner, repo);
        return (
            `# ${work.getDataRepo()}\n\n` +
            `This repository holds data used to generate [${repo}](${markdownURL})\n\n`
        );
    }

    private getHeader(work: Work) {
        const readmeConfig = work.readmeConfig;
        if (readmeConfig?.header && readmeConfig.overwriteDefaultHeader) {
            return readmeConfig.header;
        }

        let additionalHeader = readmeConfig?.header || '';
        if (additionalHeader) {
            additionalHeader = additionalHeader + '\n\n';
        }

        return `# ${work.name}\n\n` + `${work.description}\n\n` + additionalHeader;
    }

    private getFooter(work: Work) {
        const readmeConfig = work.readmeConfig;
        if (readmeConfig?.footer && readmeConfig.overwriteDefaultFooter) {
            return readmeConfig.footer;
        }

        let additionalFooter = readmeConfig?.footer || '';
        if (additionalFooter) {
            additionalFooter = additionalFooter + '\n\n';
        }

        return additionalFooter + LEGAL_NOTICE;
    }

    async initializeWithImportedData(
        work: Work,
        user: User,
        importedData: {
            items: ItemData[];
            categories: Identifiable[];
            tags: Identifiable[];
            collections?: Identifiable[];
            config?: Record<string, any>;
            worksConfig?: ResolvedWorksConfig | null;
            /** The source's `site.yml` rebuilt for the Work (a content kind only; `readImportedDataRepositoryContent`). */
            siteContent?: SiteContent | null;
            importRequest?: {
                sourceUrl: string;
                sourceType: string;
                sourceOwner: string;
                sourceRepo: string;
            };
        },
    ): Promise<InitializeResult> {
        const committer = work.resolveCommitter(user);

        try {
            // Create the data repository
            const repoName = work.getDataRepo();
            const repoOwner = work.getRepoOwner();

            this.logger.log(`Creating data repo: ${repoOwner}/${repoName}`);

            const createdRepository = assertCreatedRepositoryTarget(
                await this.gitFacade.createRepository(
                    {
                        name: repoName,
                        description: work.description,
                        organization: work.organization ? repoOwner : undefined,
                        isPrivate: true,
                    },
                    {
                        userId: user.id,
                        providerId: work.gitProvider,
                        workId: work.id,
                    },
                ),
                repoOwner,
                repoName,
                'Data repository',
            );

            // Clone the repository
            const dest = await cloneFreshRepository(
                this.gitFacade,
                {
                    owner: createdRepository.owner,
                    repo: createdRepository.name,
                    committer,
                    userId: user.id,
                    providerId: work.gitProvider,
                    workId: work.id,
                },
                this.logger,
            );

            const data = await DataRepository.create(dest, getWorkDefaultDataConfig(work));
            await data.ensureWorksExist();

            // Write categories, tags, and collections
            if (importedData.categories.length > 0) {
                await data.writeCategories(importedData.categories);
            }
            if (importedData.tags.length > 0) {
                await data.writeTags(importedData.tags);
            }
            if (importedData.collections && importedData.collections.length > 0) {
                await data.writeCollections(importedData.collections);
            }

            const initialCategories = importedData.categories.map((c) => c.id);
            const initialPrompt = `Work imported from ${importedData.importRequest?.sourceOwner || 'external'}/${importedData.importRequest?.sourceRepo || 'source'}. Contains ${importedData.items.length} items across ${importedData.categories.length} categories.`;

            // Preserve existing metadata from imported config (data_repo/link_existing already have config)
            const existingMetadata = importedData.config?.metadata || {};

            const configData = {
                ...importedData.config,
                version: await data.getNextVersion(),
                metadata: {
                    ...existingMetadata,
                    initial_prompt: existingMetadata.initial_prompt ?? initialPrompt,
                },
            };

            // Only create default last_request_data if the imported config doesn't already have one
            if (!existingMetadata.last_request_data) {
                // Store minimal request data - plugin-specific defaults come from plugins
                const initialRequestData: Partial<CreateItemsGeneratorDto> = {
                    name: work.name,
                    prompt: configData.metadata.initial_prompt,
                    // pluginConfig is intentionally empty - plugins provide defaults
                    pluginConfig: {},
                };
                configData.metadata.last_request_data = initialRequestData;
            }

            await data.mergeConfig(configData);
            await this.worksConfigWriter.writeToDataRepository({
                work,
                dataRepository: data,
                request: configData.metadata.last_request_data,
                importedWorksConfig: importedData.worksConfig,
                initialPrompt: configData.metadata.initial_prompt,
            });
            // A content kind's copy, so its website shows its own name and copy
            // on the import's website step instead of the template's sample.
            const siteContentWritten = await this.writeImportedSiteContent(
                work,
                data,
                importedData.siteContent,
            );

            // Write README and LICENSE
            await data.writeReadme(await this.getDefaultReadme(work));
            await data.writeLicense(LICENSE_TEXT);

            // Write markdown templates
            await data.writeMarkdownTemplate(this.getHeader(work), this.getFooter(work));

            // Commit metadata files
            await this.gitFacade.addAll(work.gitProvider, data.dir);
            await this.gitFacade.commit(
                work.gitProvider,
                data.dir,
                'init repository with imported data',
                committer,
            );

            // Write items
            const itemsWithSlugs = importedData.items.map((item) => ({
                ...item,
                slug: item.slug || slugifyText(item.name),
            }));

            // A landing page (and a content kind whose source has only its copy)
            // imports no items: there is no second commit to make.
            if (itemsWithSlugs.length > 0) {
                await pMap(itemsWithSlugs, (item) => this.writeItemToDisk(data, item), {
                    concurrency: PARALLEL_WRITE_CONCURRENCY,
                });

                // Commit items
                await this.gitFacade.addAll(work.gitProvider, data.dir);
                await this.gitFacade.commit(
                    work.gitProvider,
                    data.dir,
                    `add ${itemsWithSlugs.length} imported items`,
                    committer,
                );
            }

            // Push to remote
            await this.gitFacade.push(
                { dir: dest },
                { userId: user.id, providerId: work.gitProvider, workId: work.id },
            );

            this.logger.log(
                `Successfully initialized data repo with ${itemsWithSlugs.length} imported items` +
                    (siteContentWritten ? ` and its ${SITE_CONTENT_FILE}` : ''),
            );

            const result: InitializeResult = {
                success: true,
                prUpdate: null,
                hasExistingItems: false,
                stats: {
                    newItemsCount: itemsWithSlugs.length,
                    updatedItemsCount: 0,
                    totalItemsCount: itemsWithSlugs.length,
                },
            };
            if (siteContentWritten) {
                result.siteContentWritten = true;
            }
            return result;
        } catch (error) {
            this.logger.error('Failed to initialize with imported data', error);
            return {
                success: false,
                error: {
                    code: 'DATA_REPO_FAILED',
                    // Security (info-leak): guard the untyped throw so a non-Error
                    // value can't surface `message: undefined` or serialize a raw
                    // internal object (paths/stack) into the API result `cause`.
                    message:
                        error instanceof Error
                            ? error.message
                            : 'Failed to initialize data repository',
                    cause: error instanceof Error ? error : new Error(String(error)),
                },
            };
        }
    }

    async updateWithImportedData(
        work: Work,
        user: User,
        importedData: {
            items: ItemData[];
            categories: Identifiable[];
            tags: Identifiable[];
            collections?: Identifiable[];
            config?: Record<string, any>;
            worksConfig?: ResolvedWorksConfig | null;
            /** The source's `site.yml` rebuilt for the Work (a content kind only; `readImportedDataRepositoryContent`). */
            siteContent?: SiteContent | null;
        },
        options: {
            updateWithPullRequest: boolean;
            commitMessage?: string;
        } = { updateWithPullRequest: true },
    ): Promise<InitializeResult> {
        const committer = work.resolveCommitter(user);
        const repoName = work.getDataRepo();
        const repoOwner = work.getRepoOwner();
        let runtimeCertificationComplete = false;

        try {
            this.logger.log(`Syncing imported data for: ${repoOwner}/${repoName}`);

            // Clone/Pull the repository
            const dest = await this.gitFacade.cloneOrPull(
                { owner: repoOwner, repo: repoName, committer },
                { userId: user.id, providerId: work.gitProvider, workId: work.id },
            );

            const data = await DataRepository.create(dest, getWorkDefaultDataConfig(work));
            await data.assertRuntimeCompatible();
            runtimeCertificationComplete = true;
            await data.ensureWorksExist();
            await data.ensureDefaultConfig();

            // Get existing data to compare
            const existingItems = await data.getItems().catch(() => []);
            const existingSlugSet = new Set(
                existingItems.map((item) => slugifyText(item.slug || item.name)),
            );

            // Handle branching
            const provider = work.gitProvider;
            let newBranchName: string | null = null;
            const defaultBranch = await this.gitFacade
                .getMainBranch(provider, dest)
                .catch(() => 'main');

            if (options.updateWithPullRequest) {
                if (defaultBranch) {
                    await this.gitFacade
                        .switchBranch(provider, dest, defaultBranch)
                        .catch(() => {});
                }
                newBranchName = `sync-${Date.now()}`;
                await this.gitFacade.switchBranch(provider, dest, newBranchName, true);
                this.logger.log(`Created sync branch: ${newBranchName}`);
            } else if (defaultBranch) {
                await this.gitFacade.switchBranch(provider, dest, defaultBranch).catch(() => {});
            }

            // Write categories, tags, and collections (merge)
            if (importedData.categories.length > 0) {
                const existingCategories = await data.getCategories().catch(() => []);
                await data.writeCategories(this.merge(existingCategories, importedData.categories));
            }
            if (importedData.tags.length > 0) {
                const existingTags = await data.getTags().catch(() => []);
                await data.writeTags(this.merge(existingTags, importedData.tags));
            }
            if (importedData.collections && importedData.collections.length > 0) {
                const existingCollections = await data.getCollections().catch(() => []);
                await data.writeCollections(
                    this.merge(existingCollections, importedData.collections),
                );
            }

            if (importedData.config) {
                const currentConfig = (await data.getConfig().catch(() => ({}))) as Record<
                    string,
                    any
                >;
                await data.mergeConfig({
                    ...currentConfig,
                    ...importedData.config,
                    version: await data.getNextVersion(),
                    metadata: {
                        ...(currentConfig.metadata || {}),
                        ...(importedData.config.metadata || {}),
                    },
                });
            }

            // Prepare items
            const existingItemsBySlug = new Map<string, ItemData>(
                existingItems.map((item) => [slugifyText(item.slug || item.name), item] as const),
            );
            const itemsWithSlugs = importedData.items.map((item) => {
                const slug = item.slug || slugifyText(item.name);
                const existingItem = existingItemsBySlug.get(slug);

                return {
                    ...item,
                    slug,
                    health: existingItem?.health,
                    source_validation: existingItem?.source_validation,
                };
            });

            // Calculate candidate stats. The final no-op decision is based on git status after
            // writing, because existing imported items may serialize to identical files.
            const newItemsCount = itemsWithSlugs.filter(
                (item) => !existingSlugSet.has(item.slug),
            ).length;
            const updatedItemsCount = itemsWithSlugs.length - newItemsCount;

            // Write items
            await pMap(itemsWithSlugs, (item) => this.writeItemToDisk(data, item), {
                concurrency: PARALLEL_WRITE_CONCURRENCY,
            });
            // The source's copy replaces the stored one, as its items do (the
            // sync's pull request shows the change); none in the source keeps it.
            const siteContentWritten = await this.writeImportedSiteContent(
                work,
                data,
                importedData.siteContent,
            );
            await this.worksConfigWriter.writeToDataRepository({
                work,
                dataRepository: data,
                request: importedData.config?.metadata?.last_request_data,
                importedWorksConfig: importedData.worksConfig,
                initialPrompt: importedData.config?.metadata?.initial_prompt,
            });

            const changes = await this.gitFacade.getStatus(provider, data.dir);

            if (changes.length === 0) {
                this.logger.log('No repository changes found during source sync.');
                // Nothing to commit, but the stored count may still be stale
                // (written by an older run): store the checkout's.
                const itemsCount = await this.countDataRepositoryItems(data, work);
                if (itemsCount !== null && itemsCount !== work.itemsCount) {
                    await this.workOperations.updateWork(work.id, { itemsCount });
                }
                return {
                    success: true,
                    prUpdate: null,
                    hasExistingItems: existingItems.length > 0,
                    stats: {
                        newItemsCount: 0,
                        updatedItemsCount: 0,
                        totalItemsCount: itemsCount ?? existingItems.length,
                    },
                };
            }

            // Commit
            await this.gitFacade.addAll(provider, data.dir);
            const commitMsg =
                options.commitMessage ||
                `sync: ${newItemsCount} new, ${updatedItemsCount} updated items` +
                    (siteContentWritten ? `, ${SITE_CONTENT_FILE}` : '');

            await this.gitFacade.commit(provider, data.dir, commitMsg, committer);

            // Push
            await this.gitFacade.push(
                { dir: dest },
                { userId: user.id, providerId: work.gitProvider, workId: work.id },
            );

            // Update DB stats: the items the checkout holds after the sync, not
            // the existing items that parsed plus the new ones (an unreadable
            // item turned the first part into none).
            const itemsCount = await this.countDataRepositoryItems(data, work);
            if (itemsCount !== null) {
                await this.workOperations.updateWork(work.id, { itemsCount });
            }

            // Refresh the denormalised cache so the Overview / Generator
            // tabs see the synced counts without re-cloning the repo.
            await this.refreshDataCache(work, user);

            const stats: GenerationStats = {
                newItemsCount,
                updatedItemsCount,
                totalItemsCount: itemsCount ?? existingItems.length + newItemsCount,
            };

            let prUpdate: PRUpdate | null = null;

            if (newBranchName && defaultBranch && (await this.prAllowed(work, data.dir))) {
                const pr = await this.gitFacade.createPullRequest(
                    {
                        owner: repoOwner,
                        repo: repoName,
                        head: newBranchName,
                        base: defaultBranch,
                        title: `Sync with source - ${format(new Date(), 'MM/dd/yyyy')}`,
                        body:
                            `Automated sync from source repository.\n\nNew items: ${newItemsCount}\nUpdated items: ${updatedItemsCount}` +
                            (siteContentWritten
                                ? `\nSite copy (${SITE_CONTENT_FILE}): updated`
                                : ''),
                    },
                    {
                        userId: user.id,
                        providerId: work.gitProvider,
                        workId: work.id,
                    },
                );

                prUpdate = {
                    branch: newBranchName,
                    title: pr.title,
                    body: pr.body || '',
                    number: pr.number,
                    url: pr.url,
                };

                await this.workOperations.updateLastPullRequest(work.id, {
                    data: prUpdate,
                });
            }

            const result: InitializeResult = {
                success: true,
                hasExistingItems: existingItems.length > 0,
                prUpdate,
                stats,
            };
            if (siteContentWritten) {
                result.siteContentWritten = true;
            }
            return result;
        } catch (error) {
            this.logger.error('Failed to sync with imported data', error);
            return {
                success: false,
                error: !runtimeCertificationComplete
                    ? this.runtimeCertificationFailure(error)
                    : {
                          code: 'GENERATION_FAILED',
                          // Security (info-leak): guard the untyped throw so a non-Error
                          // value can't surface `message: undefined` or serialize a raw
                          // internal object (paths/stack) into the API result `cause`.
                          message:
                              error instanceof Error
                                  ? error.message
                                  : 'Failed to sync data repository',
                          cause: error instanceof Error ? error : new Error(String(error)),
                      },
            };
        }
    }
}
