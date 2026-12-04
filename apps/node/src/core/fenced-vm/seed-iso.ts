/**
 * Fenced VM (FL-21) — a tiny ISO 9660 writer for the cloud-init NoCloud seed
 * disc (`CIDATA` with `user-data`, `meta-data`, `network-config`). Written
 * here so no host needs `genisoimage`, `xorriso` or `hdiutil` (plan §3).
 *
 * Layout (2048-byte sectors): 16 empty system-area sectors, the Primary
 * Volume Descriptor (level-1 names such as `USERDATA.;1`), a Joliet
 * Supplementary Volume Descriptor (UCS-2 names such as `user-data`, which the
 * Linux kernel prefers when it mounts the disc), the terminator, the four
 * path tables, the two root directories, then the file data. Both descriptors
 * carry the volume id, because the label a disk scanner reports may come from
 * either. Pure and deterministic for a given `date`.
 */

const SECTOR = 2048;

export interface SeedFile {
	name: string;
	data: Buffer;
}

export interface SeedIsoOptions {
	volumeId?: string;
	/** Recording date of every record (defaults to now); tests pass a fixed one. */
	date?: Date;
}

function both16(buf: Buffer, off: number, v: number): void {
	buf.writeUInt16LE(v, off);
	buf.writeUInt16BE(v, off + 2);
}

function both32(buf: Buffer, off: number, v: number): void {
	buf.writeUInt32LE(v, off);
	buf.writeUInt32BE(v, off + 4);
}

function ascii(buf: Buffer, off: number, len: number, text: string): void {
	buf.fill(0x20, off, off + len);
	buf.write(text.slice(0, len), off, 'ascii');
}

function ucs2be(text: string): Buffer {
	const b = Buffer.alloc(text.length * 2);
	for (let i = 0; i < text.length; i++) b.writeUInt16BE(text.charCodeAt(i), i * 2);
	return b;
}

function ucs2Field(buf: Buffer, off: number, len: number, text: string): void {
	for (let i = 0; i + 1 < len; i += 2) buf.writeUInt16BE(0x0020, off + i);
	ucs2be(text.slice(0, Math.floor(len / 2))).copy(buf, off);
}

/** 7-byte directory-record date (ECMA-119 9.1.5), UTC. */
function dirDate(d: Date): Buffer {
	return Buffer.from([
		d.getUTCFullYear() - 1900,
		d.getUTCMonth() + 1,
		d.getUTCDate(),
		d.getUTCHours(),
		d.getUTCMinutes(),
		d.getUTCSeconds(),
		0
	]);
}

/** 17-byte volume-descriptor date (ECMA-119 8.4.26.1), UTC. */
function volDate(d: Date): Buffer {
	const p = (n: number, w = 2) => String(n).padStart(w, '0');
	const text = `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}00`;
	return Buffer.concat([Buffer.from(text, 'ascii'), Buffer.from([0])]);
}

function dirRecord(id: Buffer, extent: number, size: number, isDir: boolean, date: Date): Buffer {
	const len = 33 + id.length + (id.length % 2 === 0 ? 1 : 0);
	const r = Buffer.alloc(len);
	r[0] = len;
	r[1] = 0;
	both32(r, 2, extent);
	both32(r, 10, size);
	dirDate(date).copy(r, 18);
	r[25] = isDir ? 2 : 0;
	both16(r, 28, 1);
	r[32] = id.length;
	id.copy(r, 33);
	return r;
}

function pathTable(rootExtent: number, bigEndian: boolean): Buffer {
	const t = Buffer.alloc(10);
	t[0] = 1;
	t[1] = 0;
	if (bigEndian) {
		t.writeUInt32BE(rootExtent, 2);
		t.writeUInt16BE(1, 6);
	} else {
		t.writeUInt32LE(rootExtent, 2);
		t.writeUInt16LE(1, 6);
	}
	t[8] = 0;
	return t;
}

/** A level-1 primary name (`USERDATA.;1`) for a long name; unique within the disc. */
export function level1Name(name: string, taken: Set<string>): string {
	const base =
		name
			.toUpperCase()
			.replace(/[^A-Z0-9_]/g, '')
			.slice(0, 8) || 'FILE';
	let candidate = base;
	for (let i = 1; taken.has(candidate); i++) {
		const suffix = String(i);
		candidate = base.slice(0, 8 - suffix.length) + suffix;
	}
	taken.add(candidate);
	return candidate;
}

