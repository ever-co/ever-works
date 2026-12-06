import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { constants as fsConstants, createWriteStream, existsSync, promises as fsp } from 'node:fs';
import { homedir } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { dirname, join } from 'node:path';
import { replaceFileAtomically } from '../atomic-state-file';
import { createNodeAtomicFileOps } from '../node-atomic-file-ops';
import type { CommandRunner } from '../capabilities';
import { planProbeSpawn } from '../../node-io';
import type { LinuxFs } from './backends/linux-kvm';
import { hypervVmSid, type HypervFs } from './backends/hyperv';
import { hypervSerialRelayEncoded } from './backends/hyperv-ps';
import type { SerialSocket } from './serial-channel';
import { qcow2ToFixedVhd } from './qcow2';
import type { ImageCacheFs } from './image';
import type { VmStateFs } from './state';

/**
 * Fenced VM (FL-21) — the real filesystem behind the injected seams. Only the
 * `vm` command wires these; specs use fakes.
 */

export function nodeVmStateFs(platform: string = process.platform): VmStateFs {
	const ops = createNodeAtomicFileOps(platform);
	return {
		readFile: async (p) => {
			try {
				return await fsp.readFile(p, 'utf8');
			} catch {
				return null;
			}
		},
		writeFile: (p, content) => replaceFileAtomically(ops, p, content),
		listDirs: async (p) => {
			try {
				return (await fsp.readdir(p, { withFileTypes: true }))
					.filter((d) => d.isDirectory())
					.map((d) => d.name);
			} catch {
				return [];
			}
		},
		mkdirp: async (p) => {
			await fsp.mkdir(p, { recursive: true, mode: 0o711 });
		}
	};
}

export function nodeImageCacheFs(): ImageCacheFs {
	return {
		exists: async (p) => {
			try {
				await fsp.access(p);
				return true;
			} catch {
				return false;
			}
		},
		mkdirp: async (p) => {
			await fsp.mkdir(p, { recursive: true, mode: 0o755 });
		},
		writeStream: (p) => fileWriter(p, 0o644),
		rename: (a, b) => fsp.rename(a, b),
		remove: (p) => fsp.rm(p, { force: true }),
		join: (...parts) => join(...parts)
	};
}

export function nodeLinuxFs(runner: CommandRunner): LinuxFs {
	return {
		readFile: async (p) => {
			try {
				return await fsp.readFile(p, 'utf8');
			} catch {
				return null;
			}
		},
		writeFile: async (p, content, mode) => {
			await fsp.mkdir(dirname(p), { recursive: true });
			const tmp = `${p}.ewvm-tmp`;
			await fsp.writeFile(tmp, content, { mode });
			await fsp.chmod(tmp, mode);
			await fsp.rename(tmp, p);
		},
		mkdir: async (p, mode) => {
			await fsp.mkdir(p, { recursive: true, mode });
			await fsp.chmod(p, mode);
		},
		chown: async (p, user) => {
			// -h: never follow a link someone planted to the file's place.
			const r = await runner.run('chown', ['-h', `${user}:${user}`, p], { timeoutMs: 10_000, closeStdin: true });
			if (r.code !== 0) throw new Error(`chown ${user} ${p}: ${r.stderr.trim()}`);
		},
		exists: async (p) => {
			try {
				await fsp.access(p);
				return true;
			} catch {
				return false;
			}
		},
		copyFile: (a, b) => fsp.copyFile(a, b),
		remove: (p) => fsp.rm(p, { recursive: true, force: true }),
		freeBytes: async (p) => {
			let dir = p;
			for (let i = 0; i < 32; i++) {
				try {
					const s = await fsp.statfs(dir);
					return Number(s.bavail) * Number(s.bsize);
				} catch {
					const up = dirname(dir);
					if (up === dir) return null;
					dir = up;
				}
			}
			return null;
		},
		removeEmptyDir: async (p) => {
			await fsp.rmdir(p).catch(() => undefined);
		},
		canReadWrite: async (p) => {
			try {
				await fsp.access(p, fsConstants.R_OK | fsConstants.W_OK);
				return true;
			} catch {
				return false;
			}
		}
	};
}

/**
 * A file written chunk by chunk with backpressure. A write that waits for `drain` also settles on an error (a full
 * disk), so it can never hang; any error is reported by the next write or by `close`.
 */
export function fileWriter(
	path: string,
	mode?: number
): { write(chunk: Buffer): Promise<void>; close(): Promise<void> } {
	const s = createWriteStream(path, mode === undefined ? {} : { mode });
	let failure: Error | null = null;
	s.on('error', (e) => {
		failure = e;
	});
	return {
		write: (chunk) =>
			new Promise<void>((res, rej) => {
				if (failure) return rej(failure);
				if (s.write(chunk)) return res();
				const onDrain = () => {
					s.off('error', onError);
					res();
				};
				const onError = (e: Error) => {
					s.off('drain', onDrain);
					rej(e);
				};
				s.once('drain', onDrain);
				s.once('error', onError);
			}),
		close: () =>
			new Promise<void>((res, rej) => {
				if (failure) return rej(failure);
				s.end((err?: Error | null) => (err ? rej(err) : res()));
			})
	};
}

