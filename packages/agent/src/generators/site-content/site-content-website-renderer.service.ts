import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { GitFacadeService } from '../../facades/git.facade';
import type { Work } from '../../entities/work.entity';
import type { User } from '../../entities/user.entity';
import { getWorkOwner } from '../../utils/work.utils';
import { throwIfGenerationCancelled } from '../../utils/generation-cancellation.utils';
import { DataRepository, SITE_CONTENT_FILE } from '../data-generator/data-repository';
import type { WebsiteTemplateConfig } from '../website-generator/config/website-template.config';
import { WebsiteTemplateResolverService } from '../website-generator/website-template-resolver.service';
import {
    isSiteContentProfile,
    resolveGenerationProfile,
    type SiteContentProfile,
} from './generation-profile';
import { entrySlug } from './site-content.normalize';
import { SITE_CONTENT_VERSION, type SiteContent } from './site-content.types';
import {
    WEB_TEMPLATE_BLOG_DIR,
    WEB_TEMPLATE_PAGES_DIR,
    WEB_TEMPLATE_PAGES_INDEX_PATH,
    WEB_TEMPLATE_SITE_CONFIG_PATH,
    isSafePostSlug,
    postDate,
    renderPageFile,
    renderPostFile,
    renderSiteConfigSource,
    type RenderablePost,
} from './web-template.render';

export type SiteContentRenderResult =
    | { rendered: true; filesChanged: number; commitSha: string | null }
    | { rendered: false; reason: SiteContentSkipReason };

export type SiteContentSkipReason = 'directory-kind' | 'template-not-supported' | 'no-content';

/**
 * What {@link SiteContentWebsiteRendererService.prepare} read from the data
 * repository, ready to be written by `apply`: everything that can fail on
 * the Work's own data has failed by then, before the website is touched.
 */
export interface SiteContentRenderPlan {
    profile: SiteContentProfile;
    template: Pick<WebsiteTemplateConfig, 'id' | 'branch'>;
    site: SiteContent | null;
    /** The Work's items: a blog's posts, a website's pages. */
    posts: RenderablePost[];
}

/** The `web` template, whether the built-in entry or a catalog copy of its repository. */
export function isWebTemplate(template: Pick<WebsiteTemplateConfig, 'id' | 'repo'>): boolean {
    return template.id === 'web' || template.repo === 'web-template';
}

/**
 * Writes a content-kind Work's generated content into its website
 * repository, in the files the `web` template reads.
 *
 * Why after the sync: the website repository is replaced from its template
 * on every generation and every template update (`BranchSyncService`
 * force-pushes), and the `web` template reads nothing from the data
 * repository. So the data repository holds the content (posts as items,
 * copy in `site.yml`) and this renders it into the template's default
 * branch each time that branch has just been reset.
 *
 * Callers {@link prepare} BEFORE the sync and {@link apply} after it, so a
 * broken `site.yml` or post fails the run while the website still shows its
 * previous content, instead of after the template's placeholder was pushed.
 *
 * A directory Work, a template with no renderer and a Work with nothing
 * generated yet are no-ops (`prepare` answers null).
 */
@Injectable()
export class SiteContentWebsiteRendererService {
    private readonly logger = new Logger(SiteContentWebsiteRendererService.name);

    constructor(
        private readonly gitFacade: GitFacadeService,
        private readonly websiteTemplateResolver: WebsiteTemplateResolverService,
    ) {}

    /** {@link prepare} then {@link apply}. */
    async render(
        work: Work,
        user: User,
        options: { signal?: AbortSignal } = {},
    ): Promise<SiteContentRenderResult> {
        const prepared = await this.prepare(work, user, options);
        if ('skipped' in prepared) {
            return { rendered: false, reason: prepared.skipped };
        }
        return this.apply(work, user, prepared, options);
    }

    /**
     * Read and check what the website will show, without touching the
     * website. Throws on content that cannot be rendered (a `site.yml` or a
     * post that no longer parses).
     */
    async prepare(
        work: Work,
        user: User,
        options: { signal?: AbortSignal } = {},
    ): Promise<SiteContentRenderPlan | { skipped: SiteContentSkipReason }> {
        const profile = resolveGenerationProfile(work.kind);
        if (!isSiteContentProfile(profile)) {
            return { skipped: 'directory-kind' };
        }

        const template = await this.websiteTemplateResolver.resolveForWork(work);
        if (!isWebTemplate(template)) {
            this.logger.warn(
                `Work ${work.id} (kind "${work.kind}") uses website template "${template.id}", which has no ` +
                    `content renderer yet; its generated ${profile} content stays in the data repository only.`,
            );
            return { skipped: 'template-not-supported' };
        }

        const workOwner = getWorkOwner(work);
        const dataDir = await this.gitFacade.cloneOrPull(
            {
                owner: work.getRepoOwner(),
                repo: work.getDataRepo(),
                committer: work.resolveCommitter(user),
            },
            { userId: workOwner.id, providerId: work.gitProvider, workId: work.id },
        );
        throwIfGenerationCancelled(options.signal);
        const data = await DataRepository.create(dataDir);
        const site = await this.readSiteContent(data);
        // A blog's posts or a website's pages. A landing page's leftover items
        // (from before it had its own generation) are not read, so they can
        // neither be published nor fail the render.
        const posts =
            profile === 'landing-page'
                ? []
                : await this.readPosts(data, site, profile === 'knowledge-base');
        if (!site && posts.length === 0) {
            return { skipped: 'no-content' };
        }
        return { profile, template: { id: template.id, branch: template.branch }, site, posts };
    }

