import { Injectable, Logger } from '@nestjs/common';
import pMap from 'p-map';
import type { z } from 'zod';
import type { ItemData } from '@ever-works/contracts';
import type { GenerationStepLog } from '@ever-works/contracts/api';
import type {
    ExistingItems,
    FacadeOptions,
    GenerationRequest,
    PipelineProgress,
    PipelineResult,
    WorkReference,
} from '@ever-works/plugin';
import { AiFacadeService } from '../../facades/ai.facade';
import {
    isGenerationCancelledError,
    throwIfGenerationCancelled,
} from '../../utils/generation-cancellation.utils';
import type { SiteContentProfile } from './generation-profile';
import { MAX_ENTRIES_PER_RUN } from './entries-per-run';
import {
    entryBodySchema,
    entryPlanSchema,
    knowledgeBaseCopySchema,
    siteCopySchema,
    type SiteCopyInput,
} from './site-content.schemas';
import {
    buildBlogPostBodyPrompt,
    buildBlogPostPlanPrompt,
    buildBlogSiteCopyPrompt,
    buildKnowledgeBaseArticleBodyPrompt,
    buildKnowledgeBaseArticlePlanPrompt,
    buildKnowledgeBaseSiteCopyPrompt,
    buildLandingSiteCopyPrompt,
    buildWebsitePageBodyPrompt,
    buildWebsitePagePlanPrompt,
    buildWebsiteSiteCopyPrompt,
    type SitePromptContext,
} from './site-content.prompts';
import {
    buildEntryItem,
    entrySlug,
    buildSiteContent,
    sectionId,
    selectPlannedEntries,
    taxonomyForEntries,
    type CategoryIdOf,
    type PlannedEntry,
} from './site-content.normalize';
import {
    SITE_CONTENT_OUTPUT_KEY,
    SITE_FEATURE_ICONS,
    type SiteContent,
} from './site-content.types';

/** Posts written by the first generation of a blog. */
export const BLOG_FIRST_RUN_POSTS = 5;
/** Posts added by each later (update) generation. */
export const BLOG_UPDATE_RUN_POSTS = 3;
/** Pages written by the first generation of a website (besides home, pricing, contact). */
export const WEBSITE_FIRST_RUN_PAGES = 4;
/** Pages added by each later (update) generation. */
export const WEBSITE_UPDATE_RUN_PAGES = 2;
/** Articles written by the first generation of a knowledge base. */
export const KNOWLEDGE_BASE_FIRST_RUN_ARTICLES = 6;
/** Articles added by each later (update) generation. */
export const KNOWLEDGE_BASE_UPDATE_RUN_ARTICLES = 3;
/** Entries written at once; each is one model call. */
const ENTRY_WRITE_CONCURRENCY = 2;

/**
 * The content kinds whose items are written entries: a blog's posts, a
 * website's pages, a knowledge base's articles.
 */
type EntryProfile = Extract<SiteContentProfile, 'blog' | 'website' | 'knowledge-base'>;

interface EntrySpec {
    firstRunEntries: number;
    updateRunEntries: number;
    /** Lower-case entry noun, and the capitalised one for step names. */
    noun: string;
    Noun: string;
    /** What the home page belongs to, for the progress message. */
    siteNoun: string;
    /** The site path an entry is published under (`source_url`). */
    routePrefix: string;
    copyPrompt: (context: SitePromptContext, icons: readonly string[]) => string;
    /** The structured-output schema of the site copy. */
    copySchema: z.ZodType<SiteCopyInput>;
    planPrompt: (
        context: SitePromptContext,
        count: number,
        existingTitles: readonly string[],
        existingSections: readonly string[],
    ) => string;
    bodyPrompt: (context: SitePromptContext, entry: PlannedEntry) => string;
    /** How a category name becomes its id (default `slugifyText`). */
    categoryId?: CategoryIdOf;
    /** Tell the plan prompt the categories the Work already has, to reuse them. */
    reuseCategories?: boolean;
}

