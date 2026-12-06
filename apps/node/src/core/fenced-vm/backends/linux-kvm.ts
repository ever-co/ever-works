import { posix } from 'node:path';
import type { CommandRunner } from '../../capabilities';
import type { FencedVmBackend, HostCheck, HostNetworkFacts, HostProblem, VmRunState } from '../backend';
import { randomQemuMac } from '../cloud-init';
import { FENCED_VM_DENY_V4, FencedVmError, ipv4ToNumber, isPublicIpv4 } from '../policy';
import type { VmArch, VmNetwork, VmState } from '../state';

/**
 * Fenced VM (FL-21) — the Linux backend: KVM/QEMU run by systemd as the
 * dedicated user `ever-works-vm` with user-mode networking, so every
 * connection the guest makes is a socket of that QEMU process. The host fence
 * (plan §5.2) has two layers a guest cannot touch:
 *
 *  1. nftables table `inet ever_works_vm`: the output hook jumps ONLY for that
 *     user's sockets (a POSITIVE `meta skuid` match: a `skuid !=` rule lets
 *     socketless kernel packets such as WireGuard fall through to the drops,
 *     which cut a real host's cluster traffic on 2026-12-04), then drops every
 *     address of this host, every FR-7 range and all IPv6, with counters;
 *  2. the VM unit's own IP filter (`IPAddressDeny=`, cgroup BPF), which a
 *     `nft flush ruleset` does not remove.
 *
 * A watchdog re-applies layer 1 within 2 s and freezes the VMs meanwhile;
 * the nftables service re-loads it after its own restarts. Before the first
 * boot the fresh table must count ZERO packets for 45 s with no VM running.
 *
 * Layout: `<root>/<name>/` (root-owned: state.json, seed.iso) and
 * `<root>/<name>/vm/` (owned by the VM user: disk, UEFI vars, sockets), so a
 * compromised QEMU can never rewrite the state the host acts on.
 */

export const VM_USER = 'ever-works-vm';
export const NFT_TABLE = 'ever_works_vm';
export const ETC_DIR = '/etc/ever-works-vm';
export const LIB_DIR = '/usr/local/lib/ever-works-vm';
export const UNIT_DIR = '/etc/systemd/system';
export const FENCE_UNIT = 'ever-works-vm-fence.service';
export const WATCH_UNIT = 'ever-works-vm-fence-watch.service';
export const NFTABLES_DROPIN = `${UNIT_DIR}/nftables.service.d/ever-works-vm.conf`;
const QEMU_VM_GATEWAY = '10.0.2.2';
const SELF_CHECK_MS = 45_000;

export interface LinuxFs {
	readFile(path: string): Promise<string | null>;
	writeFile(path: string, content: string | Buffer, mode: number): Promise<void>;
	mkdir(path: string, mode: number): Promise<void>;
	chown(path: string, user: string): Promise<void>;
	exists(path: string): Promise<boolean>;
	copyFile(from: string, to: string): Promise<void>;
	remove(path: string): Promise<void>;
	/** Free bytes on the filesystem that holds `path` (or its nearest existing parent). */
	freeBytes(path: string): Promise<number | null>;
	/** Remove a directory only if it is empty (never its contents). */
	removeEmptyDir(path: string): Promise<void>;
	/** R+W access check (for /dev/kvm). */
	canReadWrite(path: string): Promise<boolean>;
}

