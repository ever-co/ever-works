import { randomBytes } from 'node:crypto';
import { win32 } from 'node:path';
import type { CommandRunner } from '../../capabilities';
import type { FencedVmBackend, HostCheck, HostNetworkFacts, HostProblem, VmRunState } from '../backend';
import {
	FENCED_VM_DENY_V4,
	FencedVmError,
	ipv4CidrRange,
	ipv4InCidr,
	isPublicIpv4,
	isRfc1918,
	numberToIpv4
} from '../policy';
import type { VmNetwork, VmState } from '../state';
import { hypervEncodedBootstrap, hypervInput, isAscii } from './hyperv-ps';

/**
 * Fenced VM (FL-21) — the Windows backend: a Gen2 Hyper-V VM on an Internal switch with WinNAT, fenced by the switch
 * PORT ACLs of the VM (plan §5.1; the PowerShell lives in `hyperv-ps.ts`). Everything runs elevated; Windows Home has
 * no Hyper-V and is told so.
 *
 * Layout: `<root>` holds `images\` (the base VHDX per image checksum) and one folder per VM: `state.json`,
 * `seed.iso`, `vm\` (the disk and the VM's configuration). The root belongs to Administrators and only Administrators
 * and SYSTEM may use it (`secureHypervRoot`): any user may create a folder under `C:\ProgramData`, so a root someone
 * else made first must not keep that someone's access. The PowerShell itself never touches disk: it runs from stdin.
 */

export const HYPERV_SWITCH = 'EverWorks-VM';
export const DEFAULT_SUBNET = '192.168.250.0/24';
const POWERSHELL = 'powershell.exe';

export interface HypervFs {
	readFile(path: string): Promise<string | null>;
	writeFile(path: string, content: string | Buffer): Promise<void>;
	mkdir(path: string): Promise<void>;
	exists(path: string): Promise<boolean>;
	remove(path: string): Promise<void>;
	/** A stream into a new file (the qcow2 → VHD conversion). */
	writeStream(path: string): { write(chunk: Buffer): Promise<void>; close(): Promise<void> };
	/** Positioned reads of an existing file. */
	openRead(
		path: string
	): Promise<{ read(position: number, length: number): Promise<Buffer>; close(): Promise<void> }>;
	/** The names in a folder. */
	list(path: string): Promise<string[]>;
}

/** Run one operation of the script (see `hyperv-ps.ts`): script and parameters go to PowerShell on stdin. */
export async function runHypervOp<T>(
	runner: CommandRunner,
	name: string,
	params: Record<string, unknown>,
	timeoutMs = 120_000
): Promise<T> {
	const input = hypervInput(name, params);
	if (!isAscii(input)) throw new FencedVmError('command_failed', 'internal: the Hyper-V input is not ASCII');
	const r = await runner.run(
		POWERSHELL,
		['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', hypervEncodedBootstrap()],
		{ timeoutMs, input }
	);
	const lines = `${r.stdout}\n${r.stderr}`.split(/\r?\n/);
	const result = [...lines].reverse().find((l) => l.startsWith('EWVM-RESULT '));
	if (r.code === 0 && result) return JSON.parse(result.slice(12)) as T;
	const err = lines.find((l) => l.startsWith('EWVM-ERROR '));
	throw new FencedVmError(
		'command_failed',
		`Hyper-V ${name}: ${err ? err.slice(11) : (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ') || `exit ${r.code}`}`
	);
}

/** The folders above `root`, nearest first, the drive included (`C:\a\b\c` → `C:\a\b`, `C:\a`, `C:\`). */
export function ancestorsOf(root: string): string[] {
	const out: string[] = [];
	let p = win32.dirname(root);
	while (p !== win32.dirname(p)) {
		out.push(p);
		p = win32.dirname(p);
	}
	if (p !== root) out.push(p);
	return out;
}

