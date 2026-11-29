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
import { blogPostBodySchema, blogPostPlanSchema, siteCopySchema } from './site-content.schemas';
import {
    buildBlogPostBodyPrompt,
    buildBlogPostPlanPrompt,
    buildBlogSiteCopyPrompt,
    buildLandingSiteCopyPrompt,
    type SitePromptContext,
} from './site-content.prompts';
import {
    buildBlogSiteContent,
    buildPostItem,
    entrySlug,
    buildSiteContent,
    selectPlannedPosts,
    taxonomyForPosts,
    type PlannedPost,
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
/** Posts written at once; each is one model call. */
const POST_WRITE_CONCURRENCY = 2;

export interface SiteContentGenerationOptions {
    /**
     * Whether the data repository already holds a `site.yml`. `false` makes
     * an update run write the copy too: a Work that became a blog with items
     * from before kind-aware generation has posts but no copy yet.
     */
    hasSiteContent?: boolean;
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
                return this.generateBlog(work, request, existing, options);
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

    private async generateBlog(
        work: WorkReference,
        request: GenerationRequest,
        existing: ExistingItems,
        options: SiteContentGenerationOptions,
    ): Promise<PipelineResult> {
        const startedAt = Date.now();
        const warnings: string[] = [];
        const existingPosts = existing.items ?? [];
        const isFirstRun = existingPosts.length === 0;
        const writeCopy = isFirstRun || options.hasSiteContent === false;
        const postCount = isFirstRun ? BLOG_FIRST_RUN_POSTS : BLOG_UPDATE_RUN_POSTS;
        // Site copy, plan, then one step per post.
        const totalSteps = (writeCopy ? 1 : 0) + 1 + postCount;
        const report = this.reporter(totalSteps, options);
        const facadeOptions: FacadeOptions = { userId: work.user?.id, workId: work.id };
        const context: SitePromptContext = {
            prompt: request.prompt,
            workName: request.name || work.name,
            workDescription: work.description,
        };
        let stepIndex = 0;

        try {
            // 1. The site copy, for a new blog (or one with no `site.yml` yet):
            //    an update run adds posts and leaves the stored copy as it is.
            let siteContent: SiteContent | undefined;
            if (writeCopy) {
                const name = 'Site copy';
                const t0 = Date.now();
                report.start(stepIndex, name, 'Writing the blog home page');
                const copy = await this.ask(
                    buildBlogSiteCopyPrompt(context, SITE_FEATURE_ICONS),
                    siteCopySchema,
                    request,
                    facadeOptions,
                    'medium',
                );
                siteContent = buildBlogSiteContent(copy, context.workName || work.slug);
                report.done(stepIndex, name, `Home page written for "${siteContent.name}"`, t0);
                stepIndex++;
            }
            throwIfGenerationCancelled(options.signal);

            // 2. The editorial plan.
            const planName = 'Post plan';
            const tPlan = Date.now();
            report.start(stepIndex, planName, `Planning ${postCount} posts`);
            const existingSlugs = new Set(
                existingPosts.map((item) => item.slug || entrySlug(item.name)),
            );
            const plan = await this.ask(
                buildBlogPostPlanPrompt(
                    context,
                    postCount,
                    existingPosts.map((item) => item.name),
                ),
                blogPostPlanSchema,
                request,
                facadeOptions,
                'medium',
            );
            const planned = selectPlannedPosts(plan, existingSlugs, postCount);
            report.done(stepIndex, planName, `Planned ${planned.length} posts`, tPlan);
            stepIndex++;
            throwIfGenerationCancelled(options.signal);

            // 3. The posts. One failed post is a warning, not a failed run.
            const firstPostStep = stepIndex;
            const nextOrder = existingPosts.length;
            const written = await pMap(
                planned.map((post, index) => ({ post, index })),
                async ({ post, index }) => {
                    throwIfGenerationCancelled(options.signal);
                    const name = `Post ${index + 1}`;
                    const t0 = Date.now();
                    report.start(firstPostStep + index, name, `Writing "${post.title}"`);
                    try {
                        const body = await this.ask(
                            buildBlogPostBodyPrompt(context, post),
                            blogPostBodySchema,
                            request,
                            facadeOptions,
                            'complex',
                        );
                        const item = buildPostItem(post, body.markdown, nextOrder + index);
                        report.done(
                            firstPostStep + index,
                            name,
                            `Wrote "${post.title}"`,
                            t0,
                            index + 1,
                        );
                        return { post, item };
                    } catch (error) {
                        if (isGenerationCancelledError(error)) throw error;
                        const message = `Post "${post.title}" was not written: ${errorMessage(error)}`;
                        warnings.push(message);
                        report.warn(firstPostStep + index, name, message);
                        return null;
                    }
                },
                { concurrency: POST_WRITE_CONCURRENCY },
            );
            const posts = written.filter(
                (entry): entry is { post: PlannedPost; item: ItemData } => !!entry,
            );
            const { categories, tags } = taxonomyForPosts(posts.map((entry) => entry.post));
            const items = posts.map((entry) => entry.item);

            const success = items.length > 0 || existingPosts.length > 0;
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
                    error: warnings[warnings.length - 1] ?? 'No blog post could be written.',
                };
            }
            return result;
        } catch (error) {
            if (isGenerationCancelledError(error)) throw error;
            this.logger.error(
                `Blog generation failed for work "${work.slug}": ${errorMessage(error)}`,
            );
            return {
                success: false,
                outputs: { items: [], categories: [], tags: [], collections: [], brands: [] },
                duration: Date.now() - startedAt,
                stepsCompleted: stepIndex,
                totalSteps,
                failedStep: stepIndex === 0 && writeCopy ? 'site-copy' : 'post-plan',
                error: error instanceof Error ? error : new Error(String(error)),
                warnings,
            };
        }
    }

    private async ask<T>(
        prompt: string,
        schema: z.ZodSchema<T>,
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

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message || error.name : String(error);
}
