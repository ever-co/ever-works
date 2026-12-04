import { constants as fsConstants, promises as fsp } from 'node:fs';
import { hostname } from 'node:os';
import type { CommandRunner } from '../core/capabilities';
import { linuxKvmBackend } from '../core/fenced-vm/backends/linux-kvm';
import { macosQemuBackend } from '../core/fenced-vm/backends/macos-qemu';
import { hypervBackend, parseHypervSerialTarget, secureHypervRoot } from '../core/fenced-vm/backends/hyperv';
import { startCanary } from '../core/fenced-vm/canary';
import type { FetchLike } from '../core/fenced-vm/image';
import {
	convertQcow2File,
	hypervSerialSocket,
	nodeHypervFs,
	nodeImageCacheFs,
	nodeLinuxFs,
	nodeVmStateFs,
	whichOnPath
} from '../core/fenced-vm/node-io';
import { FencedVmError } from '../core/fenced-vm/policy';
import { connectSerial } from '../core/fenced-vm/serial-channel';
import { fileVmStateStore, guardedVmStateStore } from '../core/fenced-vm/state';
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

/**
 * `enroll --token-file` rules, hardened for a root process: no symlink is followed (O_NOFOLLOW), the owner and
 * mode are checked on the OPEN file (no stat-then-open race), the file must belong to this user and be closed to
 * others (POSIX), and it is deleted only after it was read. Null while the file does not exist yet.
 */
export async function readSecretFile(platform: string, path: string): Promise<string | null> {
	const flags = platform === 'win32' ? fsConstants.O_RDONLY : fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW;
	let handle;
	try {
		handle = await fsp.open(path, flags);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'ENOENT') return null;
		if (code === 'ELOOP')
			throw new FencedVmError('enroll_failed', `${path} is a symbolic link; refusing to read it`);
		throw new FencedVmError('enroll_failed', `cannot open ${path}: ${code ?? 'error'}`);
	}
	let value: string;
	try {
		const info = await handle.stat();
		if (!info.isFile()) throw new FencedVmError('enroll_failed', `${path} is not a regular file`);
		if (platform !== 'win32') {
			const uid = typeof process.getuid === 'function' ? process.getuid() : null;
			if (uid !== null && info.uid !== uid) {
				throw new FencedVmError('enroll_failed', `${path} belongs to another user; refusing to read it`);
			}
			if ((info.mode & 0o077) !== 0) {
				throw new FencedVmError(
					'enroll_failed',
					`${path} is readable by other users (it must be 0600); refusing to read it`
				);
			}
		}
		value = (await handle.readFile('utf8')).trim();
	} finally {
		await handle.close();
	}
	// Read: the file is spent, whatever it held.
	await fsp.rm(path, { force: true }).catch(() => undefined);
	if (!value) throw new FencedVmError('enroll_failed', `${path} is empty`);
	return value;
}

export function defaultVmCliDeps(input: DefaultVmCliDepsInput): VmCliDeps {
	return {
		platform: input.platform,
		env: input.env,
		hostname: hostname(),
		nodeVersion: input.nodeVersion,
		out: input.out,
		backend: (ctx) => {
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
				const fs = nodeHypervFs();
				return hypervBackend({
					runner: input.runner,
					fs,
					fetchFn: input.fetchFn,
					root: ctx.root,
					...(ctx.subnet ? { subnet: ctx.subnet } : {}),
					convertQcow2: (src, dest) => convertQcow2File(fs, src, dest),
					log: input.out
				});
			}
			if (input.platform === 'darwin') {
				return macosQemuBackend({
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
			throw new FencedVmError('unsupported_host', `fenced VMs are not supported on ${input.platform}`);
		},
		store: (root) => {
			const store = fileVmStateStore(root, nodeVmStateFs(input.platform), input.platform);
			if (input.platform !== 'win32') return store;
			// Anyone may create a folder under C:\ProgramData: before a state file there is read, the root (if it
			// exists) is made to belong to Administrators, and to them and SYSTEM only.
			return guardedVmStateStore(store, () =>
				secureHypervRoot({ runner: input.runner, fs: nodeHypervFs() }, root, false)
			);
		},
		fetchFn: input.fetchFn,
		imageFs: nodeImageCacheFs(),
		connectSerial: (path) => {
			if (input.platform !== 'win32') return connectSerial(path);
			// Windows: only through the relay that checks the VM's own worker serves the pipe (see hypervSerialSocket).
			const target = parseHypervSerialTarget(path);
			if (!target) return Promise.reject(new FencedVmError('serial', `not a Hyper-V serial target: ${path}`));
			return connectSerial(path, () => hypervSerialSocket(target.pipeName, target.vmId));
		},
		startCanary: () => startCanary(),
		readSecretFile: (path) => readSecretFile(input.platform, path),
		...(input.readHidden ? { readHidden: input.readHidden } : {}),
		...(input.readLine ? { readLine: input.readLine } : {}),
		removeTree: (path) => fsp.rm(path, { recursive: true, force: true }),
		now: () => new Date(),
		sleep: (ms) => new Promise((r) => setTimeout(r, ms))
	};
}
