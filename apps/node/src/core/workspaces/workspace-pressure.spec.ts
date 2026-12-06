import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLogger, type LogEntry } from '../logger';
import type { DiskProbeIo } from '../telemetry-probe';
import { FleetTaskWorkspaceProvisioner } from './fleet-task-workspace';
import {
	createWorkspacePressureReclaimer,
	describePressure,
	measureWorkspacePressure,
	orderPressureRemovals
} from './workspace-pressure';
import { scanWorkspaceRoot, type WorkspaceInventory, type WorkspaceRecord } from './workspace-inventory';
import { planWorkspaceReap, runWorkspaceReap, type WorkspaceReapPlan } from './workspace-reaper';

const DAY = 24 * 60 * 60_000;
const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const GIB = 1024 ** 3;
const FLOOR = 2 * GIB;

function git(cwd: string, ...args: string[]): void {
	execFileSync('git', args, { cwd, stdio: 'pipe' });
}

describe('measureWorkspacePressure', () => {
	const probe = (freeBytes: number | null, inodes: { free: number; total: number } | null): DiskProbeIo => ({
		freeBytes: () => freeBytes,
		inodes: () => inodes
	});
	const root = process.cwd();

	it('reports the bytes floor and the inode floor separately', async () => {
		expect(
			await measureWorkspacePressure(probe(1 * GIB, { free: 900_000, total: 2_493_680 }), root, FLOOR)
		).toMatchObject({
			bytesBelowFloor: true,
			inodesBelowFloor: false
		});
		expect(
			await measureWorkspacePressure(probe(10 * GIB, { free: 21_000, total: 2_493_680 }), root, FLOOR)
		).toMatchObject({
			bytesBelowFloor: false,
			inodesBelowFloor: true
		});
	});

	it('is no pressure when the volume is fine, unreadable, has no inode limit, or the floor is off', async () => {
		for (const [bytes, inodes] of [
			[10 * GIB, { free: 900_000, total: 2_493_680 }],
			[null, null],
			[10 * GIB, { free: 0, total: 0 }]
		] as const) {
			const pressure = await measureWorkspacePressure(probe(bytes, inodes), root, FLOOR);
			expect(pressure.bytesBelowFloor || pressure.inodesBelowFloor).toBe(false);
		}
		const off = await measureWorkspacePressure(probe(1, { free: 1, total: 2_493_680 }), root, null);
		expect(off.bytesBelowFloor || off.inodesBelowFloor).toBe(false);
	});

	it('describes the breach in fixed words', async () => {
		const pressure = await measureWorkspacePressure(
			probe(1 * GIB, { free: 21_000, total: 2_493_680 }),
			root,
			FLOOR
		);
		expect(describePressure(pressure, FLOOR)).toBe(
			'1.0 GiB free, below the 2.0 GiB floor; 21000 inodes free, below the 124684 floor'
		);
	});
});

describe('orderPressureRemovals', () => {
	it('puts an orphaned repository first, then the least recently used', () => {
		const verdict = (name: string, poolPath: string, lastUsedAt: number | null) => ({
			record: { bindingKey: name, poolPath, lastUsedAt } as unknown as WorkspaceRecord,
			reason: ''
		});
		const plan = {
			remove: [
				verdict('newest', '/p/live', NOW - 1 * DAY),
				verdict('oldest', '/p/live', NOW - 9 * DAY),
				verdict('orphan', '/p/old', NOW - 2 * DAY),
				verdict('middle', '/p/live', NOW - 5 * DAY)
			]
		} as unknown as WorkspaceReapPlan;
		const ordered = orderPressureRemovals(plan, new Set(['/p/old']));
		expect(ordered.remove.map((entry) => entry.record.bindingKey)).toEqual([
			'orphan',
			'oldest',
			'middle',
			'newest'
		]);
	});
});

