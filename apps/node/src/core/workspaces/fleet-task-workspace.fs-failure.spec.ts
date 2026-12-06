import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger, type LogEntry } from '../logger';
import { FleetTaskWorkspaceProvisioner, type FleetWorkspacePlugin } from './fleet-task-workspace';
import { isSystemCallError } from './provision-failure-cause';

/**
 * #3529 follow-up — a raw operating-system error from the provision's OWN
 * file work (outside the provider call) used to leave `provision` as Node's
 * own message: a local path in the run message, no cause, no log line. A full
 * disk or a refused write while creating the repository cache was even
 * reported as an "unsafe path". Both now leave as `provision-failed` with a
 * classified cause, one warn line and no path.
 */

const REPO = 'ever-works/fs-failure';
const spec = {
	repositoryId: REPO,
	repoUrl: `https://github.com/${REPO}.git`,
	baseRef: 'develop',
	branch: 'task/fs-failure'
};

const testTemporaryDirectory = process.env.RUNNER_TEMP ?? tmpdir();
const temporaryRoot = (prefix: string): string =>
	realpathSync.native(mkdtempSync(join(realpathSync.native(testTemporaryDirectory), prefix)));

/** What Node throws for a failed file call: an `E…` code, the syscall, and the path in the message. */
function systemError(code: string, syscall: string, path: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`${code}: operation refused, ${syscall} '${path}'`), {
		code,
		errno: -1,
		syscall,
		path
	});
}