const ENTRY_SPECS: Record<EntryProfile, EntrySpec> = {
    blog: {
        firstRunEntries: BLOG_FIRST_RUN_POSTS,
        updateRunEntries: BLOG_UPDATE_RUN_POSTS,
        noun: 'post',
        Noun: 'Post',
        siteNoun: 'blog',
        routePrefix: '/blog',
        copyPrompt: buildBlogSiteCopyPrompt,
        copySchema: siteCopySchema,
        planPrompt: buildBlogPostPlanPrompt,
        bodyPrompt: buildBlogPostBodyPrompt,
    },
    website: {
        firstRunEntries: WEBSITE_FIRST_RUN_PAGES,
        updateRunEntries: WEBSITE_UPDATE_RUN_PAGES,
        noun: 'page',
        Noun: 'Page',
        siteNoun: 'website',
        routePrefix: '/pages',
        copyPrompt: buildWebsiteSiteCopyPrompt,
        copySchema: siteCopySchema,
        planPrompt: buildWebsitePagePlanPrompt,
        bodyPrompt: buildWebsitePageBodyPrompt,
    },
    // Articles are the `web` template's pages; their category is the section
    // they are grouped under.
    'knowledge-base': {
        firstRunEntries: KNOWLEDGE_BASE_FIRST_RUN_ARTICLES,
        updateRunEntries: KNOWLEDGE_BASE_UPDATE_RUN_ARTICLES,
        noun: 'article',
        Noun: 'Article',
        siteNoun: 'knowledge base',
        routePrefix: '/pages',
        copyPrompt: buildKnowledgeBaseSiteCopyPrompt,
        copySchema: knowledgeBaseCopySchema,
        planPrompt: buildKnowledgeBaseArticlePlanPrompt,
        bodyPrompt: buildKnowledgeBaseArticleBodyPrompt,
        // Sections in any script keep distinct ids, and a later run reuses them.
        categoryId: sectionId,
        reuseCategories: true,
    },
};

export interface SiteContentGenerationOptions {
    /**
     * Whether the data repository already holds a `site.yml`. `false` makes
     * an update run write the copy too: a Work that became a blog with items
     * from before kind-aware generation has posts but no copy yet.
     */
    hasSiteContent?: boolean;
    /**
     * How many posts, pages or articles this run writes, in place of the
     * built-in first-run / update-run count: the `works.yml`
     * `spec.generation.posts_per_run` of a blog, `pages_per_run` of a website
     * or `articles_per_run` of a knowledge base (`readEntriesPerRun`). Capped at
     * {@link MAX_ENTRIES_PER_RUN}; ignored by a landing page.
     */
    entriesPerRun?: number;
    onProgress?: (progress: PipelineProgress) => void;
    onLogEntry?: (log: GenerationStepLog) => void;
    signal?: AbortSignal;
}

interface StepReporter {
    start(index: number, name: string, message: string): void;
    done(
        index: number,
        name: string,
        message: string,
        startedAt: number,
        itemsProcessed?: number,
    ): void;
    warn(index: number, name: string, message: string): void;
}

/**
 * Generation for the content kinds (see `generation-profile.ts`): the site's
 * copy and its posts, written by structured model calls instead of the item
 * pipeline's research steps.
 *
 * It answers a {@link PipelineResult} so `DataGeneratorService` persists it
 * through the same data-repository path as directory items: posts are the
 * Work's items (markdown bodies, a category and tags each), and the site copy
 * travels in `outputs.extra.siteContent` to be stored as `site.yml`.
 */
@Injectable()
export class SiteContentGeneratorService {
    private readonly logger = new Logger(SiteContentGeneratorService.name);

    constructor(private readonly aiFacade: AiFacadeService) {}

    async generate(
        profile: SiteContentProfile,
        work: WorkReference,
        request: GenerationRequest,
        existing: ExistingItems,
        options: SiteContentGenerationOptions = {},
    ): Promise<PipelineResult> {
        switch (profile) {
            case 'blog':
            case 'website':
            case 'knowledge-base':
                return this.generateWithEntries(profile, work, request, existing, options);
            case 'landing-page':
                return this.generateLandingPage(work, request, options);
            default: {
                const unknown: never = profile;
                throw new Error(`No site-content generator for profile "${String(unknown)}"`);
            }
        }
    }

    /**
     * A landing page is its copy: one model call for every section, stored as
     * `site.yml`. It has no items, so every run (first or update) rewrites the
     * copy from the current brief.
     */
    private async generateLandingPage(
        work: WorkReference,
        request: GenerationRequest,
        options: SiteContentGenerationOptions,
    ): Promise<PipelineResult> {
        const startedAt = Date.now();
        const totalSteps = 1;
        const report = this.reporter(totalSteps, options);
        const facadeOptions: FacadeOptions = { userId: work.user?.id, workId: work.id };
        const context: SitePromptContext = {
            prompt: request.prompt,
            workName: request.name || work.name,
            workDescription: work.description,
        };
        const name = 'Landing page copy';
        try {
            report.start(0, name, 'Writing the landing page');
            const copy = await this.ask(
                buildLandingSiteCopyPrompt(context, SITE_FEATURE_ICONS),
                siteCopySchema,
                request,
                facadeOptions,
                'complex',
            );
            const siteContent = buildSiteContent(
                'landing-page',
                copy,
                context.workName || work.slug,
            );
            report.done(0, name, `Landing page written for "${siteContent.name}"`, startedAt);
            return {
                success: true,
                outputs: {
                    items: [],
                    categories: [],
                    tags: [],
                    collections: [],
                    brands: [],
                    extra: { [SITE_CONTENT_OUTPUT_KEY]: siteContent },
                },
                duration: Date.now() - startedAt,
                stepsCompleted: totalSteps,
                totalSteps,
                warnings: [],
            };
        } catch (error) {
            if (isGenerationCancelledError(error)) throw error;
            this.logger.error(
                `Landing page generation failed for work "${work.slug}": ${errorMessage(error)}`,
            );
            return {
                success: false,
                outputs: { items: [], categories: [], tags: [], collections: [], brands: [] },
                duration: Date.now() - startedAt,
                stepsCompleted: 0,
                totalSteps,
                failedStep: 'site-copy',
                error: error instanceof Error ? error : new Error(String(error)),
                warnings: [],
            };
        }
    }

