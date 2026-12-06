import type { Logger } from '../logger';
import { formatBytes, judgeInodeHeadroom } from '../resource-limits';
import type { DiskProbeIo, InodeReading } from '../telemetry-probe';
import { measureWorkspaceFreeBytes, measureWorkspaceInodes } from './disk-headroom';
import { findOrphanedPools, readProvisionedRepositories } from './provisioned-repositories';
import {
	planWorkspaceReap,
	runWorkspaceReap,
	type WorkspaceReapPlan,
	type WorkspaceReapResult
} from './workspace-reaper';
import { scanWorkspaceRoot } from './workspace-inventory';

/**
 * Reap under pressure (self-build program note §6, R8).
 *
 * The age-based reaper frees a node over days; a node whose volume is out
 * of inodes or bytes cannot wait for that. Under pressure the same proof
 * decides what may go — nothing is eligible that the normal reaper would
 * keep — but the max age no longer does: the least recently used eligible
 * worktrees are removed, one at a time, until the volume is back above both
 * floors, and then the reap stops.
 */

export interface WorkspacePressure {
	bytesBelowFloor: boolean;
	inodesBelowFloor: boolean;
	freeBytes: number | null;
	inodes: InodeReading | null;
}

/** True when either floor is breached. */
export function isUnderPressure(pressure: Pick<WorkspacePressure, 'bytesBelowFloor' | 'inodesBelowFloor'>): boolean {
	return pressure.bytesBelowFloor || pressure.inodesBelowFloor;
}

/**
 * Read both floors on the workspace volume. An unreadable reading is NOT
 * pressure here: this decides whether to reap, and a reap needs a reason it
 * can name; the gates elsewhere refuse on the unreadable case.
 */
export async function measureWorkspacePressure(
	probe: DiskProbeIo,
	rootPath: string,
	minFreeDiskBytes: number | null
): Promise<WorkspacePressure> {
	if (minFreeDiskBytes === null)
		return { bytesBelowFloor: false, inodesBelowFloor: false, freeBytes: null, inodes: null };
	const [freeBytes, inodes] = await Promise.all([
		measureWorkspaceFreeBytes(probe, rootPath),
		measureWorkspaceInodes(probe, rootPath)
	]);
	return {
		bytesBelowFloor: freeBytes !== null && freeBytes < minFreeDiskBytes,
		inodesBelowFloor: judgeInodeHeadroom(inodes) !== null,
		freeBytes,
		inodes
	};
}

export function describePressure(pressure: WorkspacePressure, minFreeDiskBytes: number | null): string {
	const parts: string[] = [];
	if (pressure.bytesBelowFloor && pressure.freeBytes !== null && minFreeDiskBytes !== null) {
		parts.push(`${formatBytes(pressure.freeBytes)} free, below the ${formatBytes(minFreeDiskBytes)} floor`);
	}
	const low = judgeInodeHeadroom(pressure.inodes);
	if (pressure.inodesBelowFloor && low) {
		parts.push(`${low.free} inodes free, below the ${low.floor} floor`);
	}
	return parts.join('; ');
}

export interface WorkspacePressureReclaimerOptions {
	rootPath: string;
	diskProbe: DiskProbeIo | undefined;
	/** The byte floor in force; null = switched off, which also switches this off. */
	minFreeDiskBytes: number | null;
	logger?: Logger;
	/** Bindings this process holds; belt and braces over the on-disk lease. */
	activeBindings?: () => ReadonlySet<string>;
	scan?: typeof scanWorkspaceRoot;
	reap?: typeof runWorkspaceReap;
	now?: () => number;
	/** After a reap that left the volume under a floor, wait this long before scanning again. */
	cooldownMs?: number;
}

export interface WorkspacePressureOutcome {
	/** The volume was under a floor when asked. */
	underPressure: boolean;
	/** A scan and reap actually ran for this call (not skipped by the cooldown). */
	reaped: boolean;
	removed: number;
	/** Still below a floor after the reap (or skipped). */
	stillUnderPressure: boolean;
}

export interface WorkspacePressureReclaimer {
	/** Reap until both floors hold, or nothing eligible is left. Concurrent callers share one run. */
	reclaim(signal?: AbortSignal): Promise<WorkspacePressureOutcome>;
}

/** Eligible-but-not-enough: do not rescan every poll. */
export const DEFAULT_PRESSURE_COOLDOWN_MS = 10 * 60_000;

const NO_PRESSURE: WorkspacePressureOutcome = {
	underPressure: false,
	reaped: false,
	removed: 0,
	stillUnderPressure: false
};

/**
 * Order a pressure plan: worktrees of an orphaned repository first (nobody
 * will ask for them again), then least recently used first. The plan's own
 * `remove` list is every eligible worktree; the executor stops early.
 */
