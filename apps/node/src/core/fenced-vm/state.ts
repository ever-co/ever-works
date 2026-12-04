import { posix, win32 } from 'node:path';
import { FencedVmError, type LlmGateway, type VmSize } from './policy';

/**
 * Fenced VM (FL-21) — the per-VM state file. One JSON file per VM,
 * `<root>/<name>/state.json`, written atomically and owner-only. It records
 * which of the ten `vm create` steps (plan §1) finished, so a re-run resumes
 * instead of re-creating anything (NFR-2). It never holds a secret (NFR-4).
 */

export const VM_STEPS = [
	'checked',
	'fence',
	'image',
	'disk',
	'seed',
	'defined',
	'booted',
	'fenced',
	'enrolled',
	'done'
] as const;
export type VmStep = (typeof VM_STEPS)[number];

export type VmBackendId = 'hyperv' | 'linux-kvm' | 'macos-qemu';
export type VmArch = 'amd64' | 'arm64';

export interface VmNetwork {
	/** Guest address and prefix; `null` = DHCP from the backend's own NAT (QEMU user-mode networking). */
	guestIp: string | null;
	prefix: number | null;
	/** The VM's gateway as the guest sees it (QEMU: 10.0.2.2; Hyper-V: <subnet>.1). */
	gateway: string;
	dns: string[];
	/** Fixed, locally administered MAC; cloud-init pins the NIC name to `eth0` by it. */
	mac: string;
}

export interface VmState {
	version: 1;
	name: string;
	backend: VmBackendId;
	arch: VmArch;
	size: VmSize;
	/** The VM's own folder (disk, seed, sockets). */
	dir: string;
	diskPath: string;
	image: { url: string; sha512: string } | null;
	network: VmNetwork;
	llmGateway: LlmGateway | null;
	/** The host's public egress IPv4 at the last create/start (denied like a private address, FR-7). */
	publicEgress: string | null;
	/** The host-only fence test passed for the current guest setup (so a resumed run can continue to stage 2). */
	hostOnlyPassed?: boolean;
	nodeName: string;
	apiUrl: string;
	nodeVersion: string;
	withCodex: boolean;
	step: VmStep;
	createdAt: string;
	updatedAt: string;
}

/** The filesystem the store needs; `nodeVmStateFs` (fenced-vm/node-io.ts) is the real one. */
export interface VmStateFs {
	readFile(path: string): Promise<string | null>;
	/** Atomic, owner-only replace. */
	writeFile(path: string, content: string): Promise<void>;
	/** Names of the sub-directories of `path` ([] when it does not exist). */
	listDirs(path: string): Promise<string[]>;
	mkdirp(path: string): Promise<void>;
}

export interface VmStateStore {
	readonly root: string;
	list(): Promise<VmState[]>;
	get(name: string): Promise<VmState | null>;
	put(state: VmState): Promise<void>;
	/** The path of the VM's own folder under the root. */
	dirFor(name: string): string;
}

/**
 * A store that runs `guard` once, before its first read or write. Windows uses it to make the root belong to
 * Administrators before a state file in it is trusted (`secureHypervRoot`): a state file decides the fence's
 * exceptions, so one written by another user must never be read.
 */
export function guardedVmStateStore(store: VmStateStore, guard: () => Promise<void>): VmStateStore {
	let ready: Promise<void> | null = null;
	const once = () => (ready ??= guard());
	return {
		root: store.root,
		dirFor: (name) => store.dirFor(name),
		list: async () => {
			await once();
			return store.list();
		},
		get: async (name) => {
			await once();
			return store.get(name);
		},
		put: async (state) => {
			await once();
			return store.put(state);
		}
	};
}

const SECRET_KEY = /token|password|passwd|secret|credential|(?:^|_)key$/i;

/** NFR-4: refuse to persist anything that looks like a secret (defence against a future field). */
export function assertNoSecrets(value: unknown, path = 'state'): void {
	if (value === null || typeof value !== 'object') return;
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		if (SECRET_KEY.test(k) && k !== 'sha512') {
			throw new FencedVmError('secret_in_state', `refusing to store "${path}.${k}" in the VM state file`);
		}
		assertNoSecrets(v, `${path}.${k}`);
	}
}

export function isVmStepAtLeast(state: Pick<VmState, 'step'>, step: VmStep): boolean {
	return VM_STEPS.indexOf(state.step) >= VM_STEPS.indexOf(step);
}

export function fileVmStateStore(root: string, fs: VmStateFs, platform: string = process.platform): VmStateStore {
	const path = platform === 'win32' ? win32 : posix;
	const dirFor = (name: string) => path.join(root, name);
	const fileFor = (name: string) => path.join(root, name, 'state.json');
	const parse = (raw: string | null): VmState | null => {
		if (!raw) return null;
		try {
			const value = JSON.parse(raw) as VmState;
			return value && value.version === 1 && typeof value.name === 'string' ? value : null;
		} catch {
			return null;
		}
	};
	return {
		root,
		dirFor,
		async list() {
			const names = (await fs.listDirs(root)).filter((n) => n !== 'images').sort();
			const out: VmState[] = [];
			for (const n of names) {
				const s = parse(await fs.readFile(fileFor(n)));
				if (s) out.push(s);
			}
			return out;
		},
		async get(name) {
			return parse(await fs.readFile(fileFor(name)));
		},
		async put(state) {
			assertNoSecrets(state);
			await fs.mkdirp(dirFor(state.name));
			await fs.writeFile(fileFor(state.name), `${JSON.stringify(state, null, 2)}\n`);
		}
	};
}

/** Spec §7: Linux/macOS `/var/lib/ever-works-vm`; Windows `%ProgramData%\EverWorks\VMs`. */
export function defaultVmRoot(platform: string, env: Readonly<Record<string, string | undefined>>): string {
	if (platform === 'win32') {
		const programData = env.ProgramData || env.PROGRAMDATA || 'C:\\ProgramData';
		return win32.join(programData, 'EverWorks', 'VMs');
	}
	// macOS: root-owned on every Mac (Homebrew hands /usr/local to an admin user on Intel Macs).
	if (platform === 'darwin') return '/Library/Application Support/EverWorks/VMs';
	return '/var/lib/ever-works-vm';
}