/**
 * The SID of a VM's own account, `NT VIRTUAL MACHINE\\<VM Id>`: `S-1-5-83-1-` and the Id's 16 bytes (in .NET's
 * `Guid.ToByteArray` order) read as four little-endian 32-bit numbers. Its `vmwp.exe` runs as this account.
 */
export function hypervVmSid(vmId: string): string {
	const hex = vmId.replace(/-/g, '');
	if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new FencedVmError('vm_missing', `not a VM Id: ${vmId}`);
	const le = (h: string) => Buffer.from(h, 'hex').reverse();
	const bytes = Buffer.concat([
		le(hex.slice(0, 8)),
		le(hex.slice(8, 12)),
		le(hex.slice(12, 16)),
		Buffer.from(hex.slice(16), 'hex')
	]);
	return `S-1-5-83-1-${[0, 4, 8, 12].map((o) => bytes.readUInt32LE(o)).join('-')}`;
}

/**
 * The VM root must be Administrators' alone: it holds the state files that decide the fence's exceptions. Any user
 * can create folders under `C:\ProgramData`, so a root (or a folder above it) that someone else made first is
 * REFUSED, not repaired: they may still hold open handles in it. `create` makes a missing root, atomically with its
 * permissions (`make-root`); without it (a dry run) a missing root stays missing. Checked on every `vm` command,
 * before any state file is read.
 */
export async function secureHypervRoot(
	deps: { runner: CommandRunner; fs: Pick<HypervFs, 'exists'> },
	root: string,
	create: boolean
): Promise<void> {
	const run = async <T>(op: string, params: Record<string, unknown>): Promise<T> => {
		try {
			return await runHypervOp<T>(deps.runner, op, params, 300_000);
		} catch (error) {
			// Only a refusal is about elevation; anything else (a path, a broken folder) keeps its own message.
			const message = (error as Error).message;
			const refused = /denied|unauthori[sz]ed|privilege|not allowed to be the owner/i.test(message);
			throw new FencedVmError(
				refused ? 'not_elevated' : 'command_failed',
				refused
					? `cannot check ${root} (${message}). vm commands on Windows run elevated: open the terminal with "Run as administrator".`
					: `cannot check ${root}: ${message}`
			);
		}
	};
	if (!(await deps.fs.exists(root))) {
		if (!create) return;
		await run('make-root', { root });
	}
	const findings = [
		...(await run<{ findings: string[] }>('check-ancestors', { paths: ancestorsOf(root) })).findings,
		...(await run<{ findings: string[] }>('inspect-root', { root })).findings
	];
	if (findings.length > 0)
		throw new FencedVmError(
			'unsafe_root',
			`${root} is not Administrators' alone, so its state files cannot be trusted: ${findings.join('; ')}. ` +
				'Something other than `vm` made or changed it: check what is there, remove it if it is not yours, and run the command again (or pass --dir).'
		);
}