export function nodeHypervFs(): HypervFs {
	const streamTo = (p: string) => fileWriter(p);
	return {
		readFile: async (p) => {
			try {
				return await fsp.readFile(p, 'utf8');
			} catch {
				return null;
			}
		},
		writeFile: async (p, content) => {
			await fsp.mkdir(dirname(p), { recursive: true });
			await fsp.writeFile(p, content);
		},
		mkdir: async (p) => {
			await fsp.mkdir(p, { recursive: true });
		},
		exists: async (p) => {
			try {
				await fsp.access(p);
				return true;
			} catch {
				return false;
			}
		},
		remove: (p) => fsp.rm(p, { recursive: true, force: true }),
		writeStream: streamTo,
		openRead: async (p) => {
			const fh = await fsp.open(p, 'r');
			return {
				read: async (position: number, length: number) => {
					const b = Buffer.alloc(length);
					const { bytesRead } = await fh.read(b, 0, length, position);
					return b.subarray(0, bytesRead);
				},
				close: () => fh.close()
			};
		},
		list: (p) => fsp.readdir(p)
	};
}

/** qcow2 → fixed VHD on disk (the Hyper-V backend's converter). */
export async function convertQcow2File(fs: HypervFs, src: string, dest: string): Promise<void> {
	const input = await fs.openRead(src);
	const out = fs.writeStream(dest);
	try {
		await qcow2ToFixedVhd(input, out);
		await out.close();
	} catch (error) {
		await out.close().catch(() => undefined);
		await fs.remove(dest).catch(() => undefined);
		throw error;
	} finally {
		await input.close();
	}
}

/** PATH lookup for an absolute tool path (units need absolute paths). */
export async function whichOnPath(
	command: string,
	env: Readonly<Record<string, string | undefined>> = process.env
): Promise<string | null> {
	const dirs = (env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin').split(':');
	for (const d of [...dirs, '/usr/sbin', '/sbin']) {
		const p = join(d, command);
		try {
			await fsp.access(p, fsConstants.X_OK);
			return p;
		} catch {
			/* next */
		}
	}
	return null;
}

/**
 * The serial line of a Hyper-V VM, through the relay in `hyperv-ps.ts` (`HYPERV_SERIAL_RELAY`): a PowerShell child
 * that connects to the pipe, checks that THIS VM's worker process serves it, and then copies bytes both ways. It looks
 * like a socket to `connectSerial`: `connect` once the relay says `EWVM-SERIAL-OK`, an `error` with the relay's
 * reason otherwise.
 */
export interface SerialServer {
	/** The serving program's full path (compared without regard to case). */
	exe: string;
	/** The account it runs as. */
	owner: string;
	/** Text its command line must contain ('' = any). */
	needle: string;
}

/** Hyper-V's own servers of a VM's COM1 pipe, which no user can run as or steer. */
export function hypervSerialServers(
	vmId: string,
	systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
): SerialServer[] {
	return [
		{ exe: `${systemRoot}\\System32\\vmwp.exe`, owner: hypervVmSid(vmId), needle: vmId },
		{ exe: `${systemRoot}\\System32\\vmcompute.exe`, owner: 'S-1-5-18', needle: '' }
	];
}

export function hypervSerialSocket(
	pipeName: string,
	vmId: string,
	allow: SerialServer[] = hypervSerialServers(vmId)
): SerialSocket {
	const ee = new EventEmitter();
	// The runner's hardening: PowerShell from System32 by absolute path, never from the current folder.
	const plan = planProbeSpawn('powershell', { platform: 'win32', env: process.env, exists: existsSync, homedir });
	if (!plan) throw new Error('powershell.exe is missing');
	const child = spawn(
		plan.file,
		['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', hypervSerialRelayEncoded()],
		{
			windowsHide: true,
			cwd: plan.cwd,
			stdio: ['pipe', 'pipe', 'pipe'],
			env: {
				...plan.env,
				EWVM_PIPE_NAME: pipeName,
				EWVM_ALLOW: allow.map((x) => `${x.exe}|${x.owner}|${x.needle}`).join(';')
			}
		}
	);
	let ready = false;
	let failed = false;
	let decoder: StringDecoder | null = null;
	let pending = Buffer.alloc(0);
	const emitData = (b: Buffer) => {
		if (b.length === 0) return;
		// A character split across two chunks stays whole.
		const out = decoder ? decoder.write(b) : b;
		if (out.length > 0) ee.emit('data', out);
	};
	const fail = (why: string) => {
		if (ready || failed) return;
		failed = true;
		ee.emit('error', new Error(why));
		child.kill();
	};
	child.stderr.resume();
	child.stdin.on('error', () => undefined);
	child.stdout.on('data', (b: Buffer) => {
		if (ready) return emitData(b);
		pending = Buffer.concat([pending, b]);
		const nl = pending.indexOf(10);
		if (nl < 0) {
			if (pending.length > 8192) fail('the serial relay printed no status line');
			return;
		}
		const first = pending.subarray(0, nl).toString('ascii').trim();
		const rest = pending.subarray(nl + 1);
		pending = Buffer.alloc(0);
		if (first === 'EWVM-SERIAL-OK') {
			ready = true;
			ee.emit('connect');
			emitData(rest);
		} else fail(first.startsWith('EWVM-SERIAL-ERROR ') ? first.slice(18) : `serial relay: ${first}`);
	});
	child.on('error', (e) => fail(e.message));
	child.on('close', () => {
		fail('the serial relay ended');
		ee.emit('close');
	});
	return Object.assign(ee, {
		setEncoding(e: BufferEncoding) {
			decoder = new StringDecoder(e);
			return ee;
		},
		write(data: string, cb: (err?: Error | null) => void) {
			return child.stdin.write(data, cb);
		},
		destroy() {
			child.stdin.end();
			child.kill();
		}
	}) as unknown as SerialSocket;
}