export interface LinuxKvmDeps {
	runner: CommandRunner;
	fs: LinuxFs;
	fetchFn: (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;
	sleep(ms: number): Promise<void>;
	getuid(): number | null;
	/** `process.arch` */
	arch: string;
	/** Absolute path of the Node.js binary (the unit's QMP power-down helper runs with it). */
	nodePath: string;
	env: Readonly<Record<string, string | undefined>>;
	/** Command → absolute path, or null (PATH lookup). */
	which(command: string): Promise<string | null>;
}

export interface FirmwarePair {
	code: string;
	vars: string;
}

const FIRMWARE: Record<VmArch, FirmwarePair[]> = {
	amd64: [
		{ code: '/usr/share/OVMF/OVMF_CODE_4M.fd', vars: '/usr/share/OVMF/OVMF_VARS_4M.fd' },
		{ code: '/usr/share/edk2/ovmf/OVMF_CODE.fd', vars: '/usr/share/edk2/ovmf/OVMF_VARS.fd' },
		{ code: '/usr/share/edk2/x64/OVMF_CODE.4m.fd', vars: '/usr/share/edk2/x64/OVMF_VARS.4m.fd' },
		{ code: '/usr/share/OVMF/OVMF_CODE.fd', vars: '/usr/share/OVMF/OVMF_VARS.fd' }
	],
	arm64: [
		{ code: '/usr/share/AAVMF/AAVMF_CODE.fd', vars: '/usr/share/AAVMF/AAVMF_VARS.fd' },
		{
			code: '/usr/share/edk2/aarch64/QEMU_EFI-pflash.raw',
			vars: '/usr/share/edk2/aarch64/vars-template-pflash.raw'
		}
	]
};

export function vmArchFor(nodeArch: string): VmArch | null {
	return nodeArch === 'x64' ? 'amd64' : nodeArch === 'arm64' ? 'arm64' : null;
}

export function vmUnitName(name: string): string {
	return `ewvm-${name}.service`;
}

export function vmRuntimeDir(s: Pick<VmState, 'dir'>): string {
	return posix.join(s.dir, 'vm');
}

// ─── Generated host files (pure; unit-tested) ───────────────────────────────

export interface FenceOptions {
	/** Public IPv4 addresses of this host plus its public egress address (all denied as /32). */
	extraDeny4: readonly string[];
	llm: Array<{ ip: string; port: number }>;
}

export function fenceNft(opts: FenceOptions): string {
	const deny = [...FENCED_VM_DENY_V4, ...[...new Set(opts.extraDeny4)].map((a) => `${a}/32`)];
	const llm =
		opts.llm.length > 0 ? `\n    elements = { ${opts.llm.map((l) => `${l.ip} . ${l.port}`).join(', ')} }` : '';
	return `#!/usr/sbin/nft -f
# Ever Works fenced VM fence (FL-21; written by ever-works-node vm). Every connection a fenced VM makes is a socket of
# QEMU running as user ${VM_USER} (user-mode networking), so this table decides what the guests reach: the internet.
# NEVER rewrite the selector as "meta skuid != ${VM_USER} accept": socketless kernel packets (WireGuard, tunnels,
# ICMP errors, resets) fail every skuid test and would fall through to the drops.
table inet ${NFT_TABLE}
delete table inet ${NFT_TABLE}
table inet ${NFT_TABLE} {
  set deny4 {
    type ipv4_addr; flags interval
    elements = { ${deny.join(', ')} }
  }
  set llm {
    type ipv4_addr . inet_service${llm}
  }
  # Every TCP target this fence dropped (the fence test proves each blocked probe against it; 30 min memory).
  set probe_seen {
    type ipv4_addr . inet_service; flags dynamic,timeout; timeout 30m; size 65535
  }
  chain output {
    type filter hook output priority filter - 5; policy accept;
    meta skuid "${VM_USER}" jump vm_egress
  }
  chain vm_egress {
    meta l4proto tcp ip daddr . tcp dport @llm counter accept
    meta nfproto ipv6 counter drop
    meta l4proto tcp fib daddr type local add @probe_seen { ip daddr . tcp dport } counter drop
    fib daddr type local counter drop
    meta l4proto tcp ip daddr @deny4 add @probe_seen { ip daddr . tcp dport } counter drop
    ip daddr @deny4 counter drop
    counter accept
  }
}
`;
}

export function fenceUnit(nftPath: string): string {
	return `[Unit]
Description=Ever Works fenced VMs: host network fence (nftables table inet ${NFT_TABLE})
After=nftables.service
Before=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=${nftPath} -f ${ETC_DIR}/fence.nft
ExecReload=${nftPath} -f ${ETC_DIR}/fence.nft

[Install]
WantedBy=multi-user.target
`;
}

/** Re-load the fence after the system's nftables service (Debian's /etc/nftables.conf starts with flush ruleset). */
export function nftablesDropIn(nftPath: string): string {
	return `[Service]
# Ever Works fenced VMs (FL-21): re-load the VM fence after this service flushed the ruleset.
ExecStartPost=-${nftPath} -f ${ETC_DIR}/fence.nft
`;
}

/**
 * The table as compared by the watchdog and `verifyFence`: counters and the `probe_seen` record (which the
 * fence itself fills) left out, so only a change to the RULES or the deny/exception sets counts.
 */
export const NORMALIZE_SED =
	"sed -E -e 's/counter packets [0-9]+ bytes [0-9]+/counter/' -e '/^[[:space:]]*set probe_seen [{]/,/^[[:space:]]*[}]$/d'";

export function normalizeFenceListing(listing: string): string {
	const out: string[] = [];
	let skipping = false;
	for (const raw of listing.split('\n')) {
		const line = raw.replace(/counter packets [0-9]+ bytes [0-9]+/g, 'counter');
		if (!skipping && /^\s*set probe_seen \{/.test(line)) {
			skipping = true;
			continue;
		}
		if (skipping) {
			if (/^\s*\}$/.test(line)) skipping = false;
			continue;
		}
		out.push(line);
	}
	return out.join('\n').replace(/\n+$/, '');
}

export function watchScript(nftPath: string): string {
	return `#!/bin/sh
# Ever Works fenced VMs (FL-21): fence watchdog. Every 2 s compare the live table (counters and the probe record left
# out) with the one that was applied; on any difference freeze every running fenced VM, re-apply, and thaw them only
# once it matches again. vm create / start stop this unit while they change the fence, and start it again after.
E=${ETC_DIR}
norm() { ${nftPath} list table inet ${NFT_TABLE} 2>/dev/null | ${NORMALIZE_SED}; }
frozen=""
# A VM frozen by an earlier copy of this watchdog (stopped mid-repair) is thawed once the fence matches again.
if [ "$(norm)" = "$(cat "$E/fence.expected" 2>/dev/null)" ]; then
  for u in $(systemctl list-units 'ewvm-*.service' --plain --no-legend 2>/dev/null | awk '{print $1}'); do
    [ "$(systemctl show -p FreezerState --value "$u" 2>/dev/null)" = frozen ] && systemctl thaw "$u" 2>/dev/null
  done
fi
while :; do
  if [ "$(norm)" != "$(cat "$E/fence.expected" 2>/dev/null)" ]; then
    units=$(systemctl list-units 'ewvm-*.service' --state=active --plain --no-legend 2>/dev/null | awk '{print $1}')
    for u in $units; do systemctl freeze "$u" 2>/dev/null && frozen="$frozen $u"; done
    logger -t ever-works-vm-fence "fence missing or changed: fenced VMs frozen, re-applying"
    ${nftPath} -f "$E/fence.nft"
  fi
  if [ -n "$frozen" ]; then
    if [ "$(norm)" = "$(cat "$E/fence.expected" 2>/dev/null)" ]; then
      for u in $frozen; do systemctl thaw "$u" 2>/dev/null; done
      frozen=""
      logger -t ever-works-vm-fence "fence intact again, fenced VMs thawed"
    else
      logger -t ever-works-vm-fence "fence could not be re-applied: fenced VMs stay frozen"
    fi
  fi
  sleep 2
done
`;
}

export function watchUnit(): string {
	return `[Unit]
Description=Ever Works fenced VMs: fence watchdog
After=${FENCE_UNIT}
Requires=${FENCE_UNIT}

[Service]
ExecStart=/bin/sh ${LIB_DIR}/fence-watch.sh
Restart=always
RestartSec=2s

[Install]
WantedBy=multi-user.target
`;
}

/** Dependency-free QMP client: `system_powerdown`, then wait for QEMU to exit (the unit's ExecStop). */
export function qmpPowerdownScript(): string {
	return `// Ever Works fenced VMs (FL-21): ask QEMU over QMP to power the guest down, then wait for it to exit.
// usage: node qmp-powerdown.mjs <qmp socket> [seconds]
import { connect } from 'node:net';
import { lstatSync } from 'node:fs';
const [sock, secs = '120', uid] = process.argv.slice(2);
// Runs as root on a socket in the VM user's folder: only a real socket owned by that user, never a link.
const st = lstatSync(sock, { throwIfNoEntry: false });
if (!st || !st.isSocket() || (uid !== undefined && String(st.uid) !== uid)) process.exit(0);
const c = connect(sock);
let buf = '';
let sent = false;
c.on('data', (d) => {
  buf += d;
  if (!sent && buf.includes('"QMP"')) {
    sent = true;
    c.write('{"execute":"qmp_capabilities"}\\n{"execute":"system_powerdown"}\\n');
  }
});
c.on('close', () => process.exit(0));
c.on('error', () => process.exit(0));
setTimeout(() => process.exit(0), Number(secs) * 1000).unref();
`;
}

export interface VmUnitOptions {
	qemuPath: string;
	nftPath: string;
	nodePath: string;
	firmware: FirmwarePair;
	/** Public IPv4 addresses of this host + public egress (denied as /32 in the unit's IP filter too). */
	extraDeny4: readonly string[];
	withSeed: boolean;
	/** The VM user's uid: the power-down helper only talks to a socket that user owns. */
	vmUid?: string | null;
}

export function qemuArgv(s: VmState, opts: Pick<VmUnitOptions, 'qemuPath' | 'firmware' | 'withSeed'>): string[] {
	const run = vmRuntimeDir(s);
	const arm = s.arch === 'arm64';
	const args = [
		opts.qemuPath,
		'-name',
		`ewvm-${s.name}`,
		'-no-user-config',
		'-nodefaults',
		'-display',
		'none',
		'-machine',
		arm ? 'virt,accel=kvm' : 'q35,accel=kvm',
		'-cpu',
		'host',
		'-smp',
		String(s.size.cpus),
		'-m',
		String(s.size.memoryMb),
		'-drive',
		`if=pflash,format=raw,readonly=on,file=${opts.firmware.code}`,
		'-drive',
		`if=pflash,format=raw,file=${run}/efivars.fd`,
		'-drive',
		`file=${s.diskPath},if=virtio,format=qcow2,discard=unmap`
	];
	if (opts.withSeed) args.push('-drive', `file=${s.dir}/seed.iso,if=virtio,format=raw,readonly=on`);
	args.push(
		'-netdev',
		'user,id=n0,ipv6=off',
		'-device',
		`virtio-net-pci,netdev=n0,mac=${s.network.mac}`,
		'-object',
		'rng-random,filename=/dev/urandom,id=rng0',
		'-device',
		'virtio-rng-pci,rng=rng0',
		'-chardev',
		`socket,id=s0,path=${run}/serial.sock,server=on,wait=off`,
		'-serial',
		'chardev:s0',
		'-qmp',
		`unix:${run}/qmp.sock,server=on,wait=off`,
		'-sandbox',
		'on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny'
	);
	return args;
}

/** systemd quoting: every argument in double quotes, `\\`, `"` escaped, `%` doubled, `$` doubled. */
export function systemdQuote(arg: string): string {
	if (/[\r\n]/.test(arg)) throw new FencedVmError('command_failed', 'no newlines in a unit command line');
	return `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
}

export function ipAddressDeny(extraDeny4: readonly string[]): string {
	const ranges = FENCED_VM_DENY_V4.filter((r) => !r.startsWith('127.') && !r.startsWith('169.254.'));
	return [
		'localhost',
		'link-local',
		'multicast',
		...ranges,
		...[...new Set(extraDeny4)].map((a) => `${a}/32`),
		'::/0'
	].join(' ');
}

export function vmUnit(s: VmState, opts: VmUnitOptions): string {
	const run = vmRuntimeDir(s);
	const underHome = /^\/(home|root)(\/|$)/.test(s.dir);
	const exec = qemuArgv(s, opts).map(systemdQuote).join(' ');
	const stop = [
		opts.nodePath,
		`${LIB_DIR}/qmp-powerdown.mjs`,
		`${run}/qmp.sock`,
		'120',
		...(opts.vmUid ? [opts.vmUid] : [])
	]
		.map(systemdQuote)
		.join(' ');
	const llm = s.llmGateway ? `IPAddressAllow=${s.llmGateway.ip}/32\n` : '';
	return `[Unit]
Description=Ever Works fenced VM ${s.name} (FL-21)
BindsTo=${FENCE_UNIT}
After=${FENCE_UNIT} network-online.target
Wants=network-online.target

[Service]
User=${VM_USER}
Group=${VM_USER}
SupplementaryGroups=kvm
WorkingDirectory=${run}
ExecStartPre=+${opts.nftPath} list chain inet ${NFT_TABLE} vm_egress
ExecStartPre=/bin/rm -f ${run}/serial.sock ${run}/qmp.sock
ExecStart=${exec}
ExecStop=+${stop}
TimeoutStopSec=130
KillMode=mixed
Restart=on-failure
RestartSec=10s
CPUQuota=${s.size.cpus * 100}%
MemoryMax=${s.size.memoryMb + 512}M
Nice=10
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=${underHome ? 'read-only' : 'yes'}
PrivateTmp=yes
ReadWritePaths=${run}
DevicePolicy=closed
DeviceAllow=/dev/kvm rw
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
CapabilityBoundingSet=
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
SystemCallArchitectures=native
IPAddressDeny=${ipAddressDeny(opts.extraDeny4)}
${llm}
[Install]
WantedBy=multi-user.target
`;
}

/** Sum of the packet counters of the DROP rules in `vm_egress` (`nft -j list chain`). */
export function sumDropCounters(json: string, dropsOnly = true): number | null {
	try {
		const doc = JSON.parse(json) as { nftables?: Array<Record<string, unknown>> };
		let total = 0;
		for (const item of doc.nftables ?? []) {
			const rule = item.rule as { expr?: Array<Record<string, unknown>> } | undefined;
			if (!rule?.expr) continue;
			const isDrop = rule.expr.some((e) => 'drop' in e);
			if (dropsOnly && !isDrop) continue;
			for (const e of rule.expr) {
				const c = e.counter as { packets?: number } | undefined;
				if (c && typeof c.packets === 'number') total += c.packets;
			}
		}
		return total;
	} catch {
		return null;
	}
}

/** `nft -j list set … probe_seen` → `ip:port` of every TCP target the fence dropped. */
export function parseProbeSeen(json: string): Set<string> | null {
	try {
		const doc = JSON.parse(json) as { nftables?: Array<{ set?: { elem?: unknown[] } }> };
		const out = new Set<string>();
		for (const item of doc.nftables ?? []) {
			for (const e of item.set?.elem ?? []) {
				const val = (e as { elem?: { val?: unknown } }).elem?.val ?? e;
				const concat = (val as { concat?: unknown[] }).concat;
				if (Array.isArray(concat) && concat.length === 2) out.add(`${String(concat[0])}:${String(concat[1])}`);
			}
		}
		return out;
	} catch {
		return null;
	}
}

// ─── Host facts (parsers, pure) ─────────────────────────────────────────────

export function parseIpAddrJson(json: string): string[] {
	const out: string[] = [];
	try {
		for (const link of JSON.parse(json) as Array<{ ifname?: string; addr_info?: Array<{ local?: string }> }>) {
			if (link.ifname === 'lo') continue;
			for (const a of link.addr_info ?? []) if (a.local && !a.local.startsWith('127.')) out.push(a.local);
		}
	} catch {
		/* empty */
	}
	return [...new Set(out)];
}

export function parseDefaultGateways(json: string): string[] {
	try {
		return [
			...new Set(
				(JSON.parse(json) as Array<{ gateway?: string }>).map((r) => r.gateway).filter((g): g is string => !!g)
			)
		];
	} catch {
		return [];
	}
}

export function parseResolvConf(text: string | null): string[] {
	if (!text) return [];
	return [...text.matchAll(/^\s*nameserver\s+(\S+)/gm)].map((m) => m[1]);
}

function distroFamily(osRelease: string | null): 'debian' | 'fedora' | 'arch' | 'other' {
	const ids = `${/^ID=(.*)$/m.exec(osRelease ?? '')?.[1] ?? ''} ${/^ID_LIKE=(.*)$/m.exec(osRelease ?? '')?.[1] ?? ''}`
		.replace(/"/g, '')
		.toLowerCase();
	if (/\b(debian|ubuntu)\b/.test(ids)) return 'debian';
	if (/\b(fedora|rhel|centos|rocky|almalinux)\b/.test(ids)) return 'fedora';
	if (/\barch\b/.test(ids)) return 'arch';
	return 'other';
}

export function installHint(osRelease: string | null, arch: VmArch): string {
	switch (distroFamily(osRelease)) {
		case 'debian':
			return arch === 'arm64'
				? 'apt-get install qemu-system-arm qemu-utils qemu-efi-aarch64 nftables'
				: 'apt-get install qemu-system-x86 qemu-utils ovmf nftables';
		case 'fedora':
			return arch === 'arm64'
				? 'dnf install qemu-kvm qemu-img edk2-aarch64 nftables'
				: 'dnf install qemu-kvm qemu-img edk2-ovmf nftables';
		case 'arch':
			return arch === 'arm64'
				? 'pacman -S qemu-base edk2-aarch64 nftables'
				: 'pacman -S qemu-base edk2-ovmf nftables';
		default:
			return 'install QEMU (system emulator for this architecture), qemu-img, UEFI firmware (OVMF/AAVMF) and nftables';
	}
}

// ─── The backend ────────────────────────────────────────────────────────────

export function linuxKvmBackend(deps: LinuxKvmDeps): FencedVmBackend {
	const archOrNull = vmArchFor(deps.arch);
	const arch: VmArch = archOrNull ?? 'amd64';
	const qemuName = arch === 'arm64' ? 'qemu-system-aarch64' : 'qemu-system-x86_64';

	const run = async (cmd: string, args: string[], timeoutMs = 30_000) => {
		const r = await deps.runner.run(cmd, args, { timeoutMs, closeStdin: true });
		return r;
	};
	const must = async (cmd: string, args: string[], timeoutMs = 30_000) => {
		const r = await run(cmd, args, timeoutMs);
		if (r.code !== 0) {
			throw new FencedVmError(
				'command_failed',
				`${cmd} ${args.join(' ')} failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ')}`
			);
		}
		return r.stdout;
	};
	const tool = async (name: string) => {
		const p = await deps.which(name);
		if (!p) throw new FencedVmError('missing_tool', `${name} not found on PATH`);
		return p;
	};
	const firmware = async (): Promise<FirmwarePair | null> => {
		for (const f of FIRMWARE[arch]) if ((await deps.fs.exists(f.code)) && (await deps.fs.exists(f.vars))) return f;
		return null;
	};
	const extraDeny4 = async (publicEgress: string | null): Promise<string[]> => {
		const own = (await hostNetwork()).addresses.filter((a) => isPublicIpv4(a));
		return [...new Set([...own, ...(publicEgress && ipv4ToNumber(publicEgress) !== null ? [publicEgress] : [])])];
	};
	const vmUid = async (): Promise<string | null> => {
		const r = await run('id', ['-u', VM_USER]);
		return r.code === 0 ? r.stdout.trim() : null;
	};
	const unitOptions = async (s: VmState, withSeed: boolean): Promise<VmUnitOptions> => {
		const fw = await firmware();
		if (!fw) throw new FencedVmError('missing_tool', 'UEFI firmware (OVMF/AAVMF) not found');
		return {
			qemuPath: await tool(qemuName),
			nftPath: await tool('nft'),
			nodePath: deps.nodePath,
			firmware: fw,
			extraDeny4: await extraDeny4(s.publicEgress),
			withSeed,
			vmUid: await vmUid()
		};
	};
	const anyVmActive = async (): Promise<boolean> => {
		const r = await run('systemctl', ['list-units', 'ewvm-*.service', '--state=active', '--plain', '--no-legend']);
		return r.code === 0 && r.stdout.trim().length > 0;
	};
	const normalizedTable = async (nft: string): Promise<string | null> => {
		const r = await run(nft, ['list', 'table', 'inet', NFT_TABLE]);
		if (r.code !== 0) return null;
		return normalizeFenceListing(r.stdout);
	};
	const counters = async (dropsOnly: boolean): Promise<number | null> => {
		const nft = await deps.which('nft');
		if (!nft) return null;
		const r = await run(nft, ['-j', 'list', 'chain', 'inet', NFT_TABLE, 'vm_egress']);
		return r.code === 0 ? sumDropCounters(r.stdout, dropsOnly) : null;
	};

	async function hostNetwork(): Promise<HostNetworkFacts> {
		const addr = await run('ip', ['-j', 'addr', 'show']);
		const r4 = await run('ip', ['-j', '-4', 'route', 'show', 'default']);
		const dns = [
			...parseResolvConf(await deps.fs.readFile('/etc/resolv.conf')),
			...parseResolvConf(await deps.fs.readFile('/run/systemd/resolve/resolv.conf'))
		];
		return {
			addresses: addr.code === 0 ? parseIpAddrJson(addr.stdout) : [],
			gateways: r4.code === 0 ? parseDefaultGateways(r4.stdout) : [],
			dns: [...new Set(dns)]
		};
	}

	return {
		id: 'linux-kvm',
		arch,

		async prepareRoot(root) {
			await deps.fs.mkdir(root, 0o711);
		},

		diskPathFor: (dir) => posix.join(dir, 'vm', 'disk.qcow2'),

		async check({ root, diskGb }): Promise<HostCheck> {
			const problems: HostProblem[] = [];
			const facts: string[] = [];
			const osRelease = await deps.fs.readFile('/etc/os-release');
			const hint = installHint(osRelease, arch);
			if (deps.getuid() !== 0) {
				problems.push({
					code: 'not_elevated',
					message: 'vm commands change the host: run them as root',
					fix: 'sudo ever-works-node vm …'
				});
			}
			if (!archOrNull)
				problems.push({ code: 'unsupported_host', message: `unsupported CPU architecture ${deps.arch}` });
			if (!(await deps.fs.canReadWrite('/dev/kvm'))) {
				problems.push({
					code: 'unsupported_host',
					message:
						'/dev/kvm is missing or not usable: switch on CPU virtualization (VT-x / AMD-V / SVM) in the firmware and load kvm_intel or kvm_amd'
				});
			}
			for (const t of [qemuName, 'qemu-img', 'nft', 'systemctl', 'ip', 'useradd']) {
				const p = await deps.which(t);
				if (!p) problems.push({ code: 'missing_tool', message: `${t} not found`, fix: hint });
				else facts.push(`${t}: ${p}`);
			}
			const fw = await firmware();
			if (!fw)
				problems.push({ code: 'missing_tool', message: 'UEFI firmware (OVMF/AAVMF) not found', fix: hint });
			else facts.push(`UEFI firmware: ${fw.code}`);
			const free = await deps.fs.freeBytes(root);
			const needGb = diskGb > 0 ? diskGb + 5 : 0;
			if (free !== null) {
				const freeGb = Math.floor(free / 1024 ** 3);
				facts.push(`free under ${root}: ${freeGb} GB`);
				if (needGb > 0 && freeGb < needGb) {
					problems.push({
						code: 'unsupported_host',
						message: `only ${freeGb} GB free under ${root}; the VM needs ${needGb} GB (disk cap + 5 GB)`,
						fix: 'free space or pass --dir on another filesystem'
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
			const used = new Set(others.map((o) => o.network.mac));
			let mac = randomQemuMac();
			while (used.has(mac)) mac = randomQemuMac();
			return { guestIp: null, prefix: null, gateway: QEMU_VM_GATEWAY, dns: [...dns], mac };
		},

		vmNetworkCidr: () => '10.0.2.0/24',

		planChanges(s) {
			return [
				`system user ${VM_USER} (no login), member of group kvm`,
				`nftables table inet ${NFT_TABLE}: the output hook sends ONLY ${VM_USER}'s sockets to a chain that drops every address of this host, ${FENCED_VM_DENY_V4.join(', ')}, the host's public addresses, its public egress address${s.publicEgress ? ` (${s.publicEgress})` : ''} and all IPv6${s.llmGateway ? `, after allowing TCP ${s.llmGateway.ip}:${s.llmGateway.port} (the LLM gateway exception, for every fenced VM on this host)` : ''}`,
				`self-check: with no fenced VM running, the new table must count 0 packets for 45 s, else it is deleted and nothing else happens`,
				`${UNIT_DIR}/${FENCE_UNIT} (loads the fence at boot), ${UNIT_DIR}/${WATCH_UNIT} (re-applies it within 2 s, VMs frozen meanwhile), ${NFTABLES_DROPIN}`,
				`${UNIT_DIR}/${vmUnitName(s.name)}: QEMU/KVM as ${VM_USER}, ${s.size.cpus} vCPU (CPUQuota ${s.size.cpus * 100}%), ${s.size.memoryMb} MB (MemoryMax +512 MB), UEFI, user-mode networking without IPv6 or forwards, IPAddressDeny= as the second fence layer, starts with the host`,
				`${s.dir}/ (root): state.json, seed.iso; ${vmRuntimeDir(s)}/ (${VM_USER}): ${s.size.diskGb} GB qcow2 disk (grows as used), UEFI variables, serial + QMP sockets`
			];
		},

		async applyFence(s, others, log) {
			const nft = await tool('nft');
			// The watchdog would re-apply the OLD file mid-change (and reset the self-check's counters).
			await run('systemctl', ['stop', WATCH_UNIT]);
			let watchRestarted = false;
			try {
				await applyFenceInner();
				watchRestarted = true;
			} finally {
				// Never leave running VMs without the watchdog: on any failure, start it again if it was set up.
				if (
					!watchRestarted &&
					(await run('systemctl', ['is-enabled', WATCH_UNIT])).stdout.trim() === 'enabled'
				) {
					await run('systemctl', ['restart', WATCH_UNIT]);
				}
			}
			async function applyFenceInner(): Promise<void> {
				if ((await run('id', ['-u', VM_USER])).code !== 0) {
					await must('useradd', [
						'--system',
						'--user-group',
						'--no-create-home',
						'--home-dir',
						'/nonexistent',
						'--shell',
						'/usr/sbin/nologin',
						VM_USER
					]);
					log(`created system user ${VM_USER}`);
				}
				if ((await run('getent', ['group', 'kvm'])).code === 0) await must('usermod', ['-aG', 'kvm', VM_USER]);
				await deps.fs.mkdir(ETC_DIR, 0o755);
				await deps.fs.mkdir(LIB_DIR, 0o755);
				const llmByKey = new Map<string, { ip: string; port: number }>();
				for (const v of [...others, s])
					if (v.llmGateway) llmByKey.set(`${v.llmGateway.ip}:${v.llmGateway.port}`, v.llmGateway);
				const llm = [...llmByKey.values()];
				const deny = await extraDeny4(s.publicEgress);
				for (const o of others)
					if (o.publicEgress && ipv4ToNumber(o.publicEgress) !== null) deny.push(o.publicEgress);
				const text = fenceNft({ extraDeny4: deny, llm });
				const tmp = `${ETC_DIR}/fence.nft.new`;
				await deps.fs.writeFile(tmp, text, 0o644);
				await must(nft, ['-c', '-f', tmp]);
				const previous = await deps.fs.readFile(`${ETC_DIR}/fence.nft`);
				await deps.fs.copyFile(tmp, `${ETC_DIR}/fence.nft`);
				await deps.fs.remove(tmp);
				await must(nft, ['-f', `${ETC_DIR}/fence.nft`]);
				const vmsRunning = await anyVmActive();
				if (!vmsRunning) {
					log('fence loaded; checking for 45 s that it matches no traffic of this host (no VM is running)');
					await deps.sleep(SELF_CHECK_MS);
					const seen = await counters(false);
					if (seen === null || seen > 0) {
						await run(nft, ['delete', 'table', 'inet', NFT_TABLE]);
						if (previous !== null) await deps.fs.writeFile(`${ETC_DIR}/fence.nft`, previous, 0o644);
						throw new FencedVmError(
							'fence_failed',
							seen === null
								? 'could not read the fence counters; the table was deleted'
								: `the fence matched ${seen} packets of this host with no VM running, so it would touch host traffic; the table was deleted`
						);
					}
					log('self-check passed: 0 packets matched in 45 s');
				} else {
					log(
						'fenced VMs are running, so the 45 s zero-traffic self-check is skipped (their own traffic counts)'
					);
				}
				const expected = await normalizedTable(nft);
				if (expected === null)
					throw new FencedVmError('fence_failed', 'the fence table is not loaded after applying it');
				await deps.fs.writeFile(`${ETC_DIR}/fence.expected`, `${expected}\n`, 0o600);
				await deps.fs.writeFile(`${LIB_DIR}/fence-watch.sh`, watchScript(nft), 0o755);
				await deps.fs.writeFile(`${LIB_DIR}/qmp-powerdown.mjs`, qmpPowerdownScript(), 0o644);
				await deps.fs.writeFile(`${UNIT_DIR}/${FENCE_UNIT}`, fenceUnit(nft), 0o644);
				await deps.fs.writeFile(`${UNIT_DIR}/${WATCH_UNIT}`, watchUnit(), 0o644);
				await deps.fs.mkdir(posix.dirname(NFTABLES_DROPIN), 0o755);
				await deps.fs.writeFile(NFTABLES_DROPIN, nftablesDropIn(nft), 0o644);
				await must('systemctl', ['daemon-reload']);
				await must('systemctl', ['enable', '--now', FENCE_UNIT]);
				await must('systemctl', ['enable', WATCH_UNIT]);
				await must('systemctl', ['restart', WATCH_UNIT]);
				log(`fence active: table inet ${NFT_TABLE}, ${FENCE_UNIT}, ${WATCH_UNIT}`);
			}
		},

		async verifyFence(s) {
			const findings: string[] = [];
			const nft = await deps.which('nft');
			if (!nft) return ['nft not found'];
			const live = await normalizedTable(nft);
			if (live === null) findings.push(`nftables table inet ${NFT_TABLE} is not loaded`);
			else {
				const uid = await vmUid();
				const selector = new RegExp(`meta skuid (?:"?${VM_USER}"?${uid ? `|${uid}` : ''}) jump vm_egress`);
				if (!selector.test(live)) findings.push('the output hook does not send the VM user to the fence chain');
				if (/skuid\s*!=/.test(live))
					findings.push('a negative skuid rule is present (it would drop host traffic)');
				const expected = await deps.fs.readFile(`${ETC_DIR}/fence.expected`);
				if (expected === null)
					findings.push(`${ETC_DIR}/fence.expected is missing (the fence was never applied by vm)`);
				else if (expected.replace(/\n+$/, '') !== live)
					findings.push('the live fence differs from the one applied');
			}
			for (const u of [FENCE_UNIT, WATCH_UNIT]) {
				const r = await run('systemctl', ['is-active', u]);
				if (r.stdout.trim() !== 'active') findings.push(`${u} is ${r.stdout.trim() || 'not active'}`);
			}
			const unit = await deps.fs.readFile(`${UNIT_DIR}/${vmUnitName(s.name)}`);
			if (unit !== null) {
				if (!/^IPAddressDeny=.*::\/0/m.test(unit))
					findings.push(`${vmUnitName(s.name)} has no IPAddressDeny= layer`);
				if (!/^User=ever-works-vm$/m.test(unit))
					findings.push(`${vmUnitName(s.name)} does not run as ${VM_USER}`);
				if (/hostfwd|guestfwd|smb=|virtfs|virtiofs|vsock|virtio-serial|9p/.test(unit))
					findings.push(`${vmUnitName(s.name)} shares or forwards something`);
			}
			return findings;
		},

		async resetDropRecord() {
			const nft = await deps.which('nft');
			if (nft) await run(nft, ['flush', 'set', 'inet', NFT_TABLE, 'probe_seen']);
		},

		async droppedTargets() {
			const nft = await deps.which('nft');
			if (!nft) return null;
			const r = await run(nft, ['-j', 'list', 'set', 'inet', NFT_TABLE, 'probe_seen']);
			return r.code === 0 ? parseProbeSeen(r.stdout) : null;
		},

		async prepareBaseImage(qcow2Path) {
			return qcow2Path;
		},

		async prepareDisk(s, baseImage) {
			const runDir = vmRuntimeDir(s);
			if (await deps.fs.exists(s.diskPath)) {
				throw new FencedVmError(
					'vm_exists',
					`${s.diskPath} exists already: nothing is ever overwritten (vm destroy ${s.name} first)`
				);
			}
			await deps.fs.mkdir(s.dir, 0o711);
			await deps.fs.mkdir(runDir, 0o700);
			await deps.fs.chown(runDir, VM_USER);
			await must(
				await tool('qemu-img'),
				['create', '-q', '-f', 'qcow2', '-F', 'qcow2', '-b', baseImage, s.diskPath, `${s.size.diskGb}G`],
				120_000
			);
			await deps.fs.chown(s.diskPath, VM_USER);
			const fw = await firmware();
			if (!fw) throw new FencedVmError('missing_tool', 'UEFI firmware (OVMF/AAVMF) not found');
			await deps.fs.copyFile(fw.vars, `${runDir}/efivars.fd`);
			await deps.fs.chown(`${runDir}/efivars.fd`, VM_USER);
		},

		async writeSeed(s, iso) {
			const p = `${s.dir}/seed.iso`;
			await deps.fs.writeFile(p, iso, 0o444);
		},

		async define(s) {
			const opts = await unitOptions(s, s.step !== 'done');
			await deps.fs.writeFile(`${UNIT_DIR}/${vmUnitName(s.name)}`, vmUnit(s, opts), 0o644);
			await must('systemctl', ['daemon-reload']);
		},

		async start(s) {
			await must('systemctl', ['start', vmUnitName(s.name)], 60_000);
		},

		async setAutostart(s, on) {
			await must('systemctl', [on ? 'enable' : 'disable', vmUnitName(s.name)]);
		},

		async stop(s, force) {
			if (force) await run('systemctl', ['kill', '--signal=SIGKILL', vmUnitName(s.name)]);
			await must('systemctl', ['stop', vmUnitName(s.name)], 150_000);
		},

		async status(s): Promise<VmRunState> {
			if (!(await deps.fs.exists(`${UNIT_DIR}/${vmUnitName(s.name)}`))) return 'missing';
			const r = await run('systemctl', ['is-active', vmUnitName(s.name)]);
			const st = r.stdout.trim();
			if (st === 'active' || st === 'activating' || st === 'reloading') return 'running';
			if (st === 'inactive' || st === 'failed' || st === 'deactivating') return 'stopped';
			return 'unknown';
		},

		serialPath: (s) => `${vmRuntimeDir(s)}/serial.sock`,

		async detachSeed(s) {
			const opts = await unitOptions(s, false);
			await deps.fs.writeFile(`${UNIT_DIR}/${vmUnitName(s.name)}`, vmUnit(s, opts), 0o644);
			await must('systemctl', ['daemon-reload']);
			await deps.fs.remove(`${s.dir}/seed.iso`).catch(() => undefined);
		},

		async destroy(s, others, log) {
			const unit = vmUnitName(s.name);
			await run('systemctl', ['disable', '--now', unit], 150_000);
			await deps.fs.remove(`${UNIT_DIR}/${unit}`);
			await deps.fs.remove(s.dir);
			log(`removed ${unit} and ${s.dir}`);
			if (others.length === 0) {
				await run('systemctl', ['disable', '--now', WATCH_UNIT]);
				await run('systemctl', ['disable', '--now', FENCE_UNIT]);
				const nft = await deps.which('nft');
				if (nft) await run(nft, ['delete', 'table', 'inet', NFT_TABLE]);
				for (const f of [
					`${UNIT_DIR}/${WATCH_UNIT}`,
					`${UNIT_DIR}/${FENCE_UNIT}`,
					NFTABLES_DROPIN,
					ETC_DIR,
					LIB_DIR
				]) {
					await deps.fs.remove(f);
				}
				await run('userdel', [VM_USER]);
				await deps.fs.removeEmptyDir(posix.dirname(NFTABLES_DROPIN));
				await deps.fs.removeEmptyDir(posix.dirname(s.dir));
				log(`last fenced VM gone: removed the fence (table, units, watchdog) and user ${VM_USER}`);
			}
			await run('systemctl', ['daemon-reload']);
		}
	};
}
