import { describe, expect, it } from 'vitest';
import { inodeFloor, judgeDiskFloor, judgeInodeHeadroom, MIN_FREE_INODES } from '../resource-limits';
import type { DiskProbeIo, InodeReading } from '../telemetry-probe';
import { classifyDiskFull, measureWorkspaceInodes } from './disk-headroom';
import { assertWorkspaceDiskHeadroom } from './fleet-task-workspace';

const GIB = 1024 ** 3;

/** A probe with a stubbed `statfs`: plenty of bytes, the inodes the test asks for. */
function probe(inodes: InodeReading | null | Error | undefined, freeBytes: number | null = 50 * GIB): DiskProbeIo {
	return {
		freeBytes: () => freeBytes,
		...(inodes === undefined
			? {}
			: {
					inodes: () => {
						if (inodes instanceof Error) throw inodes;
						return inodes;
					}
				})
	};
}

describe('inodeFloor', () => {
	it('is 200 000 on a large volume and 5% of a small one', () => {
		expect(inodeFloor(2_493_680)).toBe(124_684);
		expect(inodeFloor(100_000_000)).toBe(MIN_FREE_INODES);
		expect(inodeFloor(1_000_000)).toBe(50_000);
	});
});

describe('judgeInodeHeadroom', () => {
	it('reports a volume below its floor with the free count and the floor', () => {
		expect(judgeInodeHeadroom({ free: 1_130, total: 2_493_680 })).toEqual({ free: 1_130, floor: 124_684 });
	});

	it.each<[string, InodeReading | null | undefined]>([
		['plenty free', { free: 1_000_000, total: 2_493_680 }],
		['exactly at the floor', { free: 124_684, total: 2_493_680 }],
		['unknown', null],
		['absent', undefined],
		['a filesystem that reports no inode limit', { free: 0, total: 0 }],
		['a nonsense reading', { free: Number.NaN, total: 100 }]
	])('does not refuse when the volume has %s', (_name, reading) => {
		expect(judgeInodeHeadroom(reading)).toBeNull();
	});
});

describe('measureWorkspaceInodes', () => {
	it('reads the nearest existing ancestor of a root that does not exist yet', async () => {
		const seen: string[] = [];
		const stub: DiskProbeIo = {
			freeBytes: () => 1,
			inodes: (path) => {
				seen.push(path);
				return { free: 10, total: 20 };
			}
		};
		const reading = await measureWorkspaceInodes(stub, `${process.cwd()}/no-such-root-for-inode-test/nested`);
		expect(reading).toEqual({ free: 10, total: 20 });
		expect(seen).toEqual([process.cwd()]);
	});

	it.each<[string, DiskProbeIo]>([
		['a probe without inodes', probe(undefined)],
		['a probe that throws', probe(new Error('statfs unavailable'))],
		['a probe that answers null', probe(null)],
		['a negative reading', probe({ free: -1, total: 10 })]
	])('is null for %s', async (_name, stub) => {
		expect(await measureWorkspaceInodes(stub, process.cwd())).toBeNull();
	});
});

describe('assertWorkspaceDiskHeadroom — inodes', () => {
	it('refuses with a classified out-of-inodes message while bytes are fine', async () => {
		const stub = probe({ free: 1_130, total: 2_493_680 }, 3.2 * GIB);
		await expect(assertWorkspaceDiskHeadroom(stub, 2 * GIB, process.cwd())).rejects.toMatchObject({
			code: 'disk-low',
			message: expect.stringContaining('workspace filesystem is out of inodes (1130 free')
		});
	});

	it('admits when inodes are above the floor', async () => {
		await expect(
			assertWorkspaceDiskHeadroom(probe({ free: 900_000, total: 2_493_680 }), 2 * GIB, process.cwd())
		).resolves.toBeUndefined();
	});

	it.each<[string, DiskProbeIo]>([
		['the probe has no inode reading', probe(undefined)],
		['the inode reading is unknown', probe(null)],
		['the filesystem reports no inode limit', probe({ free: 0, total: 0 })]
	])('admits when %s (only bytes fail closed)', async (_name, stub) => {
		await expect(assertWorkspaceDiskHeadroom(stub, 2 * GIB, process.cwd())).resolves.toBeUndefined();
	});

	it('still reports the byte shortfall first when both are short', async () => {
		const stub = probe({ free: 10, total: 2_493_680 }, 100);
		const error = await assertWorkspaceDiskHeadroom(stub, 2 * GIB, process.cwd()).catch((e: unknown) => e);
		expect((error as Error).message).not.toContain('inodes');
		expect((error as Error).message).toContain('floor');
	});

	it('checks no inodes when the operator switched the floor off', async () => {
		await expect(
			assertWorkspaceDiskHeadroom(probe({ free: 1, total: 2_493_680 }), null, process.cwd())
		).resolves.toBeUndefined();
	});
});

describe('judgeDiskFloor — inodes (the lease gate refuses what the provisioner refuses)', () => {
	const limits = { minFreeDiskBytes: 2 * GIB };

	it('refuses a node that is out of inodes', () => {
		const decision = judgeDiskFloor(limits, {
			diskFreeBytes: 3 * GIB,
			diskInodes: { free: 1_130, total: 2_493_680 }
		});
		expect(decision).toMatchObject({ admit: false, dimension: 'disk' });
		expect(decision?.reason).toContain('out of inodes (1130 free');
	});

	it('admits with no inode reading, or with plenty', () => {
		expect(judgeDiskFloor(limits, { diskFreeBytes: 3 * GIB })).toBeNull();
		expect(judgeDiskFloor(limits, { diskFreeBytes: 3 * GIB, diskInodes: null })).toBeNull();
		expect(
			judgeDiskFloor(limits, { diskFreeBytes: 3 * GIB, diskInodes: { free: 900_000, total: 2_493_680 } })
		).toBeNull();
	});
});

describe('classifyDiskFull — what a full workspace volume ran out of', () => {
	const root = process.cwd();

	it('says inodes when the volume is below its inode floor', async () => {
		expect(await classifyDiskFull(probe({ free: 21_000, total: 2_493_680 }), root)).toBe('inodes');
		expect(await classifyDiskFull(probe({ free: 0, total: 2_493_680 }, 0), root)).toBe('inodes');
	});

	it('says bytes when the inodes are fine', async () => {
		expect(await classifyDiskFull(probe({ free: 900_000, total: 2_493_680 }, 0), root)).toBe('bytes');
	});

	it.each<[string, DiskProbeIo | undefined]>([
		['no probe is wired', undefined],
		['the probe has no inode reading', probe(undefined)],
		['the volume has no inode limit', probe({ free: 0, total: 0 })],
		['the reading is unavailable', probe(null)],
		['the probe throws', probe(new Error('statfs failed'))]
	])('answers bytes — the long-standing meaning of "no space" — when %s', async (_name, stub) => {
		expect(await classifyDiskFull(stub, root)).toBe('bytes');
	});
});
