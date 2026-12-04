import { randomBytes } from 'node:crypto';
import { constants as zlibConstants, inflateRawSync } from 'node:zlib';
import { FencedVmError } from './policy';

/**
 * Fenced VM (FL-21, plan §3 and §4.3) — the Debian cloud image is a qcow2 (~330 MB); Hyper-V needs a VHD(X). The
 * raw image would be a 3 GiB download, and Windows has no qcow2 tool, so this reads the qcow2 itself and writes a
 * FIXED VHD (the raw disk plus a 512-byte footer), which `Convert-VHD` then turns into a dynamic VHDX.
 *
 * Supported: qcow2 versions 2 and 3, plain and zlib-compressed clusters, unallocated clusters and the v3
 * "reads as zero" flag. Refused (nothing is guessed): a backing file, encryption, any incompatible feature bit
 * (dirty, corrupt, external data file, a compression type other than zlib, extended L2 entries), bad magic.
 */

export interface Qcow2Reader {
	/** Read exactly `length` bytes at `position` (short only at the end of the file). */
	read(position: number, length: number): Promise<Buffer>;
}

export interface Qcow2Writer {
	write(chunk: Buffer): Promise<void>;
}

export interface Qcow2Header {
	version: number;
	clusterBits: number;
	virtualSize: number;
	l1Size: number;
	l1TableOffset: number;
}

const MAGIC = 0x514649fb; // 'Q' 'F' 'I' 0xfb
const OFFSET_MASK = 0x00fffffffffffe00n;
const COMPRESSED = 1n << 62n;
const ZERO_FLAG = 1n;

export function parseQcow2Header(h: Buffer): Qcow2Header {
	if (h.length < 72 || h.readUInt32BE(0) !== MAGIC) throw new FencedVmError('image_unavailable', 'not a qcow2 image');
	const version = h.readUInt32BE(4);
	if (version !== 2 && version !== 3)
		throw new FencedVmError('image_unavailable', `qcow2 version ${version} is not supported`);
	if (h.readBigUInt64BE(8) !== 0n)
		throw new FencedVmError('image_unavailable', 'qcow2 images with a backing file are not supported');
	const clusterBits = h.readUInt32BE(20);
	if (clusterBits < 9 || clusterBits > 21)
		throw new FencedVmError('image_unavailable', `bad qcow2 cluster size 2^${clusterBits}`);
	if (h.readUInt32BE(32) !== 0)
		throw new FencedVmError('image_unavailable', 'encrypted qcow2 images are not supported');
	if (version === 3) {
		if (h.length < 104) throw new FencedVmError('image_unavailable', 'truncated qcow2 v3 header');
		const incompatible = h.readBigUInt64BE(72);
		if (incompatible !== 0n) {
			throw new FencedVmError(
				'image_unavailable',
				`qcow2 incompatible features 0x${incompatible.toString(16)} (dirty, corrupt, external data, non-zlib compression or extended L2) are not supported`
			);
		}
		const headerLength = h.readUInt32BE(100);
		if (headerLength > 104 && h.length > 104 && h[104] !== 0) {
			throw new FencedVmError(
				'image_unavailable',
				`qcow2 compression type ${h[104]} is not supported (zlib only)`
			);
		}
	}
	const virtualSize = Number(h.readBigUInt64BE(24));
	if (!Number.isSafeInteger(virtualSize) || virtualSize <= 0 || virtualSize % 512 !== 0) {
		throw new FencedVmError('image_unavailable', `bad qcow2 virtual size ${virtualSize}`);
	}
	// A VHD holds at most 2040 GiB (and a cloud image is a few GiB).
	if (virtualSize > VHD_MAX_BYTES) {
		throw new FencedVmError('image_unavailable', `qcow2 virtual size ${virtualSize} is larger than a VHD can hold`);
	}
	return {
		version,
		clusterBits,
		virtualSize,
		l1Size: h.readUInt32BE(36),
		l1TableOffset: Number(h.readBigUInt64BE(40))
	};
}

const VHD_MAX_BYTES = 2040 * 1024 ** 3;

/** The cluster contents for one L2 entry. */
async function readCluster(entry: bigint, header: Qcow2Header, reader: Qcow2Reader): Promise<Buffer | null> {
	const clusterSize = 1 << header.clusterBits;
	if (entry & COMPRESSED) {
		const x = 62n - BigInt(header.clusterBits - 8);
		const offset = Number(entry & ((1n << x) - 1n));
		const sectors = Number((entry >> x) & ((1n << BigInt(header.clusterBits - 8)) - 1n));
		const length = (sectors + 1) * 512 - (offset & 511);
		const data = await reader.read(offset, length);
		let out: Buffer;
		try {
			// Never more than one cluster: a corrupt stream cannot inflate without bound.
			out = inflateRawSync(data, { finishFlush: zlibConstants.Z_SYNC_FLUSH, maxOutputLength: clusterSize });
		} catch (error) {
			throw new FencedVmError(
				'image_unavailable',
				`qcow2 compressed cluster at ${offset} does not inflate: ${(error as Error).message}`
			);
		}
		// As qemu: a compressed cluster must fill the whole cluster.
		if (out.length !== clusterSize)
			throw new FencedVmError('image_unavailable', `qcow2 compressed cluster at ${offset} is short`);
		return out;
	}
	if (header.version === 3 && entry & ZERO_FLAG) return null;
	const offset = Number(entry & OFFSET_MASK);
	if (offset === 0) return null;
	return readExactly(reader, offset, clusterSize, 'data cluster');
}

