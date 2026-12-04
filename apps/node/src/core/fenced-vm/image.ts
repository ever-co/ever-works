import { createHash } from 'node:crypto';
import type { VmArch } from './state';
import { FencedVmError } from './policy';

/**
 * Fenced VM (FL-21) — the guest image: the official Debian 13 `genericcloud`
 * qcow2 from the newest DATED folder of cloud.debian.org (never `latest/`,
 * which can move between the image and the checksum download), checked
 * against that folder's SHA512SUMS while it streams, and cached by checksum.
 */

export const DEBIAN_CLOUD_INDEX = 'https://cloud.debian.org/images/cloud/trixie/';

export interface GuestImage {
	/** e.g. `debian-13-genericcloud-amd64-20261130-2678.qcow2` */
	fileName: string;
	url: string;
	sumsUrl: string;
	/** The dated folder, e.g. `20251117-2299`. */
	release: string;
	arch: VmArch;
}

export type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;

/** Files in a dated folder carry the release: `debian-13-genericcloud-amd64-20261130-2678.qcow2`. */
export function debianImageFileName(arch: VmArch, release: string): string {
	return `debian-13-genericcloud-${arch}-${release}.qcow2`;
}

/** The newest `YYYYMMDD-NNNN/` folder listed in a Debian cloud index page. */
export function newestDatedFolder(indexHtml: string): string | null {
	const seen = new Set<string>();
	for (const m of indexHtml.matchAll(/href="(\d{8}-\d{1,6})\/"/g)) seen.add(m[1]);
	const sorted = [...seen].sort((a, b) => {
		const [da, na] = a.split('-');
		const [db, nb] = b.split('-');
		return da === db ? Number(na) - Number(nb) : da < db ? -1 : 1;
	});
	return sorted.length > 0 ? sorted[sorted.length - 1] : null;
}

export async function resolveDebianCloudImage(arch: VmArch, fetchFn: FetchLike): Promise<GuestImage> {
	const res = await fetchFn(DEBIAN_CLOUD_INDEX);
	if (!res.ok) throw new FencedVmError('image_unavailable', `cannot list ${DEBIAN_CLOUD_INDEX} (HTTP ${res.status})`);
	const release = newestDatedFolder(await res.text());
	if (!release) throw new FencedVmError('image_unavailable', `no dated release folder under ${DEBIAN_CLOUD_INDEX}`);
	const fileName = debianImageFileName(arch, release);
	const base = `${DEBIAN_CLOUD_INDEX}${release}/`;
	return { fileName, url: `${base}${fileName}`, sumsUrl: `${base}SHA512SUMS`, release, arch };
}

/** The SHA-512 that a SHA512SUMS file lists for exactly `fileName`. */
export function sha512For(sums: string, fileName: string): string | null {
	for (const line of sums.split(/\r?\n/)) {
		const m = /^([0-9a-f]{128})\s+\*?(\S+)$/.exec(line.trim());
		if (m && m[2] === fileName) return m[1];
	}
	return null;
}

export interface ImageCacheFs {
	exists(path: string): Promise<boolean>;
	/** Create the cache folder (world-readable: the VM user reads the base image). */
	mkdirp(path: string): Promise<void>;
	/** Write the chunks to `path` (created/truncated), owner-writable, world-readable. */
	writeStream(path: string): { write(chunk: Uint8Array): Promise<void>; close(): Promise<void> };
	rename(from: string, to: string): Promise<void>;
	remove(path: string): Promise<void>;
	join(...parts: string[]): string;
}

export interface FetchVerifiedImageDeps {
	fetchFn: FetchLike;
	fs: ImageCacheFs;
	onProgress?: (bytes: number, total: number | null) => void;
}

/**
 * Download `img` into `cacheDir` as `<sha512>.qcow2`, hashing while it
 * streams. Only a file whose SHA-512 matches the listed one is ever renamed
 * into place; on a mismatch or any error the partial file is deleted.
 */
export async function fetchVerifiedImage(
	img: GuestImage,
	cacheDir: string,
	deps: FetchVerifiedImageDeps
): Promise<{ path: string; sha512: string; cached: boolean }> {
	const sumsRes = await deps.fetchFn(img.sumsUrl);
	if (!sumsRes.ok)
		throw new FencedVmError('image_unavailable', `cannot read ${img.sumsUrl} (HTTP ${sumsRes.status})`);
	const expected = sha512For(await sumsRes.text(), img.fileName);
	if (!expected) throw new FencedVmError('image_unavailable', `${img.sumsUrl} lists no ${img.fileName}`);
	const final = deps.fs.join(cacheDir, `${expected}.qcow2`);
	if (await deps.fs.exists(final)) return { path: final, sha512: expected, cached: true };

	await deps.fs.mkdirp(cacheDir);
	const part = deps.fs.join(cacheDir, `${expected}.qcow2.part`);
	const res = await deps.fetchFn(img.url);
	if (!res.ok || !res.body)
		throw new FencedVmError('image_unavailable', `cannot download ${img.url} (HTTP ${res.status})`);
	const total = Number(res.headers.get('content-length')) || null;
	const hash = createHash('sha512');
	const out = deps.fs.writeStream(part);
	let bytes = 0;
	try {
		const reader = res.body.getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			hash.update(value);
			bytes += value.byteLength;
			await out.write(value);
			deps.onProgress?.(bytes, total);
		}
		await out.close();
	} catch (error) {
		await out.close().catch(() => undefined);
		await deps.fs.remove(part).catch(() => undefined);
		throw error;
	}
	const actual = hash.digest('hex');
	if (actual !== expected) {
		await deps.fs.remove(part).catch(() => undefined);
		throw new FencedVmError(
			'image_checksum',
			`${img.fileName}: SHA-512 mismatch (got ${actual.slice(0, 16)}…, listed ${expected.slice(0, 16)}…); nothing kept`
		);
	}
	await deps.fs.rename(part, final);
	return { path: final, sha512: expected, cached: false };
}
