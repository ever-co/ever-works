import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { GitFacadeService } from '../../facades/git.facade';
import type { Work } from '../../entities/work.entity';
import type { User } from '../../entities/user.entity';
import { getWorkOwner } from '../../utils/work.utils';
import { slugifyText } from '../../utils/text.utils';
import { throwIfGenerationCancelled } from '../../utils/generation-cancellation.utils';
import { DataRepository, SITE_CONTENT_FILE } from '../data-generator/data-repository';
import type { WebsiteTemplateConfig } from '../website-generator/config/website-template.config';
import { WebsiteTemplateResolverService } from '../website-generator/website-template-resolver.service';
import { isSiteContentProfile, resolveGenerationProfile } from './generation-profile';
import { SITE_CONTENT_VERSION, type SiteContent } from './site-content.types';
import {
    WEB_TEMPLATE_BLOG_DIR,
    WEB_TEMPLATE_SITE_CONFIG_PATH,
    isSafePostSlug,
    postDate,
    renderPostFile,
    renderSiteConfigSource,
    type RenderablePost,
} from './web-template.render';

export type SiteContentRenderResult =
    | { rendered: true; filesChanged: number; commitSha: string | null }
    | { rendered: false; reason: 'directory-kind' | 'template-not-supported' | 'no-content' };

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
 * A directory Work, a template with no renderer and a Work with nothing
 * generated yet are no-ops.
 */
@Injectable()
export class SiteContentWebsiteRendererService {
    private readonly logger = new Logger(SiteContentWebsiteRendererService.name);

    constructor(
        private readonly gitFacade: GitFacadeService,
        private readonly websiteTemplateResolver: WebsiteTemplateResolverService,
    ) {}

    async render(
        work: Work,
        user: User,
        options: { signal?: AbortSignal } = {},
    ): Promise<SiteContentRenderResult> {
        const profile = resolveGenerationProfile(work.kind);
        if (!isSiteContentProfile(profile)) {
            return { rendered: false, reason: 'directory-kind' };
        }

        const template = await this.websiteTemplateResolver.resolveForWork(work);
        if (!isWebTemplate(template)) {
            this.logger.warn(
                `Work ${work.id} (kind "${work.kind}") uses website template "${template.id}", which has no ` +
                    `content renderer yet; its generated ${profile} content stays in the data repository only.`,
            );
            return { rendered: false, reason: 'template-not-supported' };
        }

        const workOwner = getWorkOwner(work);
        const committer = work.resolveCommitter(user);
        const gitOptions = { userId: workOwner.id, providerId: work.gitProvider, workId: work.id };

        const dataDir = await this.gitFacade.cloneOrPull(
            { owner: work.getRepoOwner(), repo: work.getDataRepo(), committer },
            gitOptions,
        );
        throwIfGenerationCancelled(options.signal);
        const data = await DataRepository.create(dataDir);
        const site = await this.readSiteContent(data);
        const posts = await this.readPosts(data, site);
        if (!site && posts.length === 0) {
            return { rendered: false, reason: 'no-content' };
        }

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
            await this.writePosts(websiteDir, posts);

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

    private async readPosts(
        data: DataRepository,
        site: SiteContent | null,
    ): Promise<RenderablePost[]> {
        const items = (await data.getItems().catch(() => [])) as Array<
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
            const slug = slugifyText(item.slug || item.name || '');
            if (!isSafePostSlug(slug)) continue;
            // The redacted .md body is the one written for publishing.
            const markdown =
                (await data.getMarkdown(slug).catch(() => undefined)) ?? item.markdown ?? '';
            if (!markdown.trim()) continue;
            posts.push({
                slug,
                title: String(item.name),
                description: String(item.description ?? ''),
                date: postDate(item.updated_at, today),
                author,
                markdown,
            });
        }
        return posts;
    }

    private async writeSiteConfig(websiteDir: string, site: SiteContent): Promise<void> {
        const file = await confinedPath(websiteDir, WEB_TEMPLATE_SITE_CONFIG_PATH);
        const source = await fs.readFile(file, 'utf-8');
        await fs.writeFile(file, renderSiteConfigSource(source, site), 'utf-8');
    }

    /** Replace every post in the template's post folder with the Work's posts. */
    private async writePosts(websiteDir: string, posts: readonly RenderablePost[]): Promise<void> {
        const blogDir = await confinedPath(websiteDir, WEB_TEMPLATE_BLOG_DIR);
        await fs.mkdir(blogDir, { recursive: true });
        const keep = new Set(posts.map((post) => `${post.slug}.md`));
        for (const entry of await fs.readdir(blogDir, { withFileTypes: true })) {
            if (entry.isFile() && entry.name.endsWith('.md') && !keep.has(entry.name)) {
                await fs.rm(path.join(blogDir, entry.name), { force: true });
            }
        }
        for (const post of posts) {
            const file = path.join(blogDir, `${post.slug}.md`);
            // Remove first: a committed link of that name must not be written through.
            await fs.rm(file, { force: true });
            await fs.writeFile(file, renderPostFile(post), 'utf-8');
        }
    }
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
