import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	findOrphanedPools,
	normalizeRepositoryUrl,
	ORPHAN_WINDOW_MS,
	orphanWindowFor,
	PROVISIONED_REPOSITORIES_FILE,
	readProvisionedRepositories,
	recordProvisionedRepositories,
	REGISTRY_REFRESH_MS,
	type ProvisionedRepositories
} from './provisioned-repositories';
import type { WorkspaceInventory, WorkspacePoolRecord, WorkspaceRecord } from './workspace-inventory';
import { planWorkspaceReap, startWorkspaceReaperTimer, type WorkspaceReapPlan } from './workspace-reaper';

const DAY = 24 * 60 * 60_000;
const NOW = Date.parse('2026-12-05T12:00:00.000Z');

const OLD_URL = 'https://github.com/ever-co/ever-works.git';
const NEW_URL = 'https://github.com/ever-co/works.git';
const OLD_POOL = '/root/repositories/github.com-ever-co-ever-works/repos/pool';
const NEW_POOL = '/root/repositories/github.com-ever-co-works/repos/pool';

function pool(
	path: string,
	remoteUrl: string | null,
	overrides: Partial<WorkspacePoolRecord> = {}
): WorkspacePoolRecord {
	return {
		path,
		repositoryRoot: path.replace('/repos/pool', ''),
		remoteUrl,
		registeredWorktrees: 0,
		pendingIntents: 0,
		lastUsedAt: NOW - 1 * DAY,
		sizeBytes: 5_000,
		owned: true,
		ownershipNote: null,
		defaultBranch: 'main',
		remoteRefreshed: true,
		unpushedCount: 0,
		...overrides
	};
}

function tree(poolPath: string, name: string, overrides: Partial<WorkspaceRecord> = {}): WorkspaceRecord {
	return {
		path: `${poolPath.replace('/repos/pool', '')}/worktrees/${name}`,
		repositoryRoot: poolPath.replace('/repos/pool', ''),
		poolPath,
		gitDir: `${poolPath}/worktrees/${name}`,
		bindingKey: name,
		branch: `task/${name}`,
		headSha: 'a'.repeat(40),
		owned: true,
		ownershipNote: null,
		lastUsedAt: NOW - 1 * DAY,
		hasUsageRecord: true,
		sizeBytes: 1_000,
		dirty: false,
		hasLocks: false,
		unpushedCount: 0,
		remoteBranch: 'present',
		mergedIntoDefault: false,
		intentPending: false,
		lease: null,
		mountLinks: [],
		mountsDir: 'absent',
		excludedOutput: false,
		...overrides
	};
}

function inventoryOf(pools: WorkspacePoolRecord[], worktrees: WorkspaceRecord[]): WorkspaceInventory {
	return {
		rootPath: '/root',
		exists: true,
		scannedAt: NOW,
		remoteRefreshed: true,
		repositories: [{ repositoryRoot: '/root/repositories/r', pools, worktrees, unrecognised: [] }],
		totalBytes: 0,
		unrecognised: []
	};
}

const registry = (seen: Record<string, number>, since = NOW - 30 * DAY): ProvisionedRepositories => ({
	version: 1,
	since,
	seen
});

describe('normalizeRepositoryUrl', () => {
	it.each([
		['https://github.com/Ever-Co/Works.git', 'github.com/ever-co/works'],
		['https://github.com/ever-co/works/', 'github.com/ever-co/works'],
		['https://x-access-token:secret@github.com/ever-co/works.git', 'github.com/ever-co/works'],
		['git@github.com:ever-co/works.git', 'github.com:ever-co/works']
	])('%s → %s', (input, expected) => {
		expect(normalizeRepositoryUrl(input)).toBe(expected);
	});

	it('never keeps a credential', () => {
		expect(normalizeRepositoryUrl('https://user:hunter2@example.invalid/a/b.git')).not.toContain('hunter2');
	});
});

describe('findOrphanedPools', () => {
	const inventory = inventoryOf([pool(OLD_POOL, OLD_URL), pool(NEW_POOL, NEW_URL)], []);

	it('orphans the pool of a repository no provision has asked for within the window', () => {
		const orphans = findOrphanedPools(
			inventory,
			registry({ [normalizeRepositoryUrl(NEW_URL)]: NOW - 60_000 }),
			NOW
		);
		expect([...orphans]).toEqual([OLD_POOL]);
	});

	it('matches a pool remote written differently from the job spec URL', () => {
		const spelled = inventoryOf([pool(NEW_POOL, 'https://github.com/Ever-Co/Works')], []);
		expect(
			findOrphanedPools(spelled, registry({ [normalizeRepositoryUrl(NEW_URL)]: NOW - 60_000 }), NOW).size
		).toBe(0);
	});

	it('orphans nothing without a registry, or one that has not been recording for a full window', () => {
		expect(findOrphanedPools(inventory, null, NOW).size).toBe(0);
		const young = registry({ [normalizeRepositoryUrl(NEW_URL)]: NOW }, NOW - 2 * DAY);
		expect(findOrphanedPools(inventory, young, NOW).size).toBe(0);
	});

	it('orphans nothing when nothing at all was provisioned in the window (an idle node, not a rename)', () => {
		const idle = registry({ [normalizeRepositoryUrl(NEW_URL)]: NOW - 20 * DAY });
		expect(findOrphanedPools(inventory, idle, NOW).size).toBe(0);
	});

	it('leaves a pool with no readable remote alone', () => {
		const unknown = inventoryOf([pool(OLD_POOL, null)], []);
		expect(findOrphanedPools(unknown, registry({ other: NOW }), NOW).size).toBe(0);
	});

	it('uses the window it is given', () => {
		const seenAWeekAgo = registry({ [normalizeRepositoryUrl(OLD_URL)]: NOW - ORPHAN_WINDOW_MS - 1, other: NOW });
		expect(findOrphanedPools(inventory, seenAWeekAgo, NOW).has(OLD_POOL)).toBe(true);
		expect(findOrphanedPools(inventory, seenAWeekAgo, NOW, 30 * DAY).has(OLD_POOL)).toBe(false);
	});
});

