import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';
import * as yaml from 'yaml';
import { blogSiteCopy } from './__tests__/fixtures';
import { buildBlogSiteContent } from './site-content.normalize';
import {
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
