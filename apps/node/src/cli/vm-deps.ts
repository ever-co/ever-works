import { promises as fsp } from 'node:fs';
import { hostname } from 'node:os';
import type { CommandRunner } from '../core/capabilities';
import { linuxKvmBackend } from '../core/fenced-vm/backends/linux-kvm';
import { startCanary } from '../core/fenced-vm/canary';
import type { FetchLike } from '../core/fenced-vm/image';
import { nodeImageCacheFs, nodeLinuxFs, nodeVmStateFs, whichOnPath } from '../core/fenced-vm/node-io';
import { FencedVmError } from '../core/fenced-vm/policy';
import { connectSerial } from '../core/fenced-vm/serial-channel';
import { fileVmStateStore } from '../core/fenced-vm/state';
import type { VmCliDeps } from './vm-command';

/**
 * The real IO behind `ever-works-node vm …` (FL-21). `program.ts` builds it
 * from the CLI's own deps; specs inject a `VmCliDeps` of fakes instead.
 */
export interface DefaultVmCliDepsInput {
	platform: string;
	env: Readonly<Record<string, string | undefined>>;
	runner: CommandRunner;
	fetchFn: FetchLike;
	out(line: string): void;
	nodeVersion: string;
	readLine?: (prompt: string) => Promise<string | null>;
	readHidden?: (prompt: string) => Promise<string | null>;
}

/** `enroll --token-file` rules: owned by this user, not readable by others (POSIX), read once, then deleted. */
async function readSecretFile(platform: string, path: string): Promise<string> {
	let info;
	try {
		info = await fsp.stat(path);
	} catch {
		throw new FencedVmError('enroll_failed', `the file ${path} does not exist`);
	}
	try {
		if (platform !== 'win32') {
			const uid = typeof process.getuid === 'function' ? process.getuid() : null;
			if (uid !== null && info.uid !== uid)
				throw new FencedVmError('enroll_failed', `${path} belongs to another user; refusing to read it`);
			if ((info.mode & 0o077) !== 0)
				throw new FencedVmError(
					'enroll_failed',
					`${path} is readable by other users (it must be 0600); refusing to read it`
				);
		}
		const value = (await fsp.readFile(path, 'utf8')).trim();
		if (!value) throw new FencedVmError('enroll_failed', `${path} is empty`);
		return value;
	} finally {
		await fsp.rm(path, { force: true }).catch(() => undefined);
	}
}

export function defaultVmCliDeps(input: DefaultVmCliDepsInput): VmCliDeps {
	return {
		platform: input.platform,
		env: input.env,
		hostname: hostname(),
		nodeVersion: input.nodeVersion,
		out: input.out,
		backend: () => {
			if (input.platform === 'linux') {
				return linuxKvmBackend({
					runner: input.runner,
					fs: nodeLinuxFs(input.runner),
					fetchFn: input.fetchFn,
					sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
					getuid: () => (typeof process.getuid === 'function' ? process.getuid() : null),
					arch: process.arch,
					nodePath: process.execPath,
					env: input.env,
					which: (c) => whichOnPath(c, input.env)
				});
			}
			if (input.platform === 'win32') {
				throw new FencedVmError(
					'backend_unavailable',
					'the Windows (Hyper-V) backend of `vm` is not in this build yet (FL-21 T-05)'
				);
			}
			if (input.platform === 'darwin') {
				throw new FencedVmError('backend_unavailable', 'macOS support of `vm` is coming (FL-21 phase 2)');
			}
			throw new FencedVmError('unsupported_host', `fenced VMs are not supported on ${input.platform}`);
		},
		store: (root) => fileVmStateStore(root, nodeVmStateFs(input.platform), input.platform),
		fetchFn: input.fetchFn,
		imageFs: nodeImageCacheFs(),
		connectSerial: (path) => connectSerial(path),
		startCanary: () => startCanary(),
		readSecretFile: (path) => readSecretFile(input.platform, path),
		...(input.readHidden ? { readHidden: input.readHidden } : {}),
		...(input.readLine ? { readLine: input.readLine } : {}),
		removeTree: (path) => fsp.rm(path, { recursive: true, force: true }),
		now: () => new Date(),
		sleep: (ms) => new Promise((r) => setTimeout(r, ms))
	};
}