describe('reap under pressure — real Git worktrees, a stubbed statfs', { timeout: 60_000, concurrent: false }, () => {
	let ownedRoot: string;
	let originUrl: string;
	let gitConfigIndex: number;
	let counter = 0;
	const remoteUrl = 'https://fleet-pressure.invalid/ever/repository.git';

	const freshRoot = (): string => join(ownedRoot, `root-${(counter += 1)}`);

	const provisionAt = async (rootPath: string, taskId: string, repositoryId: string, at: number) => {
		const provisioner = new FleetTaskWorkspaceProvisioner({ rootPath, now: () => at });
		const descriptor = await provisioner.provision(taskId, {
			repositoryId,
			repoUrl: remoteUrl,
			baseRef: 'main',
			branch: `task/${taskId}`
		});
		await provisioner.release(taskId, descriptor);
		return descriptor;
	};

	/**
	 * A statfs whose free inodes follow the number of worktrees left on
	 * disk: each removal gives 30 000 back, from 10 000 free of 1 000 000
	 * (floor 50 000), so the floor is regained after exactly two removals.
	 */
	const inodeProbe = (rootPath: string, initialWorktrees: number): DiskProbeIo & { reads: () => number } => {
		let reads = 0;
		return {
			freeBytes: () => 50 * GIB,
			inodes: async () => {
				reads += 1;
				let remaining = 0;
				try {
					for (const repository of await fs.readdir(join(rootPath, 'repositories'))) {
						remaining += (
							await fs.readdir(join(rootPath, 'repositories', repository, 'worktrees')).catch(() => [])
						).length;
					}
				} catch {
					remaining = 0;
				}
				return { free: 10_000 + 30_000 * (initialWorktrees - remaining), total: 1_000_000 };
			},
			reads: () => reads
		};
	};

	beforeAll(() => {
		ownedRoot = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), 'ew-workspace-pressure-')));
		const seedDir = join(ownedRoot, 'seed');
		const originDir = join(ownedRoot, 'origin.git');
		originUrl = pathToFileURL(originDir).toString();
		mkdirSync(seedDir, { recursive: true });
		mkdirSync(originDir, { recursive: true });
		git(originDir, 'init', '--bare', '--initial-branch', 'main');
		git(seedDir, 'init', '--initial-branch', 'main');
		writeFileSync(join(seedDir, 'README.md'), 'fleet workspace\n');
		git(seedDir, 'add', 'README.md');
		git(seedDir, '-c', 'user.name=Fleet Test', '-c', 'user.email=fleet@test.invalid', 'commit', '-m', 'seed');
		git(seedDir, 'push', originUrl, 'HEAD:refs/heads/main');
		gitConfigIndex = Number(process.env.GIT_CONFIG_COUNT ?? '0');
		process.env.GIT_CONFIG_COUNT = String(gitConfigIndex + 1);
		process.env[`GIT_CONFIG_KEY_${gitConfigIndex}`] = `url.${originUrl}.insteadOf`;
		process.env[`GIT_CONFIG_VALUE_${gitConfigIndex}`] = remoteUrl;
	});

	afterAll(async () => {
		delete process.env[`GIT_CONFIG_KEY_${gitConfigIndex}`];
		delete process.env[`GIT_CONFIG_VALUE_${gitConfigIndex}`];
		if (gitConfigIndex === 0) delete process.env.GIT_CONFIG_COUNT;
		else process.env.GIT_CONFIG_COUNT = String(gitConfigIndex);
		await fs.rm(ownedRoot, { recursive: true, force: true, maxRetries: 3 });
	});

	it('removes the least recently used SAFE worktrees, regardless of age, and stops once the inodes are back', async () => {
		const rootPath = freshRoot();
		// All of them USED within the 14-day max age: only the pressure can reap them.
		const unsafe = await provisionAt(rootPath, 'unsafe', 'ever/unsafe', NOW - 9 * DAY);
		const oldest = await provisionAt(rootPath, 'oldest', 'ever/oldest', NOW - 8 * DAY);
		const middle = await provisionAt(rootPath, 'middle', 'ever/middle', NOW - 4 * DAY);
		const newest = await provisionAt(rootPath, 'newest', 'ever/newest', NOW - 1 * DAY);
		// The least recently used of all holds a commit that is nowhere else.
		writeFileSync(join(unsafe.path, 'only-here.txt'), 'x\n');
		git(unsafe.path, 'add', 'only-here.txt');
		git(unsafe.path, '-c', 'user.name=T', '-c', 'user.email=t@test.invalid', 'commit', '-m', 'local only');

		const entries: LogEntry[] = [];
		const logger = createLogger({ sink: (entry) => entries.push(entry) });
		const diskProbe = inodeProbe(rootPath, 4);
		const reclaimer = createWorkspacePressureReclaimer({
			rootPath,
			diskProbe,
			minFreeDiskBytes: FLOOR,
			logger,
			now: () => NOW
		});

		const outcome = await reclaimer.reclaim();

		expect(outcome).toMatchObject({ underPressure: true, reaped: true, stillUnderPressure: false });
		// LRU order among the safe: oldest, then middle. Then it stops.
		expect(existsSync(oldest.path)).toBe(false);
		expect(existsSync(middle.path)).toBe(false);
		expect(existsSync(newest.path)).toBe(true);
		// Never the unsafe one, however long unused.
		expect(existsSync(unsafe.path)).toBe(true);
		const info = entries.map((entry) => entry.message).join('\n');
		expect(info).toContain('under pressure (');
		expect(info).toContain('inodes free, below the 50000 floor');
		expect(info).toContain('Removed workspace');
		expect(info).toContain('back above the floors');
	});

	it('does nothing at all while the volume is above both floors', async () => {
		const rootPath = freshRoot();
		const kept = await provisionAt(rootPath, 'fine', 'ever/fine', NOW - 20 * DAY);
		const scan = vi.fn(scanWorkspaceRoot);
		const reclaimer = createWorkspacePressureReclaimer({
			rootPath,
			diskProbe: { freeBytes: () => 50 * GIB, inodes: () => ({ free: 900_000, total: 1_000_000 }) },
			minFreeDiskBytes: FLOOR,
			scan,
			now: () => NOW
		});
		expect(await reclaimer.reclaim()).toMatchObject({ underPressure: false, reaped: false, removed: 0 });
		expect(scan).not.toHaveBeenCalled();
		expect(existsSync(kept.path)).toBe(true);
	});

	it('does nothing when the floor is switched off', async () => {
		const rootPath = freshRoot();
		const scan = vi.fn(scanWorkspaceRoot);
		const reclaimer = createWorkspacePressureReclaimer({
			rootPath,
			diskProbe: { freeBytes: () => 0, inodes: () => ({ free: 0, total: 1_000_000 }) },
			minFreeDiskBytes: null,
			scan,
			now: () => NOW
		});
		expect(await reclaimer.reclaim()).toMatchObject({ underPressure: false, reaped: false });
		expect(scan).not.toHaveBeenCalled();
	});

	it('frees nothing it cannot prove safe, and does not rescan on every poll while still under pressure', async () => {
		const rootPath = freshRoot();
		const unsafe = await provisionAt(rootPath, 'only', 'ever/only', NOW - 30 * DAY);
		writeFileSync(join(unsafe.path, 'only-here.txt'), 'x\n');
		git(unsafe.path, 'add', 'only-here.txt');
		git(unsafe.path, '-c', 'user.name=T', '-c', 'user.email=t@test.invalid', 'commit', '-m', 'local only');
		const scan = vi.fn(scanWorkspaceRoot);
		let clock = NOW;
		const reclaimer = createWorkspacePressureReclaimer({
			rootPath,
			diskProbe: { freeBytes: () => 50 * GIB, inodes: () => ({ free: 1_000, total: 1_000_000 }) },
			minFreeDiskBytes: FLOOR,
			scan,
			now: () => clock
		});

		expect(await reclaimer.reclaim()).toMatchObject({ reaped: true, removed: 0, stillUnderPressure: true });
		expect(existsSync(unsafe.path)).toBe(true);
		expect(scan).toHaveBeenCalledTimes(1);

		clock += 60_000;
		expect(await reclaimer.reclaim()).toMatchObject({ underPressure: true, reaped: false });
		expect(scan).toHaveBeenCalledTimes(1);

		clock += 11 * 60_000;
		expect(await reclaimer.reclaim()).toMatchObject({ reaped: true });
		expect(scan).toHaveBeenCalledTimes(2);
	});

	it('shares one run between concurrent callers (the lease gate and a provision)', async () => {
		const rootPath = freshRoot();
		await provisionAt(rootPath, 'shared', 'ever/shared', NOW - 3 * DAY);
		const scan = vi.fn(scanWorkspaceRoot);
		const reclaimer = createWorkspacePressureReclaimer({
			rootPath,
			diskProbe: inodeProbe(rootPath, 1),
			minFreeDiskBytes: FLOOR,
			scan,
			now: () => NOW
		});
		const [first, second] = await Promise.all([reclaimer.reclaim(), reclaimer.reclaim()]);
		expect(first).toBe(second);
		expect(scan).toHaveBeenCalledTimes(1);
	});

	it('a provision that is refused for inodes reaps first and then succeeds', async () => {
		const rootPath = freshRoot();
		const victim = await provisionAt(rootPath, 'victim', 'ever/victim', NOW - 5 * DAY);
		// 10 000 inodes free at the start and 30 000 back per removal: one removal
		// leaves 40 000, still below the 50 000 floor, so a second old one goes too.
		const second = await provisionAt(rootPath, 'second', 'ever/second', NOW - 6 * DAY);
		const probe = inodeProbe(rootPath, 2);
		const reclaimer = createWorkspacePressureReclaimer({
			rootPath,
			diskProbe: probe,
			minFreeDiskBytes: FLOOR,
			now: () => NOW
		});
		const provisioner = new FleetTaskWorkspaceProvisioner({
			rootPath,
			diskProbe: probe,
			minFreeDiskBytes: FLOOR,
			reclaimUnderPressure: (signal) => reclaimer.reclaim(signal)
		});

		const descriptor = await provisioner.provision('arrives', {
			repositoryId: 'ever/arrives',
			repoUrl: remoteUrl,
			baseRef: 'main',
			branch: 'task/arrives'
		});
		expect(existsSync(descriptor.path)).toBe(true);
		expect(existsSync(victim.path)).toBe(false);
		expect(existsSync(second.path)).toBe(false);
	});

	it('never removes the worktree the provision itself is about to reuse', async () => {
		const rootPath = freshRoot();
		// The job's own checkout is the least recently used one on the node.
		const mine = await provisionAt(rootPath, 'mine', 'ever/mine', NOW - 6 * DAY);
		const other = await provisionAt(rootPath, 'other', 'ever/other', NOW - 1 * DAY);
		// Below the inode floor until ONE worktree is gone.
		const counting = inodeProbe(rootPath, 2);
		const probe: DiskProbeIo = {
			freeBytes: () => 50 * GIB,
			inodes: async () => {
				const reading = await counting.inodes!(rootPath);
				return reading && { free: reading.free * 2, total: reading.total };
			}
		};
		let provisioner: FleetTaskWorkspaceProvisioner | null = null;
		const reclaimer = createWorkspacePressureReclaimer({
			rootPath,
			diskProbe: probe,
			minFreeDiskBytes: FLOOR,
			activeBindings: () => provisioner?.activeBindingKeys() ?? new Set<string>(),
			now: () => NOW
		});
		provisioner = new FleetTaskWorkspaceProvisioner({
			rootPath,
			diskProbe: probe,
			minFreeDiskBytes: FLOOR,
			reclaimUnderPressure: (signal) => reclaimer.reclaim(signal)
		});

		const descriptor = await provisioner.provision('mine', {
			repositoryId: 'ever/mine',
			repoUrl: remoteUrl,
			baseRef: 'main',
			branch: 'task/mine'
		});
		expect(descriptor.path).toBe(mine.path);
		expect(descriptor.reused).toBe(true);
		expect(existsSync(other.path)).toBe(false);
	});

	it('keeps a binding that became active after the shared run was planned', async () => {
		const rootPath = freshRoot();
		const joining = await provisionAt(rootPath, 'joining', 'ever/joining', NOW - 6 * DAY);
		const active = new Set<string>();
		const reclaimer = createWorkspacePressureReclaimer({
			rootPath,
			diskProbe: { freeBytes: () => 50 * GIB, inodes: () => ({ free: 1_000, total: 1_000_000 }) },
			minFreeDiskBytes: FLOOR,
			activeBindings: () => active,
			// A provision reserves its binding while the run is between its plan and its removals.
			reap: (plan, deps) => {
				expect(plan.remove.map((verdict) => verdict.record.path)).toEqual([joining.path]);
				const key = plan.remove[0]?.record.bindingKey;
				if (key) active.add(key);
				return runWorkspaceReap(plan, deps);
			},
			now: () => NOW
		});
		expect(await reclaimer.reclaim()).toMatchObject({ reaped: true, removed: 0 });
		expect(existsSync(joining.path)).toBe(true);
	});

	it('two reapers of one process never work on the same worktree at once', async () => {
		const rootPath = freshRoot();
		const paths = [
			(await provisionAt(rootPath, 'twice-a', 'ever/twice-a', NOW - 6 * DAY)).path,
			(await provisionAt(rootPath, 'twice-b', 'ever/twice-b', NOW - 5 * DAY)).path
		];
		const inventory = await scanWorkspaceRoot(rootPath, { refreshRemote: true, now: () => NOW });
		const plan = planWorkspaceReap(inventory, { maxAgeMs: 0, maxCount: null }, NOW);
		expect(plan.remove).toHaveLength(2);

		const [first, second] = await Promise.all([runWorkspaceReap(plan), runWorkspaceReap(plan)]);
		expect([...first.errors, ...second.errors]).toEqual([]);
		expect(first.removed.length + second.removed.length).toBe(2);
		for (const path of paths) expect(existsSync(path)).toBe(false);
	});

	it('without a reclaimer the same provision is still refused, as before', async () => {
		const rootPath = freshRoot();
		const kept = await provisionAt(rootPath, 'kept', 'ever/kept', NOW - 5 * DAY);
		const provisioner = new FleetTaskWorkspaceProvisioner({
			rootPath,
			diskProbe: inodeProbe(rootPath, 1),
			minFreeDiskBytes: FLOOR
		});
		await expect(
			provisioner.provision('refused', {
				repositoryId: 'ever/refused',
				repoUrl: remoteUrl,
				baseRef: 'main',
				branch: 'task/refused'
			})
		).rejects.toMatchObject({ code: 'disk-low', message: expect.stringContaining('out of inodes') });
		expect(existsSync(kept.path)).toBe(true);
	});
});