    /**
     * A blog (posts), a website (pages) or a knowledge base (articles): the
     * site copy on a first run, an editorial plan, then one model call per
     * entry. Entries are the Work's
     * items; an update run adds entries and leaves the stored copy alone.
     */
    private async generateWithEntries(
        profile: EntryProfile,
        work: WorkReference,
        request: GenerationRequest,
        existing: ExistingItems,
        options: SiteContentGenerationOptions,
    ): Promise<PipelineResult> {
        const spec = ENTRY_SPECS[profile];
        const startedAt = Date.now();
        const warnings: string[] = [];
        const existingEntries = existing.items ?? [];
        const isFirstRun = existingEntries.length === 0;
        const writeCopy = isFirstRun || options.hasSiteContent === false;
        const entryCount = boundedEntryCount(
            options.entriesPerRun,
            isFirstRun ? spec.firstRunEntries : spec.updateRunEntries,
        );
        // Site copy, plan, then one step per entry.
        const totalSteps = (writeCopy ? 1 : 0) + 1 + entryCount;
        const report = this.reporter(totalSteps, options);
        const facadeOptions: FacadeOptions = { userId: work.user?.id, workId: work.id };
        const context: SitePromptContext = {
            prompt: request.prompt,
            workName: request.name || work.name,
            workDescription: work.description,
        };
        let stepIndex = 0;

        try {
            // 1. The site copy, on a first run (or with no `site.yml` yet): an
            //    update run adds entries and leaves the stored copy as it is.
            let siteContent: SiteContent | undefined;
            if (writeCopy) {
                const name = 'Site copy';
                const t0 = Date.now();
                report.start(stepIndex, name, `Writing the ${spec.siteNoun} home page`);
                const copy = await this.ask(
                    spec.copyPrompt(context, SITE_FEATURE_ICONS),
                    spec.copySchema,
                    request,
                    facadeOptions,
                    'medium',
                );
                siteContent = buildSiteContent(profile, copy, context.workName || work.slug);
                report.done(stepIndex, name, `Home page written for "${siteContent.name}"`, t0);
                stepIndex++;
            }
            throwIfGenerationCancelled(options.signal);

            // 2. The editorial plan.
            const planName = `${spec.Noun} plan`;
            const tPlan = Date.now();
            report.start(stepIndex, planName, `Planning ${entryCount} ${spec.noun}s`);
            const existingSlugs = new Set(
                existingEntries.map((item) => item.slug || entrySlug(item.name)),
            );
            const plan = await this.ask(
                spec.planPrompt(
                    context,
                    entryCount,
                    existingEntries.map((item) => item.name),
                    spec.reuseCategories
                        ? (existing.categories ?? [])
                              .map((category) => category.name)
                              .filter(Boolean)
                        : [],
                ),
                entryPlanSchema,
                request,
                facadeOptions,
                'medium',
            );
            const planned = selectPlannedEntries(plan, existingSlugs, entryCount);
            report.done(stepIndex, planName, `Planned ${planned.length} ${spec.noun}s`, tPlan);
            stepIndex++;
            throwIfGenerationCancelled(options.signal);

            // 3. The entries. One failed entry is a warning, not a failed run.
            const firstEntryStep = stepIndex;
            const nextOrder = existingEntries.length;
            const written = await pMap(
                planned.map((entry, index) => ({ entry, index })),
                async ({ entry, index }) => {
                    throwIfGenerationCancelled(options.signal);
                    const name = `${spec.Noun} ${index + 1}`;
                    const t0 = Date.now();
                    report.start(firstEntryStep + index, name, `Writing "${entry.title}"`);
                    try {
                        const body = await this.ask(
                            spec.bodyPrompt(context, entry),
                            entryBodySchema,
                            request,
                            facadeOptions,
                            'complex',
                        );
                        const item = buildEntryItem(
                            entry,
                            body.markdown,
                            nextOrder + index,
                            spec.routePrefix,
                            spec.categoryId,
                        );
                        report.done(
                            firstEntryStep + index,
                            name,
                            `Wrote "${entry.title}"`,
                            t0,
                            index + 1,
                        );
                        return { entry, item };
                    } catch (error) {
                        if (isGenerationCancelledError(error)) throw error;
                        const message = `${spec.Noun} "${entry.title}" was not written: ${errorMessage(error)}`;
                        warnings.push(message);
                        report.warn(firstEntryStep + index, name, message);
                        return null;
                    }
                },
                { concurrency: ENTRY_WRITE_CONCURRENCY },
            );
            const entries = written.filter(
                (entry): entry is { entry: PlannedEntry; item: ItemData } => !!entry,
            );
            const { categories, tags } = taxonomyForEntries(
                entries.map((e) => e.entry),
                spec.categoryId,
            );
            const items = entries.map((e) => e.item);

            const success = items.length > 0 || existingEntries.length > 0;
            const result: PipelineResult = {
                success,
                outputs: {
                    items,
                    categories,
                    tags,
                    collections: [],
                    brands: [],
                    ...(siteContent ? { extra: { [SITE_CONTENT_OUTPUT_KEY]: siteContent } } : {}),
                },
                duration: Date.now() - startedAt,
                stepsCompleted: totalSteps,
                totalSteps,
                warnings,
            };
            if (!success) {
                return {
                    ...result,
                    error: warnings[warnings.length - 1] ?? `No ${spec.noun} could be written.`,
                };
            }
            return result;
        } catch (error) {
            if (isGenerationCancelledError(error)) throw error;
            this.logger.error(
                `${spec.Noun} generation failed for work "${work.slug}": ${errorMessage(error)}`,
            );
            return {
                success: false,
                outputs: { items: [], categories: [], tags: [], collections: [], brands: [] },
                duration: Date.now() - startedAt,
                stepsCompleted: stepIndex,
                totalSteps,
                failedStep: stepIndex === 0 && writeCopy ? 'site-copy' : `${spec.noun}-plan`,
                error: error instanceof Error ? error : new Error(String(error)),
                warnings,
            };
        }
    }