describe('orphanWindowFor — "no longer provisioned" never undercuts the max age', () => {
	it('is the max age when that is longer than the 7-day window, else the window', () => {
		expect(orphanWindowFor(30 * DAY)).toBe(30 * DAY);
		expect(orphanWindowFor(14 * DAY)).toBe(14 * DAY);
		expect(orphanWindowFor(1 * DAY)).toBe(ORPHAN_WINDOW_MS);
		expect(orphanWindowFor(Number.NaN)).toBe(ORPHAN_WINDOW_MS);
	});

	it('keeps a repository this node has not seen for 8 days under a 30-day max age (a weekly loop, other nodes)', () => {
		const weekly = pool(OLD_POOL, OLD_URL, { registeredWorktrees: 1 });
		const inventory = inventoryOf(
			[weekly, pool(NEW_POOL, NEW_URL)],
			[tree(OLD_POOL, 'fleet-weekly', { lastUsedAt: NOW - 8 * DAY })]
		);
		const seen = registry(
			{ [normalizeRepositoryUrl(OLD_URL)]: NOW - 8 * DAY, [normalizeRepositoryUrl(NEW_URL)]: NOW - 1 * DAY },
			NOW - 60 * DAY
		);
		const policy = { maxAgeMs: 30 * DAY, maxCount: null };
		const orphanedPools = findOrphanedPools(inventory, seen, NOW, orphanWindowFor(policy.maxAgeMs));
		expect(orphanedPools.size).toBe(0);
		expect(planWorkspaceReap(inventory, { ...policy, orphanedPools }, NOW).remove).toEqual([]);
	});
});

describe('planWorkspaceReap — orphaned pools', () => {
	const orphanedPools = new Set([OLD_POOL]);
	const policy = { maxAgeMs: 14 * DAY, maxCount: null };

	it('removes a young, clean worktree whose repository is no longer provisioned, and says so', () => {
		const plan = planWorkspaceReap(
			inventoryOf([pool(OLD_POOL, OLD_URL, { registeredWorktrees: 1 })], [tree(OLD_POOL, 'fleet-a')]),
			{ ...policy, orphanedPools },
			NOW
		);
		expect(plan.remove).toHaveLength(1);
		expect(plan.remove[0].reason).toContain('no longer provisioned');
	});

	it('keeps the same young worktree when its pool is not orphaned', () => {
		const plan = planWorkspaceReap(
			inventoryOf([pool(NEW_POOL, NEW_URL, { registeredWorktrees: 1 })], [tree(NEW_POOL, 'fleet-b')]),
			{ ...policy, orphanedPools },
			NOW
		);
		expect(plan.remove).toHaveLength(0);
		expect(plan.keep[0].reason).toContain('within the max age');
	});

	it.each<[string, Partial<WorkspaceRecord>, string]>([
		['an unpushed commit', { unpushedCount: 2 }, '2 commit(s) not on any remote'],
		['uncommitted changes', { dirty: true }, 'uncommitted changes'],
		[
			'a live lease',
			{ lease: { version: 1, purpose: 'job', pid: 42, since: 'x', alive: true } },
			'leased by pid 42'
		],
		['a pending intent', { intentPending: true }, 'provisioning in flight'],
		['an unreachable remote', { remoteBranch: 'unknown' }, 'remote state unknown']
	])('keeps an orphaned pool’s worktree with %s', (_name, overrides, reason) => {
		const plan = planWorkspaceReap(
			inventoryOf([pool(OLD_POOL, OLD_URL, { registeredWorktrees: 1 })], [tree(OLD_POOL, 'fleet-c', overrides)]),
			{ ...policy, orphanedPools },
			NOW
		);
		expect(plan.remove).toHaveLength(0);
		expect(plan.keep[0].reason).toContain(reason);
	});

	it('removes an emptied orphaned pool without waiting for the max age, but not a young one that is not orphaned', () => {
		const plan = planWorkspaceReap(
			inventoryOf([pool(OLD_POOL, OLD_URL), pool(NEW_POOL, NEW_URL)], []),
			{ ...policy, orphanedPools },
			NOW
		);
		expect(plan.removePools.map((verdict) => verdict.pool.path)).toEqual([OLD_POOL]);
		expect(plan.removePools[0].reason).toContain('no longer provisioned');
		expect(plan.keepPools.map((verdict) => verdict.pool.path)).toEqual([NEW_POOL]);
	});

	it('still keeps an orphaned pool that holds a commit not on any remote, or whose remote was not refreshed', () => {
		const plan = planWorkspaceReap(
			inventoryOf([pool(OLD_POOL, OLD_URL, { unpushedCount: 1 })], []),
			{ ...policy, orphanedPools },
			NOW
		);
		expect(plan.removePools).toHaveLength(0);
		const offline = planWorkspaceReap(
			inventoryOf([pool(OLD_POOL, OLD_URL, { remoteRefreshed: false })], []),
			{ ...policy, orphanedPools },
			NOW
		);
		expect(offline.removePools).toHaveLength(0);
	});

	it('plans exactly what it always did when no pool is orphaned', () => {
		const inventory = inventoryOf([pool(OLD_POOL, OLD_URL)], []);
		expect(planWorkspaceReap(inventory, policy, NOW).removePools).toHaveLength(0);
		expect(planWorkspaceReap(inventory, { ...policy, orphanedPools: new Set() }, NOW).removePools).toHaveLength(0);
	});
});