/** A read that must return every byte asked for: a short one means the file is truncated. */
async function readExactly(reader: Qcow2Reader, position: number, length: number, what: string): Promise<Buffer> {
	const data = await reader.read(position, length);
	if (data.length !== length)
		throw new FencedVmError(
			'image_unavailable',
			`qcow2 ${what} at ${position} is cut short: the image is truncated`
		);
	return data;
}

/**
 * Stream the raw disk of a qcow2 into `writer` (zeros where nothing is allocated), then the VHD footer.
 * Never holds more than one L2 table and one cluster in memory.
 */
export async function qcow2ToFixedVhd(
	reader: Qcow2Reader,
	writer: Qcow2Writer,
	options: { now?: Date; uuid?: Buffer; onProgress?: (done: number, total: number) => void } = {}
): Promise<{ virtualSize: number }> {
	const header = parseQcow2Header(await readExactly(reader, 0, 112, 'header'));
	const clusterSize = 1 << header.clusterBits;
	const l2Entries = clusterSize / 8;
	const totalClusters = Math.ceil(header.virtualSize / clusterSize);
	const neededL1 = Math.ceil(totalClusters / l2Entries);
	if (header.l1Size < neededL1)
		throw new FencedVmError('image_unavailable', 'qcow2 L1 table is too small for its size');
	const l1 = await readExactly(reader, header.l1TableOffset, neededL1 * 8, 'L1 table');
	const zero = Buffer.alloc(clusterSize);
	let written = 0;
	for (let i = 0; i < neededL1; i++) {
		const l2Offset = Number(l1.readBigUInt64BE(i * 8) & OFFSET_MASK);
		const l2 = l2Offset === 0 ? null : await readExactly(reader, l2Offset, clusterSize, 'L2 table');
		for (let j = 0; j < l2Entries && written < header.virtualSize; j++) {
			const entry = l2 ? l2.readBigUInt64BE(j * 8) : 0n;
			const cluster = entry === 0n ? null : await readCluster(entry, header, reader);
			const take = Math.min(clusterSize, header.virtualSize - written);
			await writer.write((cluster ?? zero).subarray(0, take));
			written += take;
		}
		options.onProgress?.(written, header.virtualSize);
	}
	await writer.write(vhdFooter(header.virtualSize, options.uuid ?? randomBytes(16), options.now ?? new Date()));
	return { virtualSize: header.virtualSize };
}

/** CHS geometry of a VHD (the algorithm in the VHD specification, appendix "CHS calculation"). */
export function vhdGeometry(sizeBytes: number): { cylinders: number; heads: number; sectorsPerTrack: number } {
	let totalSectors = Math.floor(sizeBytes / 512);
	if (totalSectors > 65535 * 16 * 255) totalSectors = 65535 * 16 * 255;
	let sectorsPerTrack: number;
	let heads: number;
	let cylinderTimesHeads: number;
	if (totalSectors >= 65535 * 16 * 63) {
		sectorsPerTrack = 255;
		heads = 16;
		cylinderTimesHeads = Math.floor(totalSectors / sectorsPerTrack);
	} else {
		sectorsPerTrack = 17;
		cylinderTimesHeads = Math.floor(totalSectors / sectorsPerTrack);
		heads = Math.floor((cylinderTimesHeads + 1023) / 1024);
		if (heads < 4) heads = 4;
		if (cylinderTimesHeads >= heads * 1024 || heads > 16) {
			sectorsPerTrack = 31;
			heads = 16;
			cylinderTimesHeads = Math.floor(totalSectors / sectorsPerTrack);
		}
		if (cylinderTimesHeads >= heads * 1024) {
			sectorsPerTrack = 63;
			heads = 16;
			cylinderTimesHeads = Math.floor(totalSectors / sectorsPerTrack);
		}
	}
	return { cylinders: Math.floor(cylinderTimesHeads / heads), heads, sectorsPerTrack };
}

/** The 512-byte footer of a FIXED VHD (VHD specification, "Hard Disk Footer Format"). */
export function vhdFooter(sizeBytes: number, uuid: Buffer, now: Date): Buffer {
	if (uuid.length !== 16) throw new Error('a VHD unique id is 16 bytes');
	const f = Buffer.alloc(512);
	f.write('conectix', 0, 'ascii');
	f.writeUInt32BE(0x00000002, 8); // features: reserved bit always set
	f.writeUInt32BE(0x00010000, 12); // file format version 1.0
	f.writeBigUInt64BE(0xffffffffffffffffn, 16); // data offset: none for a fixed disk
	f.writeUInt32BE(Math.max(0, Math.floor((now.getTime() - Date.UTC(2000, 0, 1)) / 1000)) >>> 0, 24);
	f.write('ewvm', 28, 'ascii'); // creator application
	f.writeUInt32BE(0x00010000, 32); // creator version
	f.write('Wi2k', 36, 'ascii'); // creator host OS
	f.writeBigUInt64BE(BigInt(sizeBytes), 40); // original size
	f.writeBigUInt64BE(BigInt(sizeBytes), 48); // current size
	const g = vhdGeometry(sizeBytes);
	f.writeUInt16BE(g.cylinders, 56);
	f[58] = g.heads;
	f[59] = g.sectorsPerTrack;
	f.writeUInt32BE(2, 60); // disk type: fixed
	uuid.copy(f, 68);
	let sum = 0;
	for (let i = 0; i < 512; i++) if (i < 64 || i >= 68) sum += f[i];
	f.writeUInt32BE(~sum >>> 0, 64);
	return f;
}