    /** Write a prepared plan into the website repository's template branch, commit and push. */
    async apply(
        work: Work,
        user: User,
        plan: SiteContentRenderPlan,
        options: { signal?: AbortSignal } = {},
    ): Promise<SiteContentRenderResult> {
        const { profile, template, site, posts } = plan;
        const workOwner = getWorkOwner(work);
        const committer = work.resolveCommitter(user);
        const gitOptions = { userId: workOwner.id, providerId: work.gitProvider, workId: work.id };

        // A working copy of our own (its own checkout key), cloned fresh on
        // the template's branch: the sync just force-pushed that branch, so a
        // reused clone could hold history the remote no longer has.
        const websiteOwner = work.getRepoOwner('website');
        const websiteRepo = work.getWebsiteRepo();
        const checkoutKey = `work:${work.id}:site-content-render`;
        await this.gitFacade.removeLocalDir(
            work.gitProvider,
            websiteOwner,
            websiteRepo,
            checkoutKey,
        );
        try {
            const websiteDir = await this.gitFacade.cloneOrPull(
                {
                    owner: websiteOwner,
                    repo: websiteRepo,
                    branch: template.branch,
                    committer,
                    checkoutKey,
                },
                gitOptions,
            );
            throwIfGenerationCancelled(options.signal);

            if (site) {
                await this.writeSiteConfig(websiteDir, site);
            } else {
                this.logger.warn(
                    `Work ${work.id} has no ${SITE_CONTENT_FILE}; only its posts are rendered.`,
                );
            }
            // A blog's posts replace the template's sample posts; every other
            // content kind removes them (their author is the template's "Acme").
            const blogPosts = profile === 'blog' ? posts : [];
            await this.writeFolder(websiteDir, WEB_TEMPLATE_BLOG_DIR, blogPosts, renderPostFile);
            // A website's pages and a knowledge base's articles (with their
            // section) are the template's pages.
            if (profile === 'website' || profile === 'knowledge-base') {
                await this.writeFolder(websiteDir, WEB_TEMPLATE_PAGES_DIR, posts, renderPageFile);
            }

            const changes = await this.gitFacade.getStatus(work.gitProvider, websiteDir);
            if (changes.length === 0) {
                return { rendered: true, filesChanged: 0, commitSha: null };
            }
            await this.gitFacade.addAll(work.gitProvider, websiteDir);
            const commitSha = await this.gitFacade.commit(
                work.gitProvider,
                websiteDir,
                `content: render the generated ${profile} from the data repository`,
                committer,
            );
            throwIfGenerationCancelled(options.signal);
            await this.gitFacade.push({ dir: websiteDir }, gitOptions);
            this.logger.log(
                `Rendered ${profile} content into ${websiteOwner}/${websiteRepo}@${template.branch} ` +
                    `(${changes.length} file(s), ${posts.length} post(s)).`,
            );
            return { rendered: true, filesChanged: changes.length, commitSha };
        } finally {
            await this.gitFacade
                .removeLocalDir(work.gitProvider, websiteOwner, websiteRepo, checkoutKey)
                .catch(() => undefined);
        }
    }

    private async readSiteContent(data: DataRepository): Promise<SiteContent | null> {
        const site = await data.getSiteContent<SiteContent>();
        if (!site || site.version !== SITE_CONTENT_VERSION || typeof site.name !== 'string') {
            return null;
        }
        return site;
    }

    /**
     * The Work's items as entries to render. With `withSections` (a
     * knowledge base), each entry carries the display name of its category
     * as its `section`; a category the data repository does not list keeps
     * its stored id.
     */
    private async readPosts(
        data: DataRepository,
        site: SiteContent | null,
        withSections = false,
    ): Promise<RenderablePost[]> {
        const sectionNames = withSections ? await readSectionNames(data) : null;
        // A post that no longer parses fails the render: answering "no posts"
        // would delete every post from the live site.
        const items = (await data.getItems().catch((error: NodeJS.ErrnoException) => {
            // No `data/` folder at all: nothing generated as items (a landing page).
            if (error?.code === 'ENOENT') return [];
            throw error;
        })) as Array<
            Record<string, unknown> & {
                name: string;
                description?: string;
                slug?: string;
                markdown?: string;
            }
        >;
        const today = new Date();
        const author = site?.author ?? (site ? `The ${site.name} team` : '');
        const posts: RenderablePost[] = [];
        for (const item of items) {
            // The stored slug is the item's folder name; an older item may
            // carry one the template cannot use as a file name.
            const slug =
                item.slug && isSafePostSlug(item.slug) ? item.slug : entrySlug(item.name ?? '');
            // The redacted .md body is the one written for publishing.
            const markdown =
                (item.slug
                    ? await data.getMarkdown(item.slug).catch(() => undefined)
                    : undefined) ??
                item.markdown ??
                '';
            if (!markdown.trim()) continue;
            posts.push({
                slug,
                title: String(item.name),
                description: String(item.description ?? ''),
                date: postDate(item.updated_at, today),
                author,
                markdown,
                // A website's planned page order; the template sorts pages by it.
                ...(typeof item.order === 'number' ? { order: item.order } : {}),
                ...(sectionNames ? withSection(item.category, sectionNames) : {}),
            });
        }
        return posts;
    }