describe('the provisioned-repositories file', () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'ew-provisioned-'));
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	it('starts the clock on first use and records each repository', async () => {
		const written = await recordProvisionedRepositories(root, [NEW_URL], NOW);
		expect(written).toEqual({ version: 1, since: NOW, seen: { [normalizeRepositoryUrl(NEW_URL)]: NOW } });
		expect(await readProvisionedRepositories(root)).toEqual(written);
		expect(readFileSync(join(root, PROVISIONED_REPOSITORIES_FILE), 'utf8')).not.toContain('secret');
	});

	it('does not rewrite an entry seen within the refresh interval, and refreshes one past it', async () => {
		await recordProvisionedRepositories(root, [NEW_URL], NOW);
		const early = await recordProvisionedRepositories(root, [NEW_URL], NOW + REGISTRY_REFRESH_MS - 1);
		expect(early?.seen[normalizeRepositoryUrl(NEW_URL)]).toBe(NOW);
		const late = await recordProvisionedRepositories(root, [NEW_URL], NOW + REGISTRY_REFRESH_MS);
		expect(late?.seen[normalizeRepositoryUrl(NEW_URL)]).toBe(NOW + REGISTRY_REFRESH_MS);
	});

	it('treats a corrupt or foreign file as no registry', async () => {
		writeFileSync(join(root, PROVISIONED_REPOSITORIES_FILE), '{not json');
		expect(await readProvisionedRepositories(root)).toBeNull();
		writeFileSync(join(root, PROVISIONED_REPOSITORIES_FILE), JSON.stringify({ version: 2, since: 1, seen: {} }));
		expect(await readProvisionedRepositories(root)).toBeNull();
	});

	it('swallows a write failure', async () => {
		expect(await recordProvisionedRepositories(join(root, 'missing', '\0bad'), [NEW_URL], NOW)).toBeNull();
	});

	it('the reaper timer judges "no longer provisioned" over the max age, not 7 days', async () => {
		writeFileSync(
			join(root, PROVISIONED_REPOSITORIES_FILE),
			JSON.stringify(
				registry(
					{
						[normalizeRepositoryUrl(OLD_URL)]: NOW - 8 * DAY,
						[normalizeRepositoryUrl(NEW_URL)]: NOW - 1 * DAY
					},
					NOW - 60 * DAY
				)
			)
		);
		const inventory = inventoryOf(
			[pool(OLD_POOL, OLD_URL, { registeredWorktrees: 1 }), pool(NEW_POOL, NEW_URL)],
			[tree(OLD_POOL, 'fleet-weekly', { lastUsedAt: NOW - 8 * DAY })]
		);
		const plans: WorkspaceReapPlan[] = [];
		let fire: () => void = () => undefined;
		const timer = startWorkspaceReaperTimer({
			rootPath: root,
			policy: { maxAgeMs: 30 * DAY, maxCount: null },
			scheduler: {
				setTimeout: (callback: () => void) => {
					fire = callback;
					return 1;
				},
				clearTimeout: () => undefined
			},
			scan: async () => inventory,
			reap: async (plan) => {
				plans.push(plan);
				return {
					dryRun: false,
					removed: [],
					kept: [],
					removedPools: [],
					keptPools: [],
					freedBytes: 0,
					errors: []
				};
			},
			now: () => NOW
		});
		fire();
		await vi.waitFor(() => expect(plans).toHaveLength(1));
		timer.stop();
		expect(plans[0].remove).toEqual([]);
		expect(plans[0].policy.orphanedPools?.size).toBe(0);
	});
});