export function buildSeedIso(files: readonly SeedFile[], options: SeedIsoOptions = {}): Buffer {
	const volumeId = (options.volumeId ?? 'CIDATA').toUpperCase();
	if (!/^[A-Z0-9_]{1,16}$/.test(volumeId)) throw new Error(`bad volume id ${volumeId}`);
	if (files.length === 0 || files.length > 16) throw new Error('a seed disc holds 1 to 16 files');
	const date = options.date ?? new Date();
	const taken = new Set<string>();
	const entries = files.map((f) => {
		if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(f.name)) throw new Error(`bad seed file name ${f.name}`);
		if (f.data.length > 4 * 1024 * 1024) throw new Error(`seed file ${f.name} is too large`);
		return { ...f, primary: `${level1Name(f.name, taken)}.;1` };
	});

	// Fixed sectors: 16 PVD, 17 SVD, 18 terminator, 19-22 path tables, 23/24 root directories.
	const PVD = 16;
	const SVD = 17;
	const TERM = 18;
	const L_PRIMARY = 19;
	const M_PRIMARY = 20;
	const L_JOLIET = 21;
	const M_JOLIET = 22;
	const ROOT_PRIMARY = 23;
	const ROOT_JOLIET = 24;
	let next = 25;
	const placed = entries.map((e) => {
		const extent = next;
		next += Math.max(1, Math.ceil(e.data.length / SECTOR));
		return { ...e, extent };
	});
	const totalSectors = next;
	const out = Buffer.alloc(totalSectors * SECTOR);

	const buildRoot = (joliet: boolean, self: number): Buffer => {
		const recs: Buffer[] = [
			dirRecord(Buffer.from([0]), self, SECTOR, true, date),
			dirRecord(Buffer.from([1]), self, SECTOR, true, date)
		];
		const sorted = [...placed].sort((a, b) =>
			joliet ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : a.primary < b.primary ? -1 : 1
		);
		for (const e of sorted) {
			const id = joliet ? ucs2be(e.name) : Buffer.from(e.primary, 'ascii');
			recs.push(dirRecord(id, e.extent, e.data.length, false, date));
		}
		const dir = Buffer.concat(recs);
		if (dir.length > SECTOR) throw new Error('too many seed files for one directory sector');
		return dir;
	};

	const writeDescriptor = (sector: number, joliet: boolean) => {
		const d = out.subarray(sector * SECTOR, (sector + 1) * SECTOR);
		d[0] = joliet ? 2 : 1;
		d.write('CD001', 1, 'ascii');
		d[6] = 1;
		if (joliet) {
			ucs2Field(d, 8, 32, '');
			ucs2Field(d, 40, 32, volumeId);
			d.write('%/E', 88, 'ascii');
		} else {
			ascii(d, 8, 32, '');
			ascii(d, 40, 32, volumeId);
		}
		both32(d, 80, totalSectors);
		both16(d, 120, 1);
		both16(d, 124, 1);
		both16(d, 128, SECTOR);
		both32(d, 132, 10);
		d.writeUInt32LE(joliet ? L_JOLIET : L_PRIMARY, 140);
		d.writeUInt32BE(joliet ? M_JOLIET : M_PRIMARY, 148);
		dirRecord(Buffer.from([0]), joliet ? ROOT_JOLIET : ROOT_PRIMARY, SECTOR, true, date).copy(d, 156);
		const fields: Array<[number, number]> = [
			[190, 128],
			[318, 128],
			[446, 128],
			[574, 128],
			[702, 37],
			[739, 37],
			[776, 37]
		];
		for (const [off, len] of fields) {
			if (joliet) ucs2Field(d, off, len, off === 574 ? 'EVER WORKS NODE' : '');
			else ascii(d, off, len, off === 574 ? 'EVER WORKS NODE' : '');
		}
		volDate(date).copy(d, 813);
		volDate(date).copy(d, 830);
		Buffer.concat([Buffer.from('0000000000000000', 'ascii'), Buffer.from([0])]).copy(d, 847);
		volDate(date).copy(d, 864);
		d[881] = 1;
	};

	writeDescriptor(PVD, false);
	writeDescriptor(SVD, true);
	const term = out.subarray(TERM * SECTOR, (TERM + 1) * SECTOR);
	term[0] = 255;
	term.write('CD001', 1, 'ascii');
	term[6] = 1;

	pathTable(ROOT_PRIMARY, false).copy(out, L_PRIMARY * SECTOR);
	pathTable(ROOT_PRIMARY, true).copy(out, M_PRIMARY * SECTOR);
	pathTable(ROOT_JOLIET, false).copy(out, L_JOLIET * SECTOR);
	pathTable(ROOT_JOLIET, true).copy(out, M_JOLIET * SECTOR);
	buildRoot(false, ROOT_PRIMARY).copy(out, ROOT_PRIMARY * SECTOR);
	buildRoot(true, ROOT_JOLIET).copy(out, ROOT_JOLIET * SECTOR);
	for (const e of placed) e.data.copy(out, e.extent * SECTOR);
	return out;
}
