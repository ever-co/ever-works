import { describe, expect, it } from 'vitest';
import { buildSeedIso, level1Name } from './seed-iso';

/** A minimal ISO 9660 reader, enough to check what the writer produced. */
function readIso(iso: Buffer) {
	const S = 2048;
	const descriptors: Array<{ type: number; volumeId: string; rootExtent: number; joliet: boolean; size: number }> =
		[];
	for (let sector = 16; sector < 32; sector++) {
		const d = iso.subarray(sector * S, (sector + 1) * S);
		expect(d.subarray(1, 6).toString('ascii')).toBe('CD001');
		if (d[0] === 255) break;
		const joliet = d[0] === 2 && d.subarray(88, 91).toString('ascii') === '%/E';
		const vol = d.subarray(40, 72);
		const volumeId = joliet ? vol.swap16().toString('utf16le').trim() : vol.toString('ascii').trim();
		descriptors.push({
			type: d[0],
			volumeId,
			rootExtent: d.readUInt32LE(156 + 2),
			joliet,
			size: d.readUInt32LE(80)
		});
		expect(d.readUInt32BE(84)).toBe(d.readUInt32LE(80));
		expect(d.readUInt16LE(128)).toBe(S);
	}
	const readDir = (extent: number, joliet: boolean) => {
		const dir = iso.subarray(extent * S, (extent + 1) * S);
		const files: Record<string, string> = {};
		let off = 0;
		let records = 0;
		while (off < S && dir[off] > 0) {
			const len = dir[off];
			const fileExtent = dir.readUInt32LE(off + 2);
			expect(dir.readUInt32BE(off + 6)).toBe(fileExtent);
			const size = dir.readUInt32LE(off + 10);
			const flags = dir[off + 25];
			const idLen = dir[off + 32];
			const id = Buffer.from(dir.subarray(off + 33, off + 33 + idLen));
			records += 1;
			if (records > 2) {
				expect(flags & 2).toBe(0);
				const name = joliet ? id.swap16().toString('utf16le') : id.toString('ascii');
				files[name] = iso.subarray(fileExtent * S, fileExtent * S + size).toString('utf8');
			}
			off += len;
		}
		return files;
	};
	return { descriptors, readDir };
}

describe('the cloud-init seed ISO (FL-21)', () => {
	const files = [
		{ name: 'user-data', data: Buffer.from('#cloud-config\nusers: []\n') },
		{ name: 'meta-data', data: Buffer.from('instance-id: ewvm-x-1\n') },
		{ name: 'network-config', data: Buffer.from('version: 2\n'.repeat(400)) }
	];
	const date = new Date(Date.UTC(2026, 11, 4, 1, 2, 3));

	it('has a primary and a Joliet volume, both labelled CIDATA', () => {
		const iso = buildSeedIso(files, { date });
		expect(iso.length % 2048).toBe(0);
		const { descriptors } = readIso(iso);
		expect(descriptors.map((d) => [d.type, d.joliet, d.volumeId])).toEqual([
			[1, false, 'CIDATA'],
			[2, true, 'CIDATA']
		]);
		for (const d of descriptors) expect(d.size).toBe(iso.length / 2048);
	});

	it('serves the files under level-1 names and their real names', () => {
		const iso = buildSeedIso(files, { date });
		const { descriptors, readDir } = readIso(iso);
		const primary = readDir(descriptors[0].rootExtent, false);
		const joliet = readDir(descriptors[1].rootExtent, true);
		expect(Object.keys(primary).sort()).toEqual(['METADATA.;1', 'NETWORKC.;1', 'USERDATA.;1']);
		expect(Object.keys(joliet)).toEqual(['meta-data', 'network-config', 'user-data']);
		expect(joliet['user-data']).toBe('#cloud-config\nusers: []\n');
		expect(joliet['network-config']).toBe('version: 2\n'.repeat(400));
		expect(primary['USERDATA.;1']).toBe(joliet['user-data']);
	});

	it('is deterministic for a given date', () => {
		expect(buildSeedIso(files, { date }).equals(buildSeedIso(files, { date }))).toBe(true);
	});

	it('refuses bad input', () => {
		expect(() => buildSeedIso([])).toThrow();
		expect(() => buildSeedIso([{ name: '../x', data: Buffer.from('') }])).toThrow();
		expect(() => buildSeedIso(files, { volumeId: 'bad label!' })).toThrow();
	});

	it('keeps level-1 names unique', () => {
		const taken = new Set<string>();
		expect(level1Name('network-config', taken)).toBe('NETWORKC');
		expect(level1Name('network-config2', taken)).toBe('NETWORK1');
	});
});