function capture() {
	const entries: LogEntry[] = [];
	const logger = createLogger({ sink: (entry) => entries.push(entry) });
	return { logger, entries, warns: () => entries.filter((entry) => entry.level === 'warn') };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe('isSystemCallError', () => {
	it.each([
		['a Node file error', systemError('ENOSPC', 'open', '/x'), true],
		[
			'a process error',
			Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT', syscall: 'spawn git' }),
			true
		],
		['no syscall', Object.assign(new Error('write failed'), { code: 'ENOSPC' }), false],
		['a non-E code', Object.assign(new Error('x'), { code: 'provision-failed', syscall: 'open' }), false],
		['a plain error', new Error('ENOSPC: no space left on device'), false],
		['not an error', { code: 'ENOSPC', syscall: 'open' }, false]
	])('%s', (_label, error, expected) => {
		expect(isSystemCallError(error)).toBe(expected);
	});
});

describe('FleetTaskWorkspaceProvisioner — the repository cache folders cannot be created', () => {
	let root: string;
	beforeAll(() => {
		root = temporaryRoot('fleet-fs-cache-');
	});
	afterAll(async () => {
		await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
	});

	/**
	 * Fails the `mkdir` of `<root>/repositories` with `code` (after `before`
	 * runs); every other call is real.
	 */
	function failRepositoriesMkdir(code: string, before?: () => void) {
		const mkdir = fs.mkdir.bind(fs) as (path: string, options?: unknown) => Promise<unknown>;
		vi.spyOn(fs, 'mkdir').mockImplementation((async (path: string, options?: unknown) => {
			if (String(path).endsWith('repositories')) {
				before?.();
				throw systemError(code, 'mkdir', String(path));
			}
			return mkdir(path, options);
		}) as typeof fs.mkdir);
	}

	const plugin: FleetWorkspacePlugin = {
		provision: async () => {
			throw new Error('the provider must not be reached');
		}
	};

	it.each([
		['ENOSPC', 'disk-full', ': workspace filesystem full (bytes)'],
		['EDQUOT', 'disk-full', ': workspace filesystem full (bytes)'],
		['EACCES', 'permission-denied', ''],
		['EROFS', 'permission-denied', '']
	])('%s: provision-failed with cause %s, not an unsafe path', async (code, cause, full) => {
		failRepositoriesMkdir(code);
		const { logger, warns } = capture();
		const provisioner = new FleetTaskWorkspaceProvisioner({ rootPath: root, plugin, logger });

		const error = (await provisioner
			.provision('task-fs-1', spec, undefined, { jobId: 'job-fs-1' })
			.catch((caught: unknown) => caught)) as Error;

		expect(error).toMatchObject({ name: 'FleetTaskWorkspaceError', code: 'provision-failed' });
		expect(error.message).toBe(
			`Workspace provisioning failed for repository '${REPO}' at 'develop': file system error ${code}${full} (cause: ${cause})`
		);
		// Node's message named a local path; the run message does not.
		expect(error.message).not.toContain(root);
		expect(warns().map((entry) => entry.message)).toEqual([
			`Fleet workspace fetch/provision failed (cause: ${cause}) repository=${REPO} ref=develop job=job-fs-1`
		]);
	});

	it.each(['EPERM', 'ELOOP', 'ENOTDIR'])('%s still reads as an unsafe path (it can be one)', async (code) => {
		failRepositoriesMkdir(code);
		const provisioner = new FleetTaskWorkspaceProvisioner({ rootPath: root, plugin });

		const error = (await provisioner.provision('task-fs-2', spec).catch((caught: unknown) => caught)) as Error;

		expect(error).toMatchObject({ code: 'path-collision' });
	});

	it('a cancelled provision stays cancelled', async () => {
		const controller = new AbortController();
		failRepositoriesMkdir('ENOSPC', () => controller.abort());
		const provisioner = new FleetTaskWorkspaceProvisioner({ rootPath: root, plugin });

		const error = (await provisioner
			.provision('task-fs-3', spec, controller.signal)
			.catch((caught: unknown) => caught)) as Error;

		expect(error).toMatchObject({ code: 'cancelled' });
	});
});

const git = (cwd: string, ...args: string[]): string =>
	execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();

// Real Git: a clone on a loaded machine takes tens of seconds, as for the reaper's real-Git cases (60 s).
describe('FleetTaskWorkspaceProvisioner — a file write after a real fetch fails', { timeout: 60_000 }, () => {
	let ownedRoot: string;
	let gitConfigIndex: number;
	const remoteUrl = 'https://fleet-fs-failure.invalid/ever/repository.git';
	const workspace = { repositoryId: 'ever/repository', repoUrl: remoteUrl, baseRef: 'main', branch: 'task/fs-usage' };

	beforeAll(() => {
		ownedRoot = temporaryRoot('fleet-fs-git-');
		const seedDir = join(ownedRoot, 'seed');
		const originDir = join(ownedRoot, 'origin.git');
		mkdirSync(seedDir, { recursive: true });
		mkdirSync(originDir, { recursive: true });
		git(originDir, 'init', '--bare', '--initial-branch', 'main');
		git(seedDir, 'init', '--initial-branch', 'main');
		writeFileSync(join(seedDir, 'README.md'), 'fleet workspace\n');
		git(seedDir, 'add', 'README.md');
		git(seedDir, '-c', 'user.name=Fleet Test', '-c', 'user.email=fleet@test.invalid', 'commit', '-m', 'seed');
		git(seedDir, 'push', pathToFileURL(originDir).toString(), 'HEAD:refs/heads/main');
		// Real Git, no network: the fake HTTPS origin is rewritten to the bare repository.
		gitConfigIndex = Number(process.env.GIT_CONFIG_COUNT ?? '0');
		process.env.GIT_CONFIG_COUNT = String(gitConfigIndex + 1);
		process.env[`GIT_CONFIG_KEY_${gitConfigIndex}`] = `url.${pathToFileURL(originDir).toString()}.insteadOf`;
		process.env[`GIT_CONFIG_VALUE_${gitConfigIndex}`] = remoteUrl;
	});

	let rootCounter = 0;
	let workspaceRoot: string;
	beforeEach(() => {
		workspaceRoot = join(ownedRoot, `fleet-root-${(rootCounter += 1)}`);
	});

	afterAll(async () => {
		delete process.env[`GIT_CONFIG_KEY_${gitConfigIndex}`];
		delete process.env[`GIT_CONFIG_VALUE_${gitConfigIndex}`];
		if (gitConfigIndex === 0) delete process.env.GIT_CONFIG_COUNT;
		else process.env.GIT_CONFIG_COUNT = String(gitConfigIndex);
		await fs.rm(ownedRoot, { recursive: true, force: true, maxRetries: 3 });
	});

	it('the usage record cannot be written (ENOSPC): provision-failed, disk-full, no path, the lease dropped', async () => {
		const writeFile = fs.writeFile.bind(fs) as (path: string, data: unknown, options?: unknown) => Promise<void>;
		vi.spyOn(fs, 'writeFile').mockImplementation((async (path: string, data: unknown, options?: unknown) => {
			if (String(path).includes('ew-workspace-usage.json')) throw systemError('ENOSPC', 'open', String(path));
			return writeFile(path, data, options);
		}) as typeof fs.writeFile);
		const { logger, warns } = capture();
		const provisioner = new FleetTaskWorkspaceProvisioner({ rootPath: workspaceRoot, logger });

		const error = (await provisioner
			.provision('task-fs-usage', workspace, undefined, { jobId: 'job-fs-usage' })
			.catch((caught: unknown) => caught)) as Error;

		expect(error).toMatchObject({ code: 'provision-failed' });
		expect(error.message).toBe(
			"Workspace provisioning failed for repository 'ever/repository' at 'main': file system error ENOSPC: workspace filesystem full (bytes) (cause: disk-full)"
		);
		expect(error.message).not.toContain(workspaceRoot);
		expect(warns().map((entry) => entry.message)).toEqual([
			'Fleet workspace fetch/provision failed (cause: disk-full) repository=ever/repository ref=main job=job-fs-usage'
		]);
		// A provision that produced no workspace holds no job.
		expect(provisioner.activeBindingKeys().size).toBe(0);
	});

	it('a system error the provisioner already turned into its own error is not rewritten', async () => {
		const provisioner = new FleetTaskWorkspaceProvisioner({
			rootPath: workspaceRoot,
			inspectHead: async () => {
				throw systemError('ENOENT', 'spawn git', 'git');
			}
		});

		const error = (await provisioner
			.provision('task-fs-head', { ...workspace, branch: 'task/fs-head' })
			.catch((caught: unknown) => caught)) as Error;

		expect(error).toMatchObject({ name: 'FleetTaskWorkspaceError', code: 'git-failed' });
	});
});
