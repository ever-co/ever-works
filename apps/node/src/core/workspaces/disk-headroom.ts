import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import { judgeInodeHeadroom } from '../resource-limits';
import { detectDiskFreeBytes, type DiskProbeIo, type InodeReading } from '../telemetry-probe';
import type { DiskFullKind } from './provision-failure-cause';

/**
 * Free bytes on the volume that will hold the workspace root.
 *
 * The root itself may not exist yet — a freshly enrolled node creates
 * `~/.ever-works/fleet-workspaces` on its first provision — and
 * `fs.statfs` on a missing path answers with an error the probe maps to
 * null, which the admission rules read as "unknown, admit". That would
 * let the very first job on an already-full machine through the gate only
 * to fail inside git. So the reading is taken on the nearest ancestor that
 * exists, which is on the same volume for every path a root can be
 * created at.
 *
 * Null still means "unknown": an unmounted volume, a runtime without
 * `statfs`, a permission error. Callers admit on null and the heartbeat
 * simply carries no figure.
 */
export async function measureWorkspaceFreeBytes(probe: DiskProbeIo, rootPath: string): Promise<number | null> {
	const candidate = await nearestExistingPath(rootPath);
	return candidate === null ? null : detectDiskFreeBytes(probe, candidate);
}

/**
 * Inodes on the volume that will hold the workspace root, read on the same
 * nearest existing ancestor as the byte reading. Null is "unknown or the
 * filesystem has no inode limit" and never refuses: bytes are what fail
 * closed. A probe that throws or answers nonsense is null as well.
 */
export async function measureWorkspaceInodes(probe: DiskProbeIo, rootPath: string): Promise<InodeReading | null> {
	if (!probe.inodes) return null;
	try {
		const candidate = await nearestExistingPath(rootPath);
		if (candidate === null) return null;
		const reading = await probe.inodes(candidate);
		if (!reading || !Number.isFinite(reading.free) || !Number.isFinite(reading.total)) return null;
		if (reading.total <= 0 || reading.free < 0) return null;
		return { free: Math.floor(reading.free), total: Math.floor(reading.total) };
	} catch {
		return null;
	}
}

/**
 * The nearest existing ancestor of `rootPath` (itself when it exists), or
 * null when an ancestor cannot be read for a reason other than "missing" or
 * none exists. Shared by the free-space reading above and the health
 * snapshot's volume reading (FL-03), so both describe the same volume.
 */
export async function nearestExistingPath(rootPath: string): Promise<string | null> {
	let candidate = rootPath;
	for (;;) {
		try {
			await fs.lstat(candidate);
			return candidate;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
				return null;
			}
			const parent = dirname(candidate);
			if (parent === candidate) {
				return null;
			}
			candidate = parent;
		}
	}
}

/**
 * Which resource a `disk-full` failure (ENOSPC / EDQUOT) ran out of, read
 * from the volume AFTER the failure: out of inodes when its free inodes are
 * below the inode floor (the same judgement the lease gate and `doctor`
 * use), bytes otherwise. No probe, an unreadable volume or a filesystem
 * without an inode limit all answer `bytes` — the long-standing meaning of
 * "no space left" — so the answer is always one of the two literals.
 */
export async function classifyDiskFull(probe: DiskProbeIo | undefined, rootPath: string): Promise<DiskFullKind> {
	if (!probe) return 'bytes';
	return judgeInodeHeadroom(await measureWorkspaceInodes(probe, rootPath)) ? 'inodes' : 'bytes';
}