    private async ask<T>(
        prompt: string,
        schema: z.ZodType<T>,
        request: GenerationRequest,
        facadeOptions: FacadeOptions,
        complexity: 'simple' | 'medium' | 'complex',
    ): Promise<T> {
        const routing = request.aiModel
            ? { modelOverride: request.aiModel, complexity }
            : { complexity };
        const response = await this.aiFacade.askJson(prompt, schema, { routing }, facadeOptions);
        return response.result;
    }

    private reporter(totalSteps: number, options: SiteContentGenerationOptions): StepReporter {
        const log = (entry: Omit<GenerationStepLog, 'timestamp' | 'source'>) =>
            options.onLogEntry?.({
                timestamp: new Date().toISOString(),
                source: 'pipeline',
                ...entry,
            });
        const progress = (
            index: number,
            name: string,
            message: string,
            done: boolean,
            itemsProcessed?: number,
        ) =>
            options.onProgress?.({
                percent: Math.min(100, Math.round(((index + (done ? 1 : 0)) / totalSteps) * 100)),
                currentStepIndex: index,
                totalSteps,
                currentStepName: name,
                message,
                ...(itemsProcessed !== undefined ? { itemsProcessed } : {}),
            });
        return {
            start: (index, name, message) => {
                log({
                    level: 'info',
                    stepIndex: index,
                    stepName: name,
                    event: 'step_started',
                    message,
                });
                progress(index, name, message, false);
            },
            done: (index, name, message, startedAt, itemsProcessed) => {
                log({
                    level: 'info',
                    stepIndex: index,
                    stepName: name,
                    event: 'step_completed',
                    message,
                    durationMs: Date.now() - startedAt,
                });
                progress(index, name, message, true, itemsProcessed);
            },
            warn: (index, name, message) => {
                log({
                    level: 'warn',
                    stepIndex: index,
                    stepName: name,
                    event: 'step_failed',
                    message,
                });
            },
        };
    }
}

/** A requested entry count when it is a whole number of at least 1 (capped), else the default. */
function boundedEntryCount(requested: number | undefined, fallback: number): number {
    if (typeof requested !== 'number' || !Number.isInteger(requested) || requested < 1) {
        return fallback;
    }
    return Math.min(requested, MAX_ENTRIES_PER_RUN);
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message || error.name : String(error);
}