    private async writeSiteConfig(websiteDir: string, site: SiteContent): Promise<void> {
        const file = await confinedPath(websiteDir, WEB_TEMPLATE_SITE_CONFIG_PATH);
        const source = await fs.readFile(file, 'utf-8');
        // An older copy of the template has no `/pages` index: its links are
        // pointed at the home page instead of a 404.
        const pagesIndex = await confinedPath(websiteDir, WEB_TEMPLATE_PAGES_INDEX_PATH)
            .then((indexFile) => fs.stat(indexFile))
            .then(
                (stat) => stat.isFile(),
                () => false,
            );
        await fs.writeFile(file, renderSiteConfigSource(source, site, { pagesIndex }), 'utf-8');
    }

    /** Replace every Markdown file in one of the template's content folders with `entries`. */
    private async writeFolder(
        websiteDir: string,
        folder: string,
        entries: readonly RenderablePost[],
        render: (entry: RenderablePost) => string,
    ): Promise<void> {
        const dir = await confinedPath(websiteDir, folder);
        await fs.mkdir(dir, { recursive: true });
        const keep = new Set(entries.map((entry) => `${entry.slug}.md`));
        for (const file of await fs.readdir(dir, { withFileTypes: true })) {
            if (file.isFile() && file.name.endsWith('.md') && !keep.has(file.name)) {
                await fs.rm(path.join(dir, file.name), { force: true });
            }
        }
        for (const entry of entries) {
            const file = path.join(dir, `${entry.slug}.md`);
            // Remove first: a committed link of that name must not be written through.
            await fs.rm(file, { force: true });
            await fs.writeFile(file, render(entry), 'utf-8');
        }
    }
}

/**
 * Category id -> display name from the data repository's categories. A
 * missing, empty (`null`) or misshapen `categories.yml` gives an empty map:
 * the articles then keep their stored ids as section names rather than
 * failing the render.
 */
async function readSectionNames(data: DataRepository): Promise<Map<string, string>> {
    const list: unknown = await data.getCategories().catch(() => []);
    const names = new Map<string, string>();
    if (!Array.isArray(list)) return names;
    for (const category of list) {
        const { id, name } = (category ?? {}) as { id?: unknown; name?: unknown };
        if (typeof id === 'string' && typeof name === 'string' && name.trim()) {
            names.set(id, name);
        }
    }
    return names;
}

/**
 * `{ section }` for an item's category (the first one when it has several):
 * its display name from the data repository's categories, else the stored
 * value itself. Nothing when the item has no category.
 */
function withSection(category: unknown, names: ReadonlyMap<string, string>): { section?: string } {
    const first = Array.isArray(category) ? category[0] : category;
    const id =
        typeof first === 'string'
            ? first
            : first &&
                typeof first === 'object' &&
                typeof (first as { id?: unknown }).id === 'string'
              ? (first as { id: string }).id
              : '';
    const section = (names.get(id) ?? id).trim();
    return section ? { section } : {};
}

/**
 * `relative` under `root`, refusing a path whose real location (links
 * resolved, through its deepest existing ancestor) leaves `root`: the
 * website repository is the member's, and a committed link must not make
 * this write elsewhere on the server.
 */
async function confinedPath(root: string, relative: string): Promise<string> {
    const realRoot = await fs.realpath(root);
    const target = path.resolve(realRoot, relative);
    let probe = target;
    const tail: string[] = [];
    for (;;) {
        try {
            const real = await fs.realpath(probe);
            const resolved = tail.length ? path.join(real, ...tail.reverse()) : real;
            if (resolved !== realRoot && !resolved.startsWith(realRoot + path.sep)) {
                throw new Error(`Refusing to write outside the website repository: ${relative}`);
            }
            return resolved;
        } catch (error) {
            if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error;
        }
        try {
            await fs.lstat(probe);
            // A dangling link on the way.
            throw new Error(`Refusing to write through a dangling link: ${relative}`);
        } catch (error) {
            if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error;
        }
        const parent = path.dirname(probe);
        if (parent === probe) throw new Error(`Cannot resolve ${relative}`);
        tail.push(path.basename(probe));
        probe = parent;
    }
}
