import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'yaml';
import { readEntriesPerRun } from '../../generators/site-content/entries-per-run';
import { WorksConfigService, type ResolvedWorksConfig } from '../services/works-config.service';
import { WorksConfigWriterService } from '../services/works-config-writer.service';
import { mergeWorksConfigIntoDataConfig, withoutWorkKindAndSpec } from '../works-config-data';

type WriteOptions = Parameters<WorksConfigWriterService['writeToDataRepository']>[0];

/**
 * An imported `.works/works.yml` `spec` (a blog's `generation.posts_per_run`,
 * …) reaches the new data repository's own file, for the Work's kind only, so
 * the setting holds on every later run and not only on the import run.
 */
describe('an imported works.yml spec', () => {
    const CONFIG_PATH = '.works/works.yml';
    const parser = new WorksConfigService(
        {} as unknown as ConstructorParameters<typeof WorksConfigService>[0],
    );
    const writer = () => new WorksConfigWriterService(parser);

    /** The summary an import hands on: the parsed file without `raw`. */
    const imported = (content: string): ResolvedWorksConfig => {
        const { raw: _raw, ...resolved } = parser.parse(content);
        return resolved;
    };

    const createWork = (kind: string) =>
        ({
            name: 'Acme Blog',
            kind,
            getRepoOwner: jest.fn(() => 'ever-works'),
            getDataRepo: jest.fn().mockReturnValue('acme-blog-data'),
            getMainRepo: jest.fn().mockReturnValue('acme-blog'),
            getWebsiteRepo: jest.fn().mockReturnValue('acme-blog-site'),
            scheduledUpdatesEnabled: false,
        }) as unknown as WriteOptions['work'];

    const tmpDirs: string[] = [];
    const tmpRepo = async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'works-config-imported-spec-'));
        tmpDirs.push(dir);
        return dir;
    };

    afterAll(async () => {
        await Promise.all(tmpDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
    });

    /** Write the data repository's file (after `existing`, when given) and return it parsed. */
    const write = async (options: {
        kind: string;
        importedWorksConfig?: ResolvedWorksConfig | null;
        existing?: string;
    }): Promise<{ text: string; parsed: Record<string, unknown> }> => {
        const repoDir = await tmpRepo();
        if (options.existing !== undefined) {
            await fs.mkdir(path.join(repoDir, '.works'), { recursive: true });
            await fs.writeFile(path.join(repoDir, CONFIG_PATH), options.existing, 'utf-8');
        }
        await writer().writeToDataRepository({
            work: createWork(options.kind),
            dataRepository: { dir: repoDir } as unknown as WriteOptions['dataRepository'],
            request: { name: 'Acme Blog', prompt: 'Write about Acme' },
            importedWorksConfig: options.importedWorksConfig,
        });
        const text = await fs.readFile(path.join(repoDir, CONFIG_PATH), 'utf-8');
        return { text, parsed: yaml.parse(text) as Record<string, unknown> };
    };

    const BLOG_FILE = [
        'kind: blog',
        'initial_prompt: Write about Acme',
        'spec:',
        '  kind: blog',
        '  generation:',
        '    posts_per_run: 3',
        '  feed: { enabled: true }',
        '',
    ].join('\n');

    describe('the writer', () => {
        it("carries a blog's spec into the new data repository, so later runs keep posts_per_run", async () => {
            const { parsed } = await write({
                kind: 'blog',
                importedWorksConfig: imported(BLOG_FILE),
            });

            expect(parsed.kind).toBe('blog');
            expect(parsed.spec).toEqual({
                kind: 'blog',
                generation: { posts_per_run: 3 },
                feed: { enabled: true },
            });
            // A later run reads the data repository's own file, not the import's.
            expect(readEntriesPerRun('blog', parsed)).toBe(3);
            expect(readEntriesPerRun('blog', parser.parse(yaml.stringify(parsed)))).toBe(3);
        });

        it('writes the kind into a spec that left it to the root kind', async () => {
            const { parsed } = await write({
                kind: 'blog',
                importedWorksConfig: imported(
                    'kind: blog\nspec:\n  generation:\n    posts_per_run: 4\n',
                ),
            });

            expect(parsed.spec).toEqual({ kind: 'blog', generation: { posts_per_run: 4 } });
        });

        it("writes the Work's canonical kind for the landing alias", async () => {
            const { parsed } = await write({
                kind: 'landing-page',
                importedWorksConfig: imported(
                    'kind: landing\nspec:\n  kind: Landing\n  hero:\n    headline: Acme\n',
                ),
            });

            expect(parsed.spec).toEqual({ kind: 'landing-page', hero: { headline: 'Acme' } });
        });

        it.each([
            [
                'names another kind',
                'kind: blog\nspec:\n  kind: website\n  pages:\n    - path: /about\n',
            ],
            ['names no kind, and the file none', 'spec:\n  generation:\n    posts_per_run: 3\n'],
            [
                'names a non-string kind',
                'kind: blog\nspec:\n  kind: 42\n  generation:\n    posts_per_run: 3\n',
            ],
            ['names an unknown kind', 'spec:\n  kind: storefront\n  shelves: 3\n'],
        ])('drops a spec that %s, rather than relabel it', async (_label, content) => {
            const { parsed, text } = await write({
                kind: 'blog',
                importedWorksConfig: imported(content),
            });

            expect(parsed).not.toHaveProperty('spec');
            expect(text).not.toContain('spec:');
            expect(parsed.kind).toBe('blog');
        });

        it.each([
            ['default', BLOG_FILE],
            ['repo', 'kind: repo\nspec:\n  kind: repo\n  tasks:\n    checks:\n      - pnpm test\n'],
            [
                'company',
                'kind: company\nspec:\n  kind: company\n  departments: [{ name: Sales }]\n',
            ],
        ])(
            'writes no imported spec for a %s Work, a kind an import does not create',
            async (kind, content) => {
                const { parsed } = await write({ kind, importedWorksConfig: imported(content) });

                expect(parsed).not.toHaveProperty('spec');
            },
        );

        it('keeps a spec the data repository already has, as the member wrote it', async () => {
            const { parsed } = await write({
                kind: 'blog',
                existing: 'kind: blog\nspec:\n  kind: blog\n  generation:\n    posts_per_run: 7\n',
                importedWorksConfig: imported(BLOG_FILE),
            });

            expect(parsed.spec).toEqual({ kind: 'blog', generation: { posts_per_run: 7 } });
        });

        it('fills an empty spec key with the imported spec', async () => {
            const { parsed } = await write({
                kind: 'blog',
                existing: 'kind: blog\nspec:\n',
                importedWorksConfig: imported(BLOG_FILE),
            });

            expect(parsed.spec).toMatchObject({ kind: 'blog', generation: { posts_per_run: 3 } });
        });

        it('writes no spec when there is nothing imported, as before', async () => {
            const { text } = await write({ kind: 'blog', importedWorksConfig: null });

            expect(text).not.toContain('spec:');
        });

        it('drops an imported spec that refers to itself, without failing the write', async () => {
            const spec: Record<string, unknown> = {
                kind: 'blog',
                generation: { posts_per_run: 3 },
            };
            spec.self = spec;

            const { parsed } = await write({
                kind: 'blog',
                importedWorksConfig: { kind: 'blog', spec },
            });

            expect(parsed).not.toHaveProperty('spec');
            expect(parsed.kind).toBe('blog');
        });

        it('writes no prototype keys from an imported spec and pollutes nothing', async () => {
            const spec = JSON.parse(
                '{"kind":"blog","__proto__":{"polluted":true},"generation":{"constructor":{"x":1},"posts_per_run":2}}',
            ) as Record<string, unknown>;

            const { parsed, text } = await write({
                kind: 'blog',
                importedWorksConfig: { kind: 'blog', spec },
            });

            expect(parsed.spec).toEqual({ kind: 'blog', generation: { posts_per_run: 2 } });
            expect(text).not.toMatch(/__proto__|constructor|polluted/);
            expect(Object.getPrototypeOf(parsed.spec)).toBe(Object.prototype);
        });

        it('rewrites a data repository file whose YAML alias points into itself instead of overflowing', async () => {
            const { text } = await write({
                kind: 'blog',
                existing: 'kind: blog\nmetadata: &m\n  note: hi\n  self: *m\n',
                importedWorksConfig: imported(BLOG_FILE),
            });

            const reparsed = yaml.parse(text) as { metadata: { note: string; self: unknown } };
            expect(reparsed.metadata.note).toBe('hi');
            expect(reparsed.metadata.self).toBe(reparsed.metadata);
        });
    });

    describe('the parser', () => {
        it('hands on a copy of the spec and keeps the file as parsed in raw', () => {
            const parsed = parser.parse(BLOG_FILE);

            expect(parsed.spec).toEqual(parsed.raw.spec);
            expect(parsed.spec).not.toBe(parsed.raw.spec);
        });

        it('leaves out, with a warning, a spec whose YAML alias points into itself, and never throws', () => {
            const parsed = parser.parse('kind: blog\nspec: &a\n  kind: blog\n  self: *a\n');

            expect(parsed.kind).toBe('blog');
            expect(parsed.spec).toBeUndefined();
            expect(parsed.schemaWarnings).toEqual(
                expect.arrayContaining([
                    expect.stringMatching(/^spec: .*refers to itself.*ignored$/),
                ]),
            );
            // The summary an import job carries is plain data again.
            const { raw: _raw, ...resolved } = parsed;
            expect(() => JSON.stringify(resolved)).not.toThrow();
        });

        it('drops a YAML __proto__ key from the spec it hands on', () => {
            const parsed = parser.parse(
                'kind: blog\nspec:\n  kind: blog\n  __proto__:\n    polluted: true\n',
            );

            expect(parsed.spec).toEqual({ kind: 'blog' });
        });
    });

    describe('a source config copied as a data_repo import or sync copies it', () => {
        it('leaves a default Work without the source kind and spec, so the writer decides both', async () => {
            const sourceConfig = yaml.parse(
                [
                    'kind: repo',
                    'company_name: Acme',
                    'metadata:',
                    '  initial_prompt: Build Acme',
                    'spec:',
                    '  kind: repo',
                    '  tasks:',
                    '    checks:',
                    '      - pnpm test',
                    '',
                ].join('\n'),
            ) as Record<string, unknown>;
            const copied = mergeWorksConfigIntoDataConfig(
                withoutWorkKindAndSpec(sourceConfig),
                'Acme',
                null,
            );
            const repoDir = await tmpRepo();
            await fs.mkdir(path.join(repoDir, '.works'), { recursive: true });
            await fs.writeFile(path.join(repoDir, CONFIG_PATH), yaml.stringify(copied), 'utf-8');

            await writer().writeToDataRepository({
                work: createWork('default'),
                dataRepository: { dir: repoDir } as unknown as WriteOptions['dataRepository'],
                request: { name: 'Acme' },
                importedWorksConfig: imported(yaml.stringify(sourceConfig)),
            });
            const parsed = yaml.parse(await fs.readFile(path.join(repoDir, CONFIG_PATH), 'utf-8'));

            expect(parsed).not.toHaveProperty('kind');
            expect(parsed).not.toHaveProperty('spec');
            expect(parsed).toMatchObject({
                company_name: 'Acme',
                metadata: { initial_prompt: 'Build Acme' },
            });
        });
    });
});