export interface HypervDeps {
	runner: CommandRunner;
	fs: HypervFs;
	fetchFn: (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;
	/** The VM root (state store root): where scripts, images and VMs live. */
	root: string;
	/** `--subnet`, a private /24 (default 192.168.250.0/24). */
	subnet?: string;
	/** The qcow2 → fixed VHD converter (injected so specs need no image). */
	convertQcow2: (src: string, dest: string) => Promise<void>;
	log?: (line: string) => void;
}

export interface HypervPlanInput {
	state: VmState;
	/** Public IPv4 addresses of this host plus its public egress address (each denied as /32). */
	extraDeny4: readonly string[];
	subnet: string;
}

/** The deny list of the switch port: FR-7 IPv4, all IPv6, every public address of the host, the egress address. */
export function hypervDenyList(extraDeny4: readonly string[]): string[] {
	return [...FENCED_VM_DENY_V4, '::/0', ...[...new Set(extraDeny4)].map((a) => `${a}/32`)];
}

export function subnetParts(subnet: string): { network: string; gateway: string; prefix: number; first: number } {
	const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/24$/.exec(subnet);
	if (!m || !isRfc1918(m[1]))
		throw new FencedVmError('bad_name', `--subnet must be a private (RFC 1918) /24, e.g. ${DEFAULT_SUBNET}`);
	const { first } = ipv4CidrRange(subnet);
	if (numberToIpv4(first) !== m[1])
		throw new FencedVmError('bad_name', `--subnet must name the network itself: ${numberToIpv4(first)}/24`);
	return { network: numberToIpv4(first), gateway: numberToIpv4(first + 1), prefix: 24, first };
}

/** Hyper-V's MAC pool prefix 00:15:5D, three random bytes. */
export function randomHypervMac(bytes: Buffer = randomBytes(3)): string {
	return ['00', '15', '5d', ...[...bytes.subarray(0, 3)].map((b) => b.toString(16).padStart(2, '0'))].join(':');
}

/**
 * What `serialPathNow` hands to `connectSerial` on Windows: the pipe AND the Id of the VM that must serve it, so the
 * relay can refuse a pipe served by any other process. `parseHypervSerialTarget` reads it back.
 */
export function hypervSerialTarget(vmId: string, pipe: string): string {
	return `hyperv-serial:${vmId}:${pipe}`;
}

export function parseHypervSerialTarget(target: string): { vmId: string; pipeName: string } | null {
	const m = /^hyperv-serial:([0-9A-Fa-f-]{36}):\\\\\.\\pipe\\([A-Za-z0-9._-]+)$/.exec(target);
	return m ? { vmId: m[1], pipeName: m[2] } : null;
}

export function hypervPipe(name: string, nonce = ''): string {
	return `\\\\.\\pipe\\everworks-vm-${name}${nonce ? `-${nonce}` : ''}`;
}

/** The parameters of the `define` / `verify` operations. */
export function defineParams(input: HypervPlanInput, seedPath: string | null) {
	const s = input.state;
	return {
		name: `ewvm-${s.name}`,
		cpus: s.size.cpus,
		memoryMb: s.size.memoryMb,
		diskPath: s.diskPath,
		vmPath: win32.join(s.dir, 'vm'),
		switch: HYPERV_SWITCH,
		mac: s.network.mac.replace(/:/g, '').toUpperCase(),
		seedPath,
		deny: hypervDenyList(input.extraDeny4),
		gateway: s.network.gateway,
		subnet: input.subnet,
		llmIp: s.llmGateway?.ip ?? null,
		llmPort: s.llmGateway?.port ?? null
	};
}

export function hypervBackend(deps: HypervDeps): FencedVmBackend {
	const subnet = deps.subnet ?? DEFAULT_SUBNET;
	const net = subnetParts(subnet);
	/** COM1 per VM as the last start set it: the serial target (`hypervSerialTarget`). */
	const targets = new Map<string, string>();

	function op<T>(name: string, params: Record<string, unknown>, timeoutMs = 120_000): Promise<T> {
		return runHypervOp<T>(deps.runner, name, params, timeoutMs);
	}

	let networkCache: HostNetworkFacts | null = null;
	async function hostNetwork(): Promise<HostNetworkFacts> {
		const r = await op<{ addresses: string[]; gateways: string[]; dns: string[] }>('host-network', {});
		networkCache = { addresses: r.addresses ?? [], gateways: r.gateways ?? [], dns: r.dns ?? [] };
		return networkCache;
	}
	const extraDeny4 = async (s: VmState): Promise<string[]> => {
		const own = (networkCache ?? (await hostNetwork())).addresses.filter((a) => isPublicIpv4(a));
		return [...new Set([...own, ...(s.publicEgress && isPublicIpv4(s.publicEgress) ? [s.publicEgress] : [])])];
	};
	const vmName = (s: VmState) => `ewvm-${s.name}`;

	return {
		id: 'hyperv',
		arch: 'amd64',

		async prepareRoot(root) {
			await secureHypervRoot(deps, root, true);
			// A root made before compression was handled, or on a computer that compresses its whole drive.
			const u = await op<{ compressed?: boolean }>('uncompress', { root }, 15 * 60_000);
			if (u.compressed)
				throw new FencedVmError(
					'command_failed',
					`${root} is still NTFS-compressed, and Hyper-V refuses a compressed virtual disk (0xC03A001A). As administrator: compact /u /s:"${root}" /i`
				);
		},

		diskPathFor: (dir) => win32.join(dir, 'vm', 'disk.vhdx'),

		async check({ root, diskGb }): Promise<HostCheck> {
			const problems: HostProblem[] = [];
			const facts: string[] = [];
			const r = await op<{
				isAdmin: boolean;
				editionId: string;
				cmdlets: boolean;
				vmms: string | null;
				feature: string | null;
				freeBytes: number | null;
			}>('check', { root });
			if (!r.isAdmin) {
				problems.push({
					code: 'not_elevated',
					message: 'vm commands change Hyper-V and the firewall: run them as administrator',
					fix: 'Start → PowerShell → Run as administrator'
				});
			}
			if (/^core/i.test(r.editionId ?? '')) {
				problems.push({
					code: 'unsupported_host',
					message:
						'Hyper-V is not available on Windows Home. Use Windows Pro, Enterprise or Education, or run the VM on a Linux or macOS computer.'
				});
			} else if (r.feature === 'EnablePending') {
				problems.push({
					code: 'unsupported_host',
					message: 'Hyper-V was switched on but Windows has not restarted since: restart this computer'
				});
			} else if (!r.cmdlets || (r.feature !== null && r.feature !== 'Enabled')) {
				problems.push({
					code: 'unsupported_host',
					message: `Hyper-V is off on this computer${r.feature ? ` (${r.feature})` : ''}; a restart is needed after switching it on`,
					fix: 'Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V -All'
				});
			} else if (r.vmms !== 'Running') {
				problems.push({
					code: 'unsupported_host',
					message: `the Hyper-V service (vmms) is ${r.vmms ?? 'missing'}: check that CPU virtualization is on in the firmware`
				});
			}
			facts.push(
				`Windows edition: ${r.editionId}; Hyper-V cmdlets: ${r.cmdlets ? 'yes' : 'no'}; vmms: ${r.vmms ?? 'missing'}`
			);
			if (typeof r.freeBytes === 'number') {
				const freeGb = Math.floor(r.freeBytes / 1024 ** 3);
				facts.push(`free on the drive of ${root}: ${freeGb} GB`);
				if (diskGb > 0 && freeGb < diskGb + 5) {
					problems.push({
						code: 'unsupported_host',
						message: `only ${freeGb} GB free; the VM needs ${diskGb + 5} GB (disk cap + 5 GB)`,
						fix: 'free space or pass --dir on another drive'
					});
				}
			}
			return { ok: problems.length === 0, problems, facts };
		},

		hostNetwork,

		async publicEgress() {
			try {
				const ctl = new AbortController();
				const t = setTimeout(() => ctl.abort(), 8000);
				const res = await deps.fetchFn('https://1.1.1.1/cdn-cgi/trace', { signal: ctl.signal });
				clearTimeout(t);
				const ip = /^ip=(\S+)$/m.exec(await res.text())?.[1] ?? null;
				return ip && isPublicIpv4(ip) ? ip : null;
			} catch {
				return null;
			}
		},

		allocateNetwork(others, dns): VmNetwork {
			const used = new Set(others.map((o) => o.network.guestIp).filter(Boolean));
			let guestIp: string | null = null;
			for (let host = 10; host < 250; host++) {
				const ip = numberToIpv4(net.first + host);
				if (!used.has(ip)) {
					guestIp = ip;
					break;
				}
			}
			if (!guestIp) throw new FencedVmError('command_failed', `no free address left in ${subnet}`);
			const macs = new Set(others.map((o) => o.network.mac));
			let mac = randomHypervMac();
			while (macs.has(mac)) mac = randomHypervMac();
			return { guestIp, prefix: net.prefix, gateway: net.gateway, dns: [...dns], mac };
		},

		vmNetworkCidr: () => subnet,

		planChanges(s) {
			return [
				`Internal vSwitch ${HYPERV_SWITCH} with host address ${net.gateway}/24 and a NAT for ${subnet}; IPv6 unbound from its vEthernet; host firewall rule blocking inbound from ${subnet} (second layer)`,
				`Gen2 VM ${vmName(s)}: ${s.size.cpus} vCPU, ${s.size.memoryMb} MB static, Secure Boot (Microsoft UEFI CA), checkpoints off, automatic stop = shut down (never save memory to disk), Guest Service Interface / Key-Value Pair / VSS off, COM1 = a named pipe with a new random name on every start (talked to only after Windows confirms this VM's own worker process serves it)`,
				`switch port ACLs of the VM, both directions: DENY ${FENCED_VM_DENY_V4.join(', ')}, all IPv6 (::/0), every public address of this host and its public egress address${s.publicEgress ? ` (${s.publicEgress})` : ''}; ALLOW ${s.network.gateway}/32 (ARP) with an extended ACL that drops every IP packet to it${s.llmGateway ? `; the LLM gateway ${s.llmGateway.ip}:${s.llmGateway.port} (TCP, that port only)` : ''}`,
				`guest address ${s.network.guestIp}/24 via ${s.network.gateway}, DNS ${s.network.dns.join(', ')}; starts with the host only after the fence is verified`,
				`${s.dir}\\ (Administrators + SYSTEM only): state.json, seed.iso; ${s.dir}\\vm\\: a ${s.size.diskGb} GB dynamic VHDX (grows as used) and the VM's configuration`
			];
		},

		async applyFence(s, others, log) {
			const r = await op<{ log: string[] }>(
				'shared-fence',
				{
					switch: HYPERV_SWITCH,
					subnet,
					hostIp: net.gateway,
					prefix: net.prefix,
					root: deps.root,
					known: [vmName(s), ...others.map(vmName)]
				},
				180_000
			);
			for (const l of r.log ?? []) log(l);
			log(
				`fence (shared part) in place: ${HYPERV_SWITCH}, NAT ${subnet}; the VM's switch port ACLs are applied when it is defined`
			);
		},

		async verifyFence(s) {
			const p = defineParams({ state: s, extraDeny4: await extraDeny4(s), subnet }, null);
			const r = await op<{ findings: string[] }>('verify', p, 120_000);
			return r.findings ?? [];
		},

		async resetDropRecord() {
			/* Hyper-V keeps no per-target record: only a timeout counts as blocked there. */
		},

		async droppedTargets() {
			return null;
		},

		async prepareBaseImage(qcow2Path, sha512) {
			const images = win32.join(deps.root, 'images');
			const vhdx = win32.join(images, `${sha512}.vhdx`);
			if (await deps.fs.exists(vhdx)) return vhdx;
			const vhd = win32.join(images, `${sha512}.vhd`);
			deps.log?.('converting the image to a Hyper-V disk (once per image)');
			await deps.convertQcow2(qcow2Path, vhd);
			try {
				await op(
					'convert-vhd',
					{ src: vhd, dest: vhdx, tmp: win32.join(images, `${sha512}.partial.vhdx`) },
					15 * 60_000
				);
			} finally {
				await deps.fs.remove(vhd).catch(() => undefined);
			}
			return vhdx;
		},

		async prepareDisk(s, baseImage) {
			if (await deps.fs.exists(s.diskPath)) {
				throw new FencedVmError(
					'vm_exists',
					`${s.diskPath} exists already: nothing is ever overwritten (vm destroy ${s.name} first)`
				);
			}
			await deps.fs.mkdir(win32.join(s.dir, 'vm'));
			await op(
				'copy-resize',
				{
					base: baseImage,
					dest: s.diskPath,
					tmp: win32.join(s.dir, 'vm', 'disk.partial.vhdx'),
					sizeBytes: s.size.diskGb * 1024 ** 3
				},
				15 * 60_000
			);
		},

		async writeSeed(s, iso) {
			await deps.fs.writeFile(win32.join(s.dir, 'seed.iso'), iso);
		},

		async define(s) {
			// Defence in depth: the state file decides the exceptions, so check them again here.
			if (s.llmGateway) {
				const own = (networkCache ?? (await hostNetwork())).addresses;
				if (!own.includes(s.llmGateway.ip))
					throw new FencedVmError(
						'llm_gateway_not_own',
						`the LLM gateway ${s.llmGateway.ip} is not an address of this computer`
					);
			}
			const inRoot = (p: string) =>
				win32
					.resolve(p)
					.toLowerCase()
					.startsWith(`${win32.resolve(deps.root).toLowerCase()}\\`);
			if (!inRoot(s.dir) || !inRoot(s.diskPath))
				throw new FencedVmError('bad_name', `${s.name}: its folder and disk must be under ${deps.root}`);
			const seed = s.step === 'done' ? null : win32.join(s.dir, 'seed.iso');
			const r = await op<{ log: string[] }>(
				'define',
				defineParams({ state: s, extraDeny4: await extraDeny4(s), subnet }, seed),
				180_000
			);
			for (const l of r.log ?? []) deps.log?.(l);
		},

		async start(s) {
			const r = await op<{ pipe: string; vmId: string }>(
				'start',
				{ name: vmName(s), pipe: hypervPipe(s.name, randomBytes(16).toString('hex')) },
				120_000
			);
			if (r.pipe && r.vmId) targets.set(s.name, hypervSerialTarget(r.vmId, r.pipe));
		},

		async setAutostart(s, on) {
			await op('autostart', { name: vmName(s), on });
		},

		async stop(s, force) {
			await op('stop', { name: vmName(s), force }, 180_000);
		},

		async status(s): Promise<VmRunState> {
			const r = await op<{ state: string }>('status', { name: vmName(s) });
			if (r.state === 'Running') return 'running';
			if (r.state === 'Off' || r.state === 'Saved' || r.state === 'Paused') return 'stopped';
			if (r.state === 'Missing') return 'missing';
			return 'unknown';
		},

		serialPath: (s) => targets.get(s.name) ?? hypervPipe(s.name),

		async serialPathNow(s) {
			const known = targets.get(s.name);
			if (known) return known;
			const r = await op<{ pipe: string; vmId: string }>('com-path', { name: vmName(s) });
			if (!r.pipe || !r.vmId) throw new FencedVmError('vm_missing', `${vmName(s)} has no serial pipe (COM1)`);
			const target = hypervSerialTarget(r.vmId, r.pipe);
			targets.set(s.name, target);
			return target;
		},

		async detachSeed(s) {
			await op('detach-seed', { name: vmName(s) });
			await deps.fs.remove(win32.join(s.dir, 'seed.iso')).catch(() => undefined);
		},

		async destroy(s, others, log) {
			const r = await op<{ log: string[] }>(
				'destroy',
				{ name: vmName(s), switch: HYPERV_SWITCH, last: others.length === 0 },
				240_000
			);
			for (const l of r.log ?? []) log(l);
			await deps.fs.remove(s.dir);
			log(`removed ${s.dir}`);
		},

		async guestCommunicationServices() {
			const r = await op<{ services: string[] }>('gcs', {});
			return r.services ?? [];
		}
	};
}

/** Whether an address belongs to the VM subnet (for the canary's peer filter and specs). */
export function inVmSubnet(ip: string, subnet: string = DEFAULT_SUBNET): boolean {
	return ipv4InCidr(ip, subnet);
}
