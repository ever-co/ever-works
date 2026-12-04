import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { FencedVmError } from './policy';
import { parseQcow2Header, qcow2ToFixedVhd, vhdFooter, vhdGeometry } from './qcow2';

/** A tiny qcow2 v3 (cluster_bits 16): 4 clusters = plain, zlib-compressed, unallocated, "reads as zero". */
function buildQcow2(
	opts: { version?: number; incompatible?: bigint; backing?: boolean; crypt?: number; compressionType?: number } = {}
) {
	const bits = 16;
	const cs = 1 << bits;
	const virtualSize = 4 * cs;
	const plain = Buffer.alloc(cs, 0xab);
	const second = Buffer.alloc(cs);
	for (let i = 0; i < cs; i++) second[i] = i % 251;
	const compressed = deflateRawSync(second);
	// Layout: cluster 0 header, 1 L1, 2 L2, 3 plain data, 4.. compressed data
	const l1Off = cs;
	const l2Off = 2 * cs;
	const plainOff = 3 * cs;
	const compOff = 4 * cs + 100; // not sector aligned, like real images
	const file = Buffer.alloc(compOff + compressed.length + 512);
	const h = file;
	h.writeUInt32BE(0x514649fb, 0);
	h.writeUInt32BE(opts.version ?? 3, 4);
	if (opts.backing) h.writeBigUInt64BE(4096n, 8);
	h.writeUInt32BE(bits, 20);
	h.writeBigUInt64BE(BigInt(virtualSize), 24);
	h.writeUInt32BE(opts.crypt ?? 0, 32);
	h.writeUInt32BE(1, 36); // l1 size
	h.writeBigUInt64BE(BigInt(l1Off), 40);
	h.writeBigUInt64BE(opts.incompatible ?? 0n, 72);
	h.writeUInt32BE(112, 100); // header length
	h[104] = opts.compressionType ?? 0;
	file.writeBigUInt64BE(BigInt(l2Off) | (1n << 63n), l1Off);
	file.writeBigUInt64BE(BigInt(plainOff) | (1n << 63n), l2Off);
	const x = 62n - BigInt(bits - 8);
	const sectors = Math.ceil(((compOff & 511) + compressed.length) / 512) - 1;
	file.writeBigUInt64BE((1n << 62n) | (BigInt(sectors) << x) | BigInt(compOff), l2Off + 8);
	file.writeBigUInt64BE(0n, l2Off + 16);
	file.writeBigUInt64BE(BigInt(5 * cs) | 1n, l2Off + 24); // zero flag (host offset ignored)
	plain.copy(file, plainOff);
	compressed.copy(file, compOff);
	return { file, expected: Buffer.concat([plain, second, Buffer.alloc(cs), Buffer.alloc(cs)]), virtualSize };
}

function io(file: Buffer) {
	const chunks: Buffer[] = [];
	return {
		chunks,
		reader: { read: async (pos: number, len: number) => Buffer.from(file.subarray(pos, pos + len)) },
		writer: { write: async (c: Buffer) => void chunks.push(Buffer.from(c)) }
	};
}

