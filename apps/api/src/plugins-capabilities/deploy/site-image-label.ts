import { createHash } from 'node:crypto';

/**
 * The label the in-cluster builder (k8s-gitops `apps/ci-builds`, `serialize_matrix.py`) puts on the image
 * of an Ever Works web site with a data repository: the full sha of the data commit the build was started
 * for (the image holds that commit or a newer one: the build reads the data repository's HEAD itself).
 * The same commit the build's `ci-builds/k8s-build.yml` status names as `(data <sha12>)`, without that
 * status's limit (GitHub keeps at most 1000 statuses per commit and context).
 */
export const SITE_IMAGE_DATA_LABEL = 'co.ever.works.data-sha';

/** A data commit as the label carries it: 40 hex (SHA-1) or 64 (SHA-256) lower-case. */
export const DATA_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** develop→dev, stage→stage, main|master→prod, any other branch its name with `/` as `-`: the tag `k8s-build.yml` pushes. */
export function siteImageTag(branch: string): string {
    switch (branch) {
        case 'develop':
            return 'dev';
        case 'stage':
            return 'stage';
        case 'main':
        case 'master':
            return 'prod';
        default:
            return branch.replace(/\//g, '-');
    }
}

/** `ghcr.io/<owner>/<repo>:<tag>`, lower-cased as `k8s-build.yml` names it (GHCR refuses upper case). */
export function siteImageRef(owner: string, repo: string, branch: string): string {
    return `ghcr.io/${owner.toLowerCase()}/${repo.toLowerCase()}:${siteImageTag(branch)}`;
}

/**
 * The labels of a tagged image (`config.Labels` of its image config), `{}` when it has none, `null` when
 * it could not be read (network, auth, a multi-platform index, an unexpected or oversized answer). The
 * reference is `host/name:tag` with a lower-case host and name, as GHCR requires and {@link siteImageRef}
 * writes them; the tag may mix case, as Docker allows. Any other reference answers `null`.
 */
export type ImageLabelReader = (
    image: string,
    credentials?: { username: string; password: string },
) => Promise<Record<string, string> | null>;

/**
 * `host[:port]/name:tag` in the Docker reference grammar, host and name lower case: host labels of
 * letters and digits joined by `-` and `.`, name parts joined by `.`, `_`, `__` or `-` and split by `/`.
 * A leading, trailing or doubled separator (`ghcr.io.`, `-x`, `a//b`) is refused.
 */
const IMAGE_REF =
    /^([a-z0-9]+(?:-+[a-z0-9]+)*(?:\.[a-z0-9]+(?:-+[a-z0-9]+)*)*(?::\d+)?)\/([a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*):([A-Za-z0-9_][A-Za-z0-9_.-]{0,127})$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
/** One image manifest, never an index: an index would take a second manifest read. */
const MANIFEST_TYPES = [
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

/**
 * Reads an image's labels through the Docker Registry v2 token flow GHCR uses (as the k8s plugin's
 * `image-digest.ts` resolves a digest): a pull-scoped bearer token from `/token` (anonymous, or Basic
 * with a read:packages token), `GET /v2/<name>/manifests/<tag>`, then `GET /v2/<name>/blobs/<config
 * digest>`, checked against that digest. Exactly one token, one manifest and one blob request, each
 * answer at most `maxBytes`, and the whole read (bodies included) stops at one `timeoutMs` deadline, so a
 * hung registry costs a caller `timeoutMs` once, not per request. A blob redirect (GHCR sends it to its
 * storage host) is followed once, without the bearer token. Never throws.
 */
export function createImageLabelReader(
    fetchImpl?: typeof fetch,
    timeoutMs = 15_000,
    maxBytes = 4 * 1024 * 1024,
): ImageLabelReader {
    return async (image, credentials) => {
        const match = IMAGE_REF.exec(image);
        if (!match) return null;
        const [, host, name, tag] = match;
        const get = fetchImpl ?? globalThis.fetch;
        const signal = AbortSignal.timeout(timeoutMs);
        try {
            const tokenHeaders: Record<string, string> = {};
            if (credentials?.password) {
                const basic = Buffer.from(
                    `${credentials.username}:${credentials.password}`,
                ).toString('base64');
                tokenHeaders.Authorization = `Basic ${basic}`;
            }
            const scope = encodeURIComponent(`repository:${name}:pull`);
            const tokenResponse = await get(
                `https://${host}/token?scope=${scope}&service=${encodeURIComponent(host)}`,
                { headers: tokenHeaders, signal },
            );
            const tokenBody = await readJson(tokenResponse, maxBytes);
            const token = tokenBody?.token;
            if (typeof token !== 'string' || !token) return null;
            const auth = { Authorization: `Bearer ${token}` };

            const manifestResponse = await get(`https://${host}/v2/${name}/manifests/${tag}`, {
                headers: { ...auth, Accept: MANIFEST_TYPES },
                signal,
            });
            const manifest = await readJson(manifestResponse, maxBytes);
            const config = manifest?.config as { digest?: unknown } | undefined;
            const digest = config?.digest;
            if (typeof digest !== 'string' || !DIGEST.test(digest)) return null;

            let blobResponse = await get(`https://${host}/v2/${name}/blobs/${digest}`, {
                headers: auth,
                redirect: 'manual',
                signal,
            });
            const location = blobResponse.headers.get('location');
            if (blobResponse.status >= 300 && blobResponse.status < 400 && location) {
                await blobResponse.body?.cancel();
                const next = new URL(location, `https://${host}/`);
                if (next.protocol !== 'https:') return null;
                // A signed storage URL: the registry's bearer token stays with the registry.
                blobResponse = await get(next.toString(), { redirect: 'error', signal });
            }
            const blob = await readBody(blobResponse, maxBytes);
            if (!blob) return null;
            if (`sha256:${createHash('sha256').update(blob).digest('hex')}` !== digest) return null;
            const parsed = JSON.parse(blob.toString('utf8')) as { config?: { Labels?: unknown } };
            const labels = parsed?.config?.Labels;
            const out: Record<string, string> = {};
            if (labels && typeof labels === 'object') {
                for (const [key, value] of Object.entries(labels as Record<string, unknown>)) {
                    if (typeof value === 'string') out[key] = value;
                }
            }
            return out;
        } catch {
            return null;
        }
    };
}

/** The data commit an image says it holds ({@link SITE_IMAGE_DATA_LABEL}), or `null` when it names none. */
export function imageDataCommit(labels: Record<string, string> | null): string | null {
    const value = labels?.[SITE_IMAGE_DATA_LABEL]?.trim();
    return value && DATA_COMMIT.test(value) ? value : null;
}

/** The reader the image wait uses: the runtime's `fetch`, 15 s per read, 4 MiB per answer. */
export const readSiteImageLabels: ImageLabelReader = createImageLabelReader();

/** An OK response's body, at most `maxBytes` (else `null`, the rest left unread). */
async function readBody(response: Response, maxBytes: number): Promise<Buffer | null> {
    if (!response.ok) {
        await response.body?.cancel();
        return null;
    }
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body?.cancel();
        return null;
    }
    if (!response.body) return Buffer.alloc(0);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
            await reader.cancel();
            return null;
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks);
}

async function readJson(
    response: Response,
    maxBytes: number,
): Promise<Record<string, unknown> | null> {
    const body = await readBody(response, maxBytes);
    if (!body) return null;
    const parsed: unknown = JSON.parse(body.toString('utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
}
