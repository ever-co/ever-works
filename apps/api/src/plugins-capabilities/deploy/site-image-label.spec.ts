import { createHash } from 'node:crypto';
import {
    SITE_IMAGE_DATA_LABEL,
    createImageLabelReader,
    imageDataCommit,
    siteImageRef,
    siteImageTag,
} from './site-image-label';

const DATA = 'a'.repeat(40);
/** A made-up pull token, never a real credential. */
const PULL_TOKEN = ['fake', 'pull', 'token'].join('-');
const IMAGE = 'ghcr.io/ever-works/blog-website:prod';
const sha256 = (body: string) => `sha256:${createHash('sha256').update(body).digest('hex')}`;
const CONFIG = JSON.stringify({
    architecture: 'amd64',
    config: {
        Labels: {
            'org.opencontainers.image.revision': 'f'.repeat(40),
            [SITE_IMAGE_DATA_LABEL]: DATA,
            ignored: 7,
        },
    },
});
const DIGEST = sha256(CONFIG);
const manifest = (config: string) =>
    JSON.stringify({
        schemaVersion: 2,
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        config: {
            mediaType: 'application/vnd.oci.image.config.v1+json',
            digest: sha256(config),
            size: config.length,
        },
        layers: [],
    });

type Call = { url: string; init: RequestInit };

/** GHCR in memory: `/token`, the manifest, and the config blob behind a redirect to its storage host. */
const registry = (
    over: Partial<Record<'token' | 'manifest' | 'blob' | 'storage', () => Response>> = {},
    config = CONFIG,
) => {
    const calls: Call[] = [];
    const fetchImpl = jest.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = String(input);
        calls.push({ url, init });
        if (url.startsWith('https://ghcr.io/token?')) {
            return over.token?.() ?? Response.json({ token: 'registry-token' });
        }
        if (url === 'https://ghcr.io/v2/ever-works/blog-website/manifests/prod') {
            return over.manifest?.() ?? new Response(manifest(config), { status: 200 });
        }
        if (url === `https://ghcr.io/v2/ever-works/blog-website/blobs/${sha256(config)}`) {
            return (
                over.blob?.() ??
                new Response(null, {
                    status: 307,
                    headers: {
                        location:
                            'https://pkg-containers.githubusercontent.com/ghcr1/blobs/x?sig=1',
                    },
                })
            );
        }
        if (/^https?:\/\/pkg-containers\.githubusercontent\.com\//.test(url)) {
            return over.storage?.() ?? new Response(config, { status: 200 });
        }
        return new Response('not found', { status: 404 });
    });
    return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
};
const header = (call: Call, name: string) =>
    (call.init.headers as Record<string, string> | undefined)?.[name];

