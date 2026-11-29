import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';
import * as yaml from 'yaml';
import { blogSiteCopy } from './__tests__/fixtures';
import { buildBlogSiteContent, buildSiteContent } from './site-content.normalize';
import {
    detectWebTemplateFeatures,
    isSafePostSlug,
    postDate,
    renderPageFile,
    renderPostFile,
    renderSiteConfigSource,
    WEB_TEMPLATE_FALLBACK_URL,
} from './web-template.render';

/** `apps/web/lib/site.config.ts` of ever-works/web-template `main` (8343b15a). */
const TEMPLATE_SITE_CONFIG = readFileSync(
    path.join(__dirname, '__fixtures__', 'web-template.site.config.ts.txt'),
    'utf-8',
);

/**
 * The same file on `develop` (d520d34): `SiteConfig` gains the optional
 * `about?: AboutPage` (web-template #8).
 */
const DEVELOP_SITE_CONFIG = readFileSync(
    path.join(__dirname, '__fixtures__', 'web-template-develop.site.config.ts.txt'),
    'utf-8',
);

/** Type-check one in-memory file the way the template's own build would (strict). */
function typeErrors(source: string): string[] {
    const fileName = 'site.config.ts';
    const options: ts.CompilerOptions = {
        strict: true,
        noEmit: true,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        types: [],
        lib: ['lib.es2022.d.ts'],
    };
    const host = ts.createCompilerHost(options);
    const getSourceFile = host.getSourceFile.bind(host);
    // `process.env.SITE_URL` needs a declaration; the template gets it from @types/node.
    const withProcess = `declare const process: { env: Record<string, string | undefined> };\n`;
    const program = ts.createProgram([fileName], options, {
        ...host,
        getSourceFile: (name, languageVersion) =>
            name === fileName
                ? ts.createSourceFile(name, withProcess + source, languageVersion, true)
                : getSourceFile(name, languageVersion),
    });
    return ts
        .getPreEmitDiagnostics(program)
        .filter((d) => d.file?.fileName === fileName)
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
}

