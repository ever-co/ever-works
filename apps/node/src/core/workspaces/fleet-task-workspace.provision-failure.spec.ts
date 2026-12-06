import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger, type LogEntry } from '../logger';
import { FleetTaskWorkspaceProvisioner, type FleetWorkspacePlugin } from './fleet-task-workspace';

const TOKEN = 'ghs_failureCauseTokenSentinel0123456789';
const REPO = 'ever-works/provision-failure';
const spec = {
	repositoryId: REPO,
	repoUrl: `https://github.com/${REPO}.git`,
	baseRef: 'develop',
	branch: 'task/provision-failure'
};

describe('FleetTaskWorkspaceProvisioner — a failed fetch records a classified cause', () => {
	let root: string;
	beforeAll(() => {
		root = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), 'fleet-cause-')));
	});
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	function setup(failure: unknown) {
		const entries: LogEntry[] = [];
		const logger = createLogger({ sink: (entry) => entries.push(entry) });
		logger.protect(TOKEN);
		const plugin: FleetWorkspacePlugin = {
			provision: async () => {
				throw failure;
			}
		};
		const provisioner = new FleetTaskWorkspaceProvisioner({ rootPath: root, plugin, logger });
		return { provisioner, entries };
	}

	it.each([
		['disk-full', Object.assign(new Error(`write failed ${TOKEN}`), { code: 'ENOSPC' })],
		['network', Object.assign(new Error(`read ${TOKEN}`), { code: 'ECONNRESET' })],
		['network', Object.assign(new Error(`getaddrinfo ${TOKEN}`), { code: 'ENOTFOUND' })],
		['auth-refused', new Error(`fetch failed: The requested URL returned error: 403 (${TOKEN})`)],
		['ref-not-found', new Error(`fatal: couldn't find remote ref refs/heads/develop ${TOKEN}`)],
		['timeout', Object.assign(new Error(`timed out ${TOKEN}`), { name: 'TimeoutError' })],
		['repository-cache-corrupt', new Error(`Unable to create '/pool/index.lock': File exists ${TOKEN}`)],
		['unknown', new Error(`something unexpected ${TOKEN}`)]
	])('%s: suffix on the run message, no provider text, one redacted warn line', async (cause, failure) => {
		const { provisioner, entries } = setup(failure);

		const error = (await provisioner
			.provision('task-cause-1', spec, undefined, { jobId: 'job-123' })
			.catch((caught: unknown) => caught)) as Error;

		expect(error).toMatchObject({ code: 'provision-failed' });
		// The start of the message is what existing matchers key on.
		expect(
			error.message.startsWith(`Git fetch or workspace provisioning failed for repository '${REPO}' at 'develop'`)
		).toBe(true);
		expect(error.message.endsWith(` (cause: ${cause})`)).toBe(true);
		expect(error.message).not.toContain(TOKEN);

		const warns = entries.filter((entry) => entry.level === 'warn');
		expect(warns).toHaveLength(1);
		expect(warns[0].message).toBe(
			`Fleet workspace fetch/provision failed (cause: ${cause}) repository=${REPO} ref=develop job=job-123`
		);
		expect(JSON.stringify(entries)).not.toContain(TOKEN);
	});

	describe('a full disk says what is full', () => {
		const full = (inodes: { free: number; total: number } | null) =>
			new FleetTaskWorkspaceProvisioner({
				rootPath: root,
				plugin: {
					provision: async () => {
						throw Object.assign(new Error(`write failed ${TOKEN}`), { code: 'ENOSPC' });
					}
				},
				// Plenty of free bytes at the gate; the failure itself is injected.
				diskProbe: { freeBytes: () => 50 * 1024 ** 3, inodes: () => inodes },
				minFreeDiskBytes: 1024
			});

		it('names inodes when statfs says the volume is out of them', async () => {
			// Healthy at the gate (the failure is injected), exhausted when read after it.
			let reads = 0;
			const provisioner = new FleetTaskWorkspaceProvisioner({
				rootPath: root,
				plugin: {
					provision: async () => {
						throw Object.assign(new Error(`write failed ${TOKEN}`), { code: 'ENOSPC' });
					}
				},
				diskProbe: {
					freeBytes: () => 50 * 1024 ** 3,
					inodes: () =>
						(reads += 1) === 1 ? { free: 900_000, total: 2_493_680 } : { free: 0, total: 2_493_680 }
				},
				minFreeDiskBytes: 1024
			});
			const error = (await provisioner.provision('task-full-1', spec).catch((e: unknown) => e)) as Error;
			expect(error).toMatchObject({ code: 'provision-failed' });
			expect(error.message).toContain(': workspace filesystem full (inodes) (cause: disk-full)');
			expect(error.message).not.toContain(TOKEN);
		});

		it('names bytes when the inodes are fine', async () => {
			const error = (await full({ free: 900_000, total: 2_493_680 })
				.provision('task-full-2', spec)
				.catch((e: unknown) => e)) as Error;
			expect(error.message).toContain(': workspace filesystem full (bytes) (cause: disk-full)');
			expect(error.message).not.toContain(TOKEN);
		});

		it('names bytes when the volume cannot be read', async () => {
			const error = (await full(null)
				.provision('task-full-3', spec)
				.catch((e: unknown) => e)) as Error;
			expect(error.message).toContain(': workspace filesystem full (bytes) (cause: disk-full)');
		});

		it('adds the clause to no other cause', async () => {
			const error = (await setup(Object.assign(new Error('x'), { code: 'ECONNRESET' }))
				.provisioner.provision('task-full-4', spec)
				.catch((e: unknown) => e)) as Error;
			expect(error.message).not.toContain('filesystem full');
		});
	});

	it('does not read a cause out of the base ref or branch name', async () => {
		const { provisioner } = setup(
			new Error(
				"fetch of base ref 'fix/timeout-retry' failed: fatal: unable to access 'x': Could not resolve host: github.com"
			)
		);
		const error = (await provisioner
			.provision('task-cause-5', { ...spec, baseRef: 'fix/timeout-retry', branch: 'task/forbidden-words' })
			.catch((caught: unknown) => caught)) as Error;
		expect(error.message.endsWith(' (cause: network)')).toBe(true);
	});

	it('passes the line through the logger redaction', async () => {
		// A job id is caller-supplied; one that is a protected value must be scrubbed
		// or omitted, never printed raw.
		const { provisioner, entries } = setup(new Error('odd'));
		await provisioner.provision('task-cause-2', spec, undefined, { jobId: TOKEN }).catch(() => undefined);
		expect(JSON.stringify(entries)).not.toContain(TOKEN);
		expect(entries.filter((entry) => entry.level === 'warn')).toHaveLength(1);
	});

	it('omits the job label when none is given', async () => {
		const { provisioner, entries } = setup(new Error('odd'));
		await provisioner.provision('task-cause-3', spec).catch(() => undefined);
		expect(entries[0].message).toBe(
			`Fleet workspace fetch/provision failed (cause: unknown) repository=${REPO} ref=develop`
		);
	});

	it('still fails with the cause when no logger is wired', async () => {
		const plugin: FleetWorkspacePlugin = {
			provision: async () => {
				throw Object.assign(new Error('x'), { code: 'ENOSPC' });
			}
		};
		const provisioner = new FleetTaskWorkspaceProvisioner({ rootPath: root, plugin });
		await expect(provisioner.provision('task-cause-4', spec)).rejects.toMatchObject({
			message: expect.stringContaining('(cause: disk-full)')
		});
	});
});