describe('qcow2 → fixed VHD (FL-21 Hyper-V)', () => {
	it('writes the raw disk (plain, compressed, unallocated, zero-flag clusters) and a footer', async () => {
		const { file, expected, virtualSize } = buildQcow2();
		const x = io(file);
		const uuid = Buffer.alloc(16, 7);
		const now = new Date(Date.UTC(2026, 11, 4));
		await qcow2ToFixedVhd(x.reader, x.writer, { uuid, now });
		const out = Buffer.concat(x.chunks);
		expect(out.length).toBe(virtualSize + 512);
		expect(out.subarray(0, virtualSize).equals(expected)).toBe(true);
		expect(out.subarray(virtualSize).equals(vhdFooter(virtualSize, uuid, now))).toBe(true);
	});

	it.each([
		['a backing file', { backing: true }, /backing file/],
		['encryption', { crypt: 1 }, /encrypted/],
		['the dirty bit', { incompatible: 1n }, /incompatible features/],
		['an external data file', { incompatible: 4n }, /incompatible features/],
		['extended L2', { incompatible: 16n }, /incompatible features/],
		['zstd compression', { compressionType: 1 }, /compression type 1/],
		['version 1', { version: 1 }, /version 1/]
	])('refuses %s', async (_what, opts, message) => {
		const { file } = buildQcow2(opts);
		await expect(qcow2ToFixedVhd(io(file).reader, io(file).writer)).rejects.toThrow(message);
	});

	it('refuses what is not a qcow2', () => {
		expect(() => parseQcow2Header(Buffer.alloc(112))).toThrow(FencedVmError);
	});

	it('reads a version 2 image', async () => {
		const { file, expected, virtualSize } = buildQcow2({ version: 2 });
		file.writeBigUInt64BE(0n, 2 * (1 << 16) + 24); // v2 has no zero flag: the 4th cluster is unallocated
		const x = io(file);
		await qcow2ToFixedVhd(x.reader, x.writer);
		expect(Buffer.concat(x.chunks).subarray(0, virtualSize).equals(expected)).toBe(true);
	});

	it('walks several L1 entries, an empty one, and a size that ends inside a cluster', async () => {
		// cluster_bits 10: 1 KiB clusters, 128 entries per L2 table = 128 KiB per L1 entry.
		const cs = 1024;
		const per = 128 * cs;
		const virtualSize = 2 * per + 1536; // three L1 entries; the last cluster is half used
		const file = Buffer.alloc(16 * cs);
		file.writeUInt32BE(0x514649fb, 0);
		file.writeUInt32BE(3, 4);
		file.writeUInt32BE(10, 20);
		file.writeBigUInt64BE(BigInt(virtualSize), 24);
		file.writeUInt32BE(3, 36);
		file.writeBigUInt64BE(BigInt(cs), 40);
		file.writeUInt32BE(112, 100);
		const [l2a, l2c, d0, d1, d2] = [2, 3, 4, 5, 6].map((c) => c * cs);
		file.writeBigUInt64BE(BigInt(l2a) | (1n << 63n), cs);
		file.writeBigUInt64BE(0n, cs + 8); // L1[1] empty: 128 KiB of zeros
		file.writeBigUInt64BE(BigInt(l2c) | (1n << 63n), cs + 16);
		file.writeBigUInt64BE(BigInt(d0) | (1n << 63n), l2a + 5 * 8);
		file.writeBigUInt64BE(BigInt(d1) | (1n << 63n), l2c);
		file.writeBigUInt64BE(BigInt(d2) | (1n << 63n), l2c + 8);
		file.fill(0x11, d0, d0 + cs);
		file.fill(0x22, d1, d1 + cs);
		file.fill(0x33, d2, d2 + cs);
		const expected = Buffer.alloc(virtualSize);
		expected.fill(0x11, 5 * cs, 6 * cs);
		expected.fill(0x22, 2 * per, 2 * per + cs);
		expected.fill(0x33, 2 * per + cs, 2 * per + 1536);
		const x = io(file);
		await qcow2ToFixedVhd(x.reader, x.writer);
		const out = Buffer.concat(x.chunks);
		expect(out.length).toBe(virtualSize + 512);
		expect(out.subarray(0, virtualSize).equals(expected)).toBe(true);
	});

	it('refuses a truncated image and a compressed cluster that does not fill its cluster', async () => {
		const cut = buildQcow2().file.subarray(0, 3 * (1 << 16) + 100);
		await expect(qcow2ToFixedVhd(io(cut).reader, io(cut).writer)).rejects.toThrow(/truncated/);
		const { file } = buildQcow2();
		const half = deflateRawSync(Buffer.alloc((1 << 16) / 2, 5));
		half.copy(file, 4 * (1 << 16) + 100);
		await expect(qcow2ToFixedVhd(io(file).reader, io(file).writer)).rejects.toThrow(/is short|inflate/);
	});

	it('refuses a size no VHD can hold', () => {
		const h = buildQcow2().file.subarray(0, 112);
		h.writeBigUInt64BE(2041n * 1024n ** 3n, 24);
		expect(() => parseQcow2Header(h)).toThrow(/larger than a VHD can hold/);
	});
});

describe('VHD footer', () => {
	it('has the fixed-disk fields and a valid one-complement checksum', () => {
		const size = 3 * 1024 ** 3;
		const f = vhdFooter(size, Buffer.alloc(16, 1), new Date(Date.UTC(2000, 0, 1, 0, 0, 10)));
		expect(f.length).toBe(512);
		expect(f.subarray(0, 8).toString('ascii')).toBe('conectix');
		expect(f.readBigUInt64BE(16)).toBe(0xffffffffffffffffn);
		expect(f.readUInt32BE(24)).toBe(10);
		expect(Number(f.readBigUInt64BE(48))).toBe(size);
		expect(f.readUInt32BE(60)).toBe(2);
		let sum = 0;
		for (let i = 0; i < 512; i++) if (i < 64 || i >= 68) sum += f[i];
		expect(f.readUInt32BE(64)).toBe(~sum >>> 0);
	});

	it('computes the CHS geometry of the VHD specification', () => {
		expect(vhdGeometry(3 * 1024 ** 3)).toEqual({ cylinders: 6241, heads: 16, sectorsPerTrack: 63 });
		expect(vhdGeometry(20 * 1024 ** 3)).toEqual({ cylinders: 41610, heads: 16, sectorsPerTrack: 63 });
		expect(vhdGeometry(200 * 1024 ** 3)).toEqual({ cylinders: 65535, heads: 16, sectorsPerTrack: 255 });
		expect(vhdGeometry(10 * 1024 ** 2)).toEqual({ cylinders: 301, heads: 4, sectorsPerTrack: 17 });
	});
});