describe('web template rendering', () => {
    const site = buildBlogSiteContent(blogSiteCopy(), 'Rooted', 2026);

    it('the fixture itself type-checks (sanity check of the harness)', () => {
        expect(typeErrors(TEMPLATE_SITE_CONFIG)).toEqual([]);
    });

    describe('renderSiteConfigSource', () => {
        const rendered = renderSiteConfigSource(TEMPLATE_SITE_CONFIG, site);

        it('produces a site.config.ts that type-checks against the template SiteConfig', () => {
            expect(typeErrors(rendered)).toEqual([]);
        });

        it('keeps the template interfaces and replaces the Acme copy', () => {
            const interfaces = TEMPLATE_SITE_CONFIG.slice(
                0,
                TEMPLATE_SITE_CONFIG.indexOf('export const siteConfig'),
            );
            expect(rendered.startsWith(interfaces)).toBe(true);
            expect(rendered).not.toContain('Acme');
            expect(rendered).toContain('"name": "Rooted"');
            expect(rendered).toContain(
                `"url": process.env.SITE_URL || "${WEB_TEMPLATE_FALLBACK_URL}"`,
            );
        });

        it('never lets generated text out of its string literal', () => {
            const hostile = {
                ...site,
                name: '"; process.exit(1); //',
                tagline: '`${process.exit(1)}`',
            };
            const out = renderSiteConfigSource(TEMPLATE_SITE_CONFIG, hostile);
            expect(typeErrors(out)).toEqual([]);
            // Only the url line is code.
            const codeLines = out.split('\n').filter((line) => line.includes('process.'));
            expect(
                codeLines.filter((line) => !line.includes('"url": process.env.SITE_URL')),
            ).toEqual([
                expect.stringContaining('"name": "\\"; process.exit(1); //"'),
                expect.stringContaining('"tagline": "`${process.exit(1)}`"'),
            ]);
        });

        it('refuses a file that does not end with the literal, rather than guessing', () => {
            expect(() => renderSiteConfigSource('export const other = 1;\n', site)).toThrow(
                /no "export const siteConfig/,
            );
            expect(() =>
                renderSiteConfigSource(`${TEMPLATE_SITE_CONFIG}\nexport const extra = 1;\n`, site),
            ).toThrow(/does not end with the siteConfig literal/);
        });

        it('is idempotent: rendering a rendered file gives the same file', () => {
            expect(renderSiteConfigSource(rendered, site)).toBe(rendered);
        });
    });

    describe('About copy', () => {
        it('is written when the template declares SiteConfig.about, and type-checks there', () => {
            expect(site.about).toBeDefined();
            const out = renderSiteConfigSource(DEVELOP_SITE_CONFIG, site);
            expect(typeErrors(out)).toEqual([]);
            expect(out).toContain('"about": {');
            expect(out).toContain('"title": "Gardening for people without gardens"');
            // In the template's key order: after finalCta, before footer.
            expect(out.indexOf('"finalCta"')).toBeLessThan(out.indexOf('"about"'));
            expect(out.indexOf('"about"')).toBeLessThan(out.indexOf('"footer"'));
        });

        it('is left out for a template without it, so that site still type-checks', () => {
            const out = renderSiteConfigSource(TEMPLATE_SITE_CONFIG, site);
            expect(out).not.toContain('"about"');
            expect(typeErrors(out)).toEqual([]);
        });

        it('is left out when the copy has none, and the template keeps its own story', () => {
            const { about: _about, ...withoutAbout } = site;
            const out = renderSiteConfigSource(DEVELOP_SITE_CONFIG, withoutAbout);
            expect(out).not.toContain('"about"');
            expect(typeErrors(out)).toEqual([]);
        });

        it('detects the optional keys from the SiteConfig interface only', () => {
            expect(detectWebTemplateFeatures(TEMPLATE_SITE_CONFIG)).toEqual({ about: false });
            expect(detectWebTemplateFeatures(DEVELOP_SITE_CONFIG)).toEqual({ about: true });
            // An "about" nav label in the literal is not a declaration.
            expect(
                detectWebTemplateFeatures(`${TEMPLATE_SITE_CONFIG}\n// about: nothing\n`),
            ).toEqual({ about: false });
            // Nor is a nested member called "about".
            const nested = TEMPLATE_SITE_CONFIG.replace(
                /(export interface SiteConfig \{\r?\n)/,
                '$1  meta: {\n    about: string;\n  };\n',
            );
            expect(nested).toContain('    about: string;');
            expect(detectWebTemplateFeatures(nested)).toEqual({ about: false });
        });

        it('a rendered develop file re-renders to itself', () => {
            const once = renderSiteConfigSource(DEVELOP_SITE_CONFIG, site);
            expect(renderSiteConfigSource(once, site)).toBe(once);
        });
    });

    describe('renderPageFile', () => {
        it('writes the numeric order the template sorts pages by', () => {
            expect(
                renderPageFile({
                    title: 'Care',
                    description: 'How we care.',
                    markdown: 'Body.',
                    order: 2,
                }),
            ).toBe('---\ntitle: "Care"\ndescription: "How we care."\norder: 2\n---\n\nBody.\n');
        });

        it('leaves order out when the page has none, and parses back', () => {
            const file = renderPageFile({ title: 'Care', description: 'd', markdown: 'B' });
            expect(file).not.toContain('order:');
            const [, frontMatter] = /^---\n([\s\S]*?)\n---/.exec(
                renderPageFile({ title: 'Care', description: 'd', markdown: 'B', order: 0 }),
            )!;
            expect(yaml.parse(frontMatter)).toEqual({ title: 'Care', description: 'd', order: 0 });
        });
    });

    describe('renderPostFile', () => {
        it('writes the front matter the template reads, with the date kept as a string', () => {
            const file = renderPostFile({
                slug: 'soil-basics',
                title: 'Soil: the "basics"',
                description: 'What to put in a pot.',
                date: '2026-11-29',
                author: 'The Rooted team',
                markdown: '\nOpening.\n\n## Mix\n\nText.\n',
            });
            const [, frontMatter, body] = /^---\n([\s\S]*?)\n---\n\n([\s\S]*)$/.exec(file)!;
            expect(yaml.parse(frontMatter, { version: '1.1' })).toEqual({
                title: 'Soil: the "basics"',
                description: 'What to put in a pot.',
                date: '2026-11-29',
                author: 'The Rooted team',
            });
            expect(body).toBe('Opening.\n\n## Mix\n\nText.\n');
        });
    });

    it('writes a page file with title and description only', () => {
        expect(
            renderPageFile({
                title: 'Sports injuries',
                description: 'What we treat.',
                markdown: 'Body.\n',
            }),
        ).toBe('---\ntitle: "Sports injuries"\ndescription: "What we treat."\n---\n\nBody.\n');
    });

    it('writes a knowledge-base article with its section, and a page without one as before', () => {
        expect(
            renderPageFile({
                title: 'How to glaze',
                description: 'Glaze a bisque pot.',
                markdown: 'Body.\n',
                order: 2,
                section: ' Getting started ',
            }),
        ).toBe(
            '---\ntitle: "How to glaze"\ndescription: "Glaze a bisque pot."\n' +
                'section: "Getting started"\norder: 2\n---\n\nBody.\n',
        );
        expect(renderPageFile({ title: 'A', description: 'B', markdown: 'C', section: '  ' })).toBe(
            '---\ntitle: "A"\ndescription: "B"\n---\n\nC\n',
        );
    });

    describe('links to the /pages index', () => {
        const kb = buildSiteContent(
            'knowledge-base',
            blogSiteCopy({ name: 'Kiln Notes' }),
            'Kiln Notes',
            2026,
        );

        it('are kept when the template has the index, and the file type-checks', () => {
            const out = renderSiteConfigSource(TEMPLATE_SITE_CONFIG, kb, { pagesIndex: true });
            expect(typeErrors(out)).toEqual([]);
            expect(out).toContain('"href": "/pages"');
        });

        it('point at the home page topics on a template without one', () => {
            const out = renderSiteConfigSource(TEMPLATE_SITE_CONFIG, kb, { pagesIndex: false });
            expect(typeErrors(out)).toEqual([]);
            expect(out).not.toContain('"/pages"');
            expect(out).toContain('"label": "Articles",\n      "href": "/#features"');
        });

        it('change nothing for a kind that has none', () => {
            expect(renderSiteConfigSource(TEMPLATE_SITE_CONFIG, site, { pagesIndex: false })).toBe(
                renderSiteConfigSource(TEMPLATE_SITE_CONFIG, site),
            );
        });
    });

    it('accepts only plain slugs as post file names', () => {
        expect(isSafePostSlug('soil-basics_2')).toBe(true);
        for (const bad of ['', '../x', 'a/b', '.hidden', 'A', 'x.md']) {
            expect(isSafePostSlug(bad)).toBe(false);
        }
    });

    it('dates a post from its stored updated_at', () => {
        const fallback = new Date('2026-01-02T10:00:00Z');
        expect(postDate('2026-11-28 14:05', fallback)).toBe('2026-11-28');
        expect(postDate(undefined, fallback)).toBe('2026-01-02');
        expect(postDate('yesterday', fallback)).toBe('2026-01-02');
    });
});