export function orderPressureRemovals(plan: WorkspaceReapPlan, orphanedPools: ReadonlySet<string>): WorkspaceReapPlan {
	const rank = (verdict: WorkspaceReapPlan['remove'][number]): number =>
		verdict.record.poolPath !== null && orphanedPools.has(verdict.record.poolPath) ? 0 : 1;
	const remove = [...plan.remove].sort(
		(left, right) =>
			rank(left) - rank(right) ||
			(left.record.lastUsedAt ?? Number.MAX_SAFE_INTEGER) - (right.record.lastUsedAt ?? Number.MAX_SAFE_INTEGER)
	);
	return { ...plan, remove };
}

export function createWorkspacePressureReclaimer(
	options: WorkspacePressureReclaimerOptions
): WorkspacePressureReclaimer {
	const scan = options.scan ?? scanWorkspaceRoot;
	const reap = options.reap ?? runWorkspaceReap;
	const now = options.now ?? (() => Date.now());
	const cooldownMs = options.cooldownMs ?? DEFAULT_PRESSURE_COOLDOWN_MS;
	let inFlight: Promise<WorkspacePressureOutcome> | null = null;
	let retryNotBefore = 0;

	const measure = (): Promise<WorkspacePressure> =>
		measureWorkspacePressure(options.diskProbe!, options.rootPath, options.minFreeDiskBytes);

	const run = async (signal: AbortSignal | undefined): Promise<WorkspacePressureOutcome> => {
		if (!options.diskProbe || options.minFreeDiskBytes === null) return NO_PRESSURE;
		const before = await measure();
		if (!isUnderPressure(before)) return NO_PRESSURE;
		if (now() < retryNotBefore) {
			return { underPressure: true, reaped: false, removed: 0, stillUnderPressure: true };
		}
		const why = describePressure(before, options.minFreeDiskBytes);
		options.logger?.warn(
			`Workspace volume under pressure (${why}): reaping the least recently used safe worktrees`
		);
		try {
			const inventory = await scan(options.rootPath, {
				refreshRemote: true,
				// A byte walk of a node that is out of inodes is the slow part; the
				// volume's own reading says when to stop.
				measureSize: false,
				now,
				...(signal ? { signal } : {})
			});
			const registry = await readProvisionedRepositories(options.rootPath);
			const orphans = findOrphanedPools(inventory, registry, now());
			const plan = orderPressureRemovals(
				planWorkspaceReap(
					inventory,
					{ maxAgeMs: 0, maxCount: null, orphanedPools: orphans },
					now(),
					options.activeBindings?.()
				),
				orphans
			);
			const result: WorkspaceReapResult = await reap(plan, {
				...(options.logger ? { logger: options.logger } : {}),
				now,
				...(signal ? { signal } : {}),
				shouldStop: async () => !isUnderPressure(await measure()),
				// Re-read before every removal: a provision that joined this run
				// after it was planned has reserved its bindings since.
				isBindingActive: (bindingKey) => options.activeBindings?.().has(bindingKey) === true
			});
			const after = await measure();
			const still = isUnderPressure(after);
			if (still) retryNotBefore = now() + cooldownMs;
			options.logger?.info(
				`Workspace pressure reap: removed ${result.removed.length} worktree(s) and ${result.removedPools.length} pool(s)${
					result.errors.length > 0 ? `, ${result.errors.length} error(s)` : ''
				}; ${still ? `still under pressure (${describePressure(after, options.minFreeDiskBytes)})` : 'back above the floors'}`
			);
			return {
				underPressure: true,
				reaped: true,
				removed: result.removed.length + result.removedPools.length,
				stillUnderPressure: still
			};
		} catch (error) {
			retryNotBefore = now() + cooldownMs;
			options.logger?.warn(
				`Workspace pressure reap failed: ${error instanceof Error ? error.message : String(error)}`
			);
			return { underPressure: true, reaped: false, removed: 0, stillUnderPressure: true };
		}
	};

	return {
		reclaim(signal) {
			if (!inFlight) {
				// The run is SHARED, so no one caller's signal may end it: a
				// cancelled job would otherwise abort every other caller's reap
				// and put the reclaimer into its cooldown. A caller whose signal
				// fires just stops waiting.
				inFlight = run(undefined).finally(() => {
					inFlight = null;
				});
			}
			return signal ? stopWaitingOnAbort(inFlight, signal) : inFlight;
		}
	};
}

const ABANDONED: WorkspacePressureOutcome = {
	underPressure: true,
	reaped: false,
	removed: 0,
	stillUnderPressure: true
};

function stopWaitingOnAbort(
	run: Promise<WorkspacePressureOutcome>,
	signal: AbortSignal
): Promise<WorkspacePressureOutcome> {
	if (signal.aborted) return Promise.resolve(ABANDONED);
	return new Promise((resolve) => {
		const onAbort = (): void => resolve(ABANDONED);
		signal.addEventListener('abort', onAbort, { once: true });
		void run.then(
			(outcome) => {
				signal.removeEventListener('abort', onAbort);
				resolve(outcome);
			},
			() => {
				signal.removeEventListener('abort', onAbort);
				resolve(ABANDONED);
			}
		);
	});
}
