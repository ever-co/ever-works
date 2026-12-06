import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import type { WorkspaceInventory } from './workspace-inventory';

/**
 * What this node has been asked to provision lately — the evidence behind
 * "this pool's repository is no longer provisioned".
 *
 * A repository that is renamed or moved keeps its old pool on disk (the
 * pool is keyed by the remote URL, so new runs open a new one) and a
 * worker that is still busy on other repositories never ages it out. The
 * node already sees every repository URL it provisions; this file is just
 * the memory of that, so the reaper can tell a pool nobody asks for any
 * more from one that is merely quiet. It is a hint for ORDER and AGE only:
 * every removal still passes the full worktree / pool safety proof, so a
 * wrong hint costs a re-clone, never a commit.
 *
 * Fail safe: a missing, unreadable, too-young or empty registry orphans
 * nothing.
 */

/** The file at the root of the workspace tree. The scan skips it by this name. */
export const PROVISIONED_REPOSITORIES_FILE = '.provisioned-repositories.json';
/** A repository not asked for within this window is no longer provisioned. */
export const ORPHAN_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** A repository already recorded this recently is not rewritten. */
export const REGISTRY_REFRESH_MS = 60 * 60_000;
/** Upper bound on entries: the oldest go first. */
export const MAX_REGISTRY_ENTRIES = 500;

export interface ProvisionedRepositories {
	version: 1;
	/** When this node started recording. Nothing is orphaned until a full window has been observed. */
	since: number;
	/** Normalised repository URL → when a provision last asked for it (epoch ms). */
	seen: Record<string, number>;
}

/**
 * One comparable form of a remote: lower-case host and path, no credentials,
 * no `.git`, no trailing slash. A URL that does not parse falls back to the
 * trimmed lower-case text (an scp-style remote), still without `.git`.
 */
export function normalizeRepositoryUrl(url: string): string {
	const trimmed = url.trim();
	let out: string;
	try {
		const parsed = new URL(trimmed);
		out = `${parsed.host}${parsed.pathname}`;
	} catch {
		out = trimmed.replace(/^[^@/]*@/, '');
	}
	return out
		.toLowerCase()
		.replace(/\/+$/, '')
		.replace(/\.git$/, '')
		.replace(/\/+$/, '');
}

export function registryPath(rootPath: string): string {
	return join(rootPath, PROVISIONED_REPOSITORIES_FILE);
}

export async function readProvisionedRepositories(rootPath: string): Promise<ProvisionedRepositories | null> {
	try {
		const raw = JSON.parse(await fs.readFile(registryPath(rootPath), 'utf8')) as Partial<ProvisionedRepositories>;
		if (raw?.version !== 1 || typeof raw.since !== 'number' || !Number.isFinite(raw.since)) return null;
		if (typeof raw.seen !== 'object' || raw.seen === null || Array.isArray(raw.seen)) return null;
		const seen: Record<string, number> = {};
		for (const [key, value] of Object.entries(raw.seen)) {
			if (typeof value === 'number' && Number.isFinite(value)) seen[key] = value;
		}
		return { version: 1, since: raw.since, seen };
	} catch {
		return null;
	}
}

/**
 * Record that `repoUrls` were just asked for. Best-effort: a registry that
 * cannot be written leaves the node exactly as it was (nothing orphaned).
 * Returns the registry as it now stands in memory.
 */
export async function recordProvisionedRepositories(
	rootPath: string,
	repoUrls: readonly string[],
	now: number,
	current?: ProvisionedRepositories | null
): Promise<ProvisionedRepositories | null> {
	try {
		const loaded = current ?? (await readProvisionedRepositories(rootPath));
		const registry: ProvisionedRepositories = loaded ?? { version: 1, since: now, seen: {} };
		// A registry that did not exist yet is written even for an empty list: it starts the clock.
		let changed = loaded === null;
		for (const url of repoUrls) {
			const key = normalizeRepositoryUrl(url);
			if (!key) continue;
			const previous = registry.seen[key];
			if (previous === undefined || now - previous >= REGISTRY_REFRESH_MS || previous > now) {
				registry.seen[key] = now;
				changed = true;
			}
		}
		if (!changed) return registry;
		const entries = Object.entries(registry.seen).sort((left, right) => right[1] - left[1]);
		registry.seen = Object.fromEntries(entries.slice(0, MAX_REGISTRY_ENTRIES));
		const target = registryPath(rootPath);
		await fs.mkdir(dirname(target), { recursive: true });
		const temporary = `${target}.${process.pid}.tmp`;
		await fs.writeFile(temporary, `${JSON.stringify(registry)}\n`, { encoding: 'utf8', mode: 0o600 });
		await fs.rename(temporary, target);
		return registry;
	} catch {
		return null;
	}
}

/**
 * The pools whose remote no provision has asked for within the window.
 * Empty unless the registry is readable, non-empty and has been recording
 * for at least a full window — a node that only just started recording
 * knows nothing about what it did before.
 */
export function findOrphanedPools(
	inventory: WorkspaceInventory,
	registry: ProvisionedRepositories | null,
	now: number,
	windowMs: number = ORPHAN_WINDOW_MS
): Set<string> {
	const orphans = new Set<string>();
	if (!registry || now - registry.since < windowMs) return orphans;
	const live = new Set<string>();
	for (const [key, seenAt] of Object.entries(registry.seen)) {
		if (now - seenAt < windowMs) live.add(key);
	}
	// Nothing provisioned in a whole window: the node is idle, not renamed.
	if (live.size === 0) return orphans;
	for (const repository of inventory.repositories) {
		for (const pool of repository.pools) {
			if (!pool.remoteUrl) continue;
			if (!live.has(normalizeRepositoryUrl(pool.remoteUrl))) orphans.add(pool.path);
		}
	}
	return orphans;
}

/**
 * The window a reaper that honours a max age judges "no longer provisioned"
 * over: never shorter than that max age. Outside pressure an orphan verdict
 * skips the max age, so a shorter window would let a repository this node
 * merely has not seen lately (a weekly loop, work routed to other nodes)
 * lose its pool before the age rule would have touched it.
 */
export function orphanWindowFor(maxAgeMs: number): number {
	return Math.max(ORPHAN_WINDOW_MS, Number.isNaN(maxAgeMs) ? 0 : maxAgeMs);
}

export async function loadOrphanedPools(
	rootPath: string,
	inventory: WorkspaceInventory,
	now: number,
	windowMs: number = ORPHAN_WINDOW_MS
): Promise<Set<string>> {
	return findOrphanedPools(inventory, await readProvisionedRepositories(rootPath), now, windowMs);
}