describe('the shared pressure run and a caller that gives up', () => {
	it('a caller whose signal fires stops waiting; the run goes on for everyone else, with no cooldown', async () => {
		let releaseScan: () => void = () => undefined;
		const scanSignals: Array<AbortSignal | undefined> = [];
		const empty = {
			rootPath: '/r',
			exists: true,
			scannedAt: NOW,
			remoteRefreshed: true,
			repositories: [],
			totalBytes: 0,
			unrecognised: []
		} as unknown as WorkspaceInventory;
		const scan = vi.fn(async (_root: string, options?: { signal?: AbortSignal }) => {
			scanSignals.push(options?.signal);
			await new Promise<void>((resolve) => {
				releaseScan = resolve;
			});
			return empty;
		});
		const reclaimer = createWorkspacePressureReclaimer({
			rootPath: '/r',
			diskProbe: { freeBytes: () => 50 * GIB, inodes: () => ({ free: 1_000, total: 1_000_000 }) },
			minFreeDiskBytes: FLOOR,
			scan: scan as never,
			now: () => NOW
		});
		const job = new AbortController();
		const cancelled = reclaimer.reclaim(job.signal);
		const waiting = reclaimer.reclaim();
		await vi.waitFor(() => expect(scan).toHaveBeenCalledOnce());
		job.abort(new Error('job cancelled'));
		expect(await cancelled).toMatchObject({ reaped: false });
		releaseScan();
		expect(await waiting).toMatchObject({ underPressure: true, reaped: true });
		// The run was never bound to the cancelled job's signal.
		expect(scanSignals).toEqual([undefined]);
	});
});
