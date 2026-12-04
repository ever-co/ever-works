import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fetchVerifiedImage, newestDatedFolder, resolveDebianCloudImage, sha512For, type ImageCacheFs } from './image';
import { FencedVmError } from './policy';

function memFs() {
	const files = new Map<string, Buffer>();
	const fs: ImageCacheFs = {
		exists: async (p) => files.has(p),
		mkdirp: async () => undefined,
		writeStream: (p) => {
			const chunks: Buffer[] = [];
			files.set(p, Buffer.alloc(0));
			return {
				write: async (c) => {
					chunks.push(Buffer.from(c));
					files.set(p, Buffer.concat(chunks));
				},
				close: async () => undefined
			};
		},
		rename: async (a, b) => {
			files.set(b, files.get(a) ?? Buffer.alloc(0));
			files.delete(a);
		},
		remove: async (p) => {
			files.delete(p);
		},
		join: (...parts) => parts.join('/')
	};
	return { files, fs };
}

const IMAGE = Buffer.from('a tiny pretend qcow2');
const SHA = createHash('sha512').update(IMAGE).digest('hex');

function fetchWith(map: Record<string, string | Buffer>) {
	return async (url: string) => {
		const body = map[url];
		if (body === undefined) return new Response('nope', { status: 404 });
		const payload = typeof body === 'string' ? body : new Uint8Array(body);
		return new Response(payload, { status: 200, headers: { 'content-length': String(Buffer.byteLength(body)) } });
	};
}

describe('the guest image (FL-21)', () => {
	it('picks the newest dated folder, never latest/', () => {
		const html =
			'<a href="latest/">latest/</a><a href="20251106-2289/">x</a><a href="20251117-2299/">x</a><a href="20251117-31/">x</a>';
		expect(newestDatedFolder(html)).toBe('20251117-2299');
		expect(newestDatedFolder('<a href="latest/">')).toBeNull();
	});

	it('resolves the image and its checksum list in the same folder', async () => {
		const img = await resolveDebianCloudImage(
			'arm64',
			fetchWith({ 'https://cloud.debian.org/images/cloud/trixie/': '<a href="20251117-2299/">' })
		);
		expect(img.url).toBe(
			'https://cloud.debian.org/images/cloud/trixie/20251117-2299/debian-13-genericcloud-arm64-20251117-2299.qcow2'
		);
		expect(img.sumsUrl).toBe('https://cloud.debian.org/images/cloud/trixie/20251117-2299/SHA512SUMS');
	});

	it('reads the listed SHA-512 for exactly that file', () => {
		const sums = `${'a'.repeat(128)}  debian-13-genericcloud-amd64.raw\n${'b'.repeat(128)}  debian-13-genericcloud-amd64.qcow2\n`;
		expect(sha512For(sums, 'debian-13-genericcloud-amd64.qcow2')).toBe('b'.repeat(128));
		expect(sha512For(sums, 'debian-13-genericcloud-arm64.qcow2')).toBeNull();
	});

	const img = {
		fileName: 'debian-13-genericcloud-amd64.qcow2',
		url: 'https://x/d/debian-13-genericcloud-amd64.qcow2',
		sumsUrl: 'https://x/d/SHA512SUMS',
		release: 'd',
		arch: 'amd64' as const
	};

	it('keeps a verified image under its checksum', async () => {
		const { files, fs } = memFs();
		const got = await fetchVerifiedImage(img, '/cache', {
			fs,
			fetchFn: fetchWith({ [img.sumsUrl]: `${SHA}  ${img.fileName}\n`, [img.url]: IMAGE })
		});
		expect(got).toEqual({ path: `/cache/${SHA}.qcow2`, sha512: SHA, cached: false });
		expect(files.get(`/cache/${SHA}.qcow2`)?.equals(IMAGE)).toBe(true);
		expect([...files.keys()].some((k) => k.endsWith('.part'))).toBe(false);
	});

	it('keeps nothing on a checksum mismatch', async () => {
		const { files, fs } = memFs();
		const wrong = 'c'.repeat(128);
		await expect(
			fetchVerifiedImage(img, '/cache', {
				fs,
				fetchFn: fetchWith({ [img.sumsUrl]: `${wrong}  ${img.fileName}\n`, [img.url]: IMAGE })
			})
		).rejects.toMatchObject({ code: 'image_checksum' });
		expect(files.size).toBe(0);
	});

	it('uses the cache without downloading again', async () => {
		const { files, fs } = memFs();
		files.set(`/cache/${SHA}.qcow2`, IMAGE);
		const got = await fetchVerifiedImage(img, '/cache', {
			fs,
			fetchFn: fetchWith({ [img.sumsUrl]: `${SHA}  ${img.fileName}\n` })
		});
		expect(got.cached).toBe(true);
	});

	it('fails clearly when the list has no such file', async () => {
		const { fs } = memFs();
		await expect(
			fetchVerifiedImage(img, '/cache', { fs, fetchFn: fetchWith({ [img.sumsUrl]: '' }) })
		).rejects.toBeInstanceOf(FencedVmError);
	});
});