describe('site image labels', () => {
    it('names the image k8s-build.yml pushes for a branch, lower-cased', () => {
        expect(siteImageTag('main')).toBe('prod');
        expect(siteImageTag('master')).toBe('prod');
        expect(siteImageTag('stage')).toBe('stage');
        expect(siteImageTag('develop')).toBe('dev');
        expect(siteImageTag('feature/x')).toBe('feature-x');
        expect(siteImageRef('Ever-Works', 'Blog-Website', 'main')).toBe(IMAGE);
    });

    it('reads the labels: one token, one manifest, one config blob; the bearer token never leaves the registry', async () => {
        const { calls, fetchImpl } = registry();

        const labels = await createImageLabelReader(fetchImpl)(IMAGE, {
            username: 'ever-works',
            password: PULL_TOKEN,
        });

        expect(labels).toEqual({
            'org.opencontainers.image.revision': 'f'.repeat(40),
            [SITE_IMAGE_DATA_LABEL]: DATA,
        });
        expect(imageDataCommit(labels)).toBe(DATA);
        expect(calls.map((c) => c.url.split('?')[0])).toEqual([
            'https://ghcr.io/token',
            'https://ghcr.io/v2/ever-works/blog-website/manifests/prod',
            `https://ghcr.io/v2/ever-works/blog-website/blobs/${DIGEST}`,
            'https://pkg-containers.githubusercontent.com/ghcr1/blobs/x',
        ]);
        expect(calls[0].url).toBe(
            'https://ghcr.io/token?scope=repository%3Aever-works%2Fblog-website%3Apull&service=ghcr.io',
        );
        expect(header(calls[0], 'Authorization')).toBe(
            `Basic ${Buffer.from(`ever-works:${PULL_TOKEN}`).toString('base64')}`,
        );
        expect(header(calls[1], 'Authorization')).toBe('Bearer registry-token');
        expect(header(calls[1], 'Accept')).not.toContain('index');
        expect(header(calls[2], 'Authorization')).toBe('Bearer registry-token');
        expect(calls[2].init.redirect).toBe('manual');
        expect(calls[3].init.headers).toBeUndefined();
        expect(calls.every((c) => c.init.signal instanceof AbortSignal)).toBe(true);
        expect(new Set(calls.map((c) => c.init.signal)).size).toBe(1); // one deadline for the read
    });

    it('asks for an anonymous token without credentials (a public package)', async () => {
        const { calls, fetchImpl } = registry({
            blob: () => new Response(CONFIG, { status: 200 }),
        });

        expect(imageDataCommit(await createImageLabelReader(fetchImpl)(IMAGE))).toBe(DATA);
        expect(header(calls[0], 'Authorization')).toBeUndefined();
        expect(calls).toHaveLength(3); // a blob served in place: no storage read
    });

    it('answers {} for an image without labels, null for any read that fails', async () => {
        const bare = registry({}, JSON.stringify({ architecture: 'amd64', config: {} }));
        expect(await createImageLabelReader(bare.fetchImpl)(IMAGE)).toEqual({});
        expect(imageDataCommit({})).toBeNull();

        const failures: Array<
            Partial<Record<'token' | 'manifest' | 'blob' | 'storage', () => Response>>
        > = [
            { token: () => new Response('denied', { status: 401 }) },
            { token: () => Response.json({}) },
            { manifest: () => new Response('denied', { status: 403 }) },
            // a multi-platform index: no config here, and no second manifest read
            {
                manifest: () =>
                    Response.json({
                        mediaType: 'application/vnd.oci.image.index.v1+json',
                        manifests: [{ digest: DIGEST }],
                    }),
            },
            { manifest: () => Response.json({ config: { digest: 'sha256:short' } }) },
            { manifest: () => new Response('{not json') },
            { blob: () => new Response('gone', { status: 404 }) },
            // a blob that is not the one the manifest names
            { storage: () => new Response(CONFIG.replace(DATA, 'b'.repeat(40))) },
            // a redirect off https
            {
                blob: () =>
                    new Response(null, {
                        status: 307,
                        headers: {
                            location: 'http://pkg-containers.githubusercontent.com/ghcr1/blobs/x',
                        },
                    }),
            },
        ];
        for (const over of failures) {
            const { fetchImpl } = registry(over);
            expect(await createImageLabelReader(fetchImpl)(IMAGE)).toBeNull();
        }
        const throwing = jest
            .fn()
            .mockRejectedValue(new Error('ECONNRESET')) as unknown as typeof fetch;
        expect(await createImageLabelReader(throwing)(IMAGE)).toBeNull();
    });

    it('refuses a malformed reference before any request', async () => {
        for (const image of [
            'not an image',
            'ghcr.io/Ever-Works/blog-website:prod', // GHCR names are lower case
            'GHCR.io/ever-works/blog-website:prod',
            'ghcr.io./ever-works/blog-website:prod',
            '-ghcr.io/ever-works/blog-website:prod',
            'ghcr..io/ever-works/blog-website:prod',
            'ghcr.io:port/ever-works/blog-website:prod',
            'ghcr.io/ever-works//blog-website:prod',
            'ghcr.io/ever-works/blog-website.:prod',
            'ghcr.io/ever-works/-blog-website:prod',
            'ghcr.io/ever-works/blog-website',
            'ghcr.io/ever-works/blog-website:.prod',
            `ghcr.io/ever-works/blog-website:${'t'.repeat(129)}`,
        ]) {
            const { calls, fetchImpl } = registry();
            expect(await createImageLabelReader(fetchImpl)(image)).toBeNull();
            expect(calls).toHaveLength(0);
        }

        // the grammar's own forms are read: a port, `__` and `-` in a name, a mixed-case tag
        const { calls, fetchImpl } = registry();
        await createImageLabelReader(fetchImpl)('registry.example:5000/a__b/c-d.e:Prod_1');
        expect(calls[0].url).toBe(
            'https://registry.example:5000/token?scope=repository%3Aa__b%2Fc-d.e%3Apull&service=registry.example%3A5000',
        );
        const tagged = registry();
        await createImageLabelReader(tagged.fetchImpl)('ghcr.io/ever-works/blog-website:Prod');
        expect(tagged.calls[1].url).toBe(
            'https://ghcr.io/v2/ever-works/blog-website/manifests/Prod',
        );
    });

    it('refuses an answer larger than its bound, declared or streamed', async () => {
        // the same answers are read under a larger bound: only the size refuses them
        const declared = () =>
            registry({
                storage: () => new Response(CONFIG, { headers: { 'content-length': '2048' } }),
            });
        expect(await createImageLabelReader(declared().fetchImpl, 10_000, 1024)(IMAGE)).toBeNull();
        expect(
            await createImageLabelReader(declared().fetchImpl, 10_000, 4096)(IMAGE),
        ).not.toBeNull();

        const padded = JSON.stringify({
            ...JSON.parse(manifest(CONFIG)),
            annotations: { pad: 'x'.repeat(2048) },
        });
        const streamed = () =>
            registry({
                manifest: () =>
                    new Response(
                        new ReadableStream({
                            start(controller) {
                                const bytes = new TextEncoder().encode(padded);
                                controller.enqueue(bytes.slice(0, 1000)); // no length declared
                                controller.enqueue(bytes.slice(1000));
                                controller.close();
                            },
                        }),
                    ),
            });
        expect(await createImageLabelReader(streamed().fetchImpl, 10_000, 1024)(IMAGE)).toBeNull();
        expect(
            imageDataCommit(
                await createImageLabelReader(streamed().fetchImpl, 10_000, 4096)(IMAGE),
            ),
        ).toBe(DATA);
    });

    it('stops the whole read at one deadline, not one per request', async () => {
        const hanging = jest.fn(
            (_input: string | URL | Request, init?: RequestInit) =>
                new Promise<Response>((_resolve, reject) => {
                    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
                }),
        ) as unknown as typeof fetch;
        expect(await createImageLabelReader(hanging, 20)(IMAGE)).toBeNull();

        // four answers of 40 ms each: every one is inside 100 ms, the read is not
        const slow = () => {
            const { fetchImpl } = registry();
            return (async (input: string | URL | Request, init?: RequestInit) => {
                await new Promise((resolve) => setTimeout(resolve, 40));
                if (init?.signal?.aborted) throw new Error('aborted');
                return fetchImpl(input, init);
            }) as typeof fetch;
        };
        expect(await createImageLabelReader(slow(), 100)(IMAGE)).toBeNull();
        expect(imageDataCommit(await createImageLabelReader(slow(), 10_000)(IMAGE))).toBe(DATA);
    });

    it('takes only a full commit sha as the data commit', () => {
        for (const value of [
            '',
            'abc',
            DATA.toUpperCase(),
            DATA.slice(0, 39),
            `${DATA}\n`,
            `${DATA} x`,
        ]) {
            expect(imageDataCommit({ [SITE_IMAGE_DATA_LABEL]: value })).toBe(
                value === `${DATA}\n` ? DATA : null,
            );
        }
        expect(imageDataCommit({ [SITE_IMAGE_DATA_LABEL]: 'c'.repeat(64) })).toBe('c'.repeat(64));
        expect(imageDataCommit(null)).toBeNull();
    });
});
