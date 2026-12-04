import { posix } from 'node:path';
import type { FencedVmBackend, HostCheck, HostNetworkFacts, HostProblem, VmRunState } from '../backend';
import { randomQemuMac } from '../cloud-init';
import { FENCED_VM_DENY_V4, FencedVmError, ipv4ToNumber, isPublicIpv4 } from '../policy';
import type { VmArch, VmNetwork, VmState } from '../state';
import { qmpPowerdownScript, vmArchFor, type LinuxKvmDeps } from './linux-kvm';

/**
 * Fenced VM (FL-21, plan §5.3, P2) — the macOS backend: QEMU with Apple's hypervisor (`-accel hvf`), run by launchd as
 * the hidden user `_everworksvm` with user-mode networking, so every connection a guest makes is a socket of that
 * QEMU process. The host fence is a `pf` anchor, `com.apple/250.EverWorksVM`, which the stock `/etc/pf.conf`
 * evaluates (`anchor "com.apple/*"`): it drops that user's TCP and UDP to every FR-7 range, every address of this
 * computer (`self`), the host's public addresses and its public egress, and all IPv6; one optional pass rule is the
 * LLM gateway exception. `user` matches TCP and UDP sockets only: ICMP is a documented residual (spec §6).
 *
 * A root watchdog (launchd, every 2 s) holds pf on (`pfctl -E`), checks that the main ruleset still evaluates
 * `anchor "com.apple/*"`, that no interface is skipped and that the anchor is exactly the fence applied; it reloads the
 * anchor when this computer's IPv4 addresses change (`<ewvm_self>` is filled from `self` when the rules load), and
 * freezes the VMs (SIGSTOP) while anything is off. It touches a stamp in /var/run (cleared at boot) while all is well;
 * a VM job starts QEMU only while that stamp is fresh. Every file root acts on lives in root-owned folders (checked).
 *
 * Not yet proven end to end: no Mac was available (FL-21 T-08). The generated files and the flows are unit-tested.
 *
 * Layout: `<root>/<name>/` (root: state.json, seed.iso), `<root>/<name>/vm/` (the VM user: disk, UEFI variables,
 * serial + QMP sockets), as on Linux.
 */

export const MAC_VM_USER = '_everworksvm';
export const PF_ANCHOR = 'com.apple/250.EverWorksVM';
/** Root-owned on every Mac (Homebrew gives an admin user /usr/local on Intel Macs, so nothing of ours goes there). */
export const MAC_BASE = '/Library/Application Support/EverWorks';
export const MAC_ETC_DIR = `${MAC_BASE}/fence`;
export const MAC_LIB_DIR = `${MAC_BASE}/libexec`;
export const LAUNCHD_DIR = '/Library/LaunchDaemons';
export const WATCH_LABEL = 'works.ever.vm.fence';
/**
 * /var/run is cleared at boot, so a stamp from before a reboot can never start a VM before the fence is back. The stamp
 * sits in a root-only folder of its own (the daemon group may write /var/run itself).
 */
export const FENCE_STAMP_DIR = '/var/run/ever-works-vm';
export const FENCE_STAMP = `${FENCE_STAMP_DIR}/fence-ok`;
/** macOS limits a unix socket path to 104 bytes. */
const MAX_SOCKET_PATH = 103;
const QEMU_VM_GATEWAY = '10.0.2.2';
const SELF_CHECK_MS = 45_000;
/** Hidden system accounts live below 500; the fenced-VM user takes the first free id from here. */
const ID_RANGE = [450, 499] as const;

export function macVmLabel(name: string): string {
	return `works.ever.vm.${name}`;
}

export function macVmPlistPath(name: string): string {
	return `${LAUNCHD_DIR}/${macVmLabel(name)}.plist`;
}

export function macRuntimeDir(s: Pick<VmState, 'dir'>): string {
	return posix.join(s.dir, 'vm');
}

export interface MacFirmware {
	code: string;
	vars: string;
}

/** The firmware next to the QEMU that was found (`<prefix>/bin/qemu-*` → `<prefix>/share/qemu`), then Homebrew's. */
export function macFirmwareCandidates(arch: VmArch, qemuPath: string | null): MacFirmware[] {
	const near = qemuPath ? posix.join(posix.dirname(posix.dirname(qemuPath)), 'share', 'qemu') : null;
	const names =
		arch === 'arm64' ? ['edk2-aarch64-code.fd', 'edk2-arm-vars.fd'] : ['edk2-x86_64-code.fd', 'edk2-i386-vars.fd'];
	const fromNear = near ? [{ code: `${near}/${names[0]}`, vars: `${near}/${names[1]}` }] : [];
	return [...fromNear, ...MAC_FIRMWARE[arch].filter((f) => !fromNear.some((n) => n.code === f.code))];
}

/** Homebrew's QEMU ships the UEFI firmware (`brew install qemu`): Apple Silicon prefix first, then Intel. */
export const MAC_FIRMWARE: Record<VmArch, MacFirmware[]> = {
	arm64: ['/opt/homebrew/share/qemu', '/usr/local/share/qemu'].map((d) => ({
		code: `${d}/edk2-aarch64-code.fd`,
		vars: `${d}/edk2-arm-vars.fd`
	})),
	amd64: ['/opt/homebrew/share/qemu', '/usr/local/share/qemu'].map((d) => ({
		code: `${d}/edk2-x86_64-code.fd`,
		vars: `${d}/edk2-i386-vars.fd`
	}))
};

// ─── Generated host files (pure; unit-tested) ───────────────────────────────

export interface PfFenceOptions {
	/** Public IPv4 addresses of this host plus its public egress address (all denied as /32). */
	extraDeny4: readonly string[];
	llm: Array<{ ip: string; port: number }>;
}

export function pfAnchor(opts: PfFenceOptions): string {
	const deny = [...FENCED_VM_DENY_V4, ...[...new Set(opts.extraDeny4)].map((a) => `${a}/32`)];
	const u = `user ${MAC_VM_USER}`;
	const llm = opts.llm.map((l) => `pass out quick proto tcp from any to ${l.ip} port ${l.port} ${u}\n`).join('');
	return `# Ever Works fenced VM fence (FL-21; written by ever-works-node vm). Loaded as anchor ${PF_ANCHOR}, which the stock
# /etc/pf.conf evaluates. Every connection a fenced VM makes is a socket of QEMU running as ${MAC_VM_USER}
# (user-mode networking), so these rules decide what the guests reach: the internet only.
# "user" matches TCP and UDP sockets only. <ewvm_self> is every address of this computer when the rules load: the
# watchdog reloads them when the addresses change. Both tables keep counters: a fence test adds each probed
# address as a /32 inside the table that already covers it, so the REAL rule's counter is its drop record.
table <ewvm_deny> persist counters { ${deny.join(', ')} }
table <ewvm_self> persist counters { self }
${llm}block drop out quick inet proto { tcp udp } from any to <ewvm_deny> ${u}
block drop out quick inet proto { tcp udp } from any to <ewvm_self> ${u}
block drop out quick inet6 proto { tcp udp } all ${u}
`;
}

/** The watchdog (root, launchd `works.ever.vm.fence`). bash 3.2 (macOS's own), absolute paths only. */
export function macWatchScript(): string {
	return `#!/bin/bash
# Ever Works fenced VM fence watchdog (FL-21; written by ever-works-node vm). Runs as root under launchd.
# Every 2 s the fence must hold: pf on, the main ruleset evaluating anchor "com.apple/*", no interface skipped, and
# anchor ${PF_ANCHOR} exactly as applied. Else the fenced VMs are frozen (SIGSTOP) until it holds again. When this
# computer's IPv4 addresses change, the anchor is reloaded (<ewvm_self> is filled when the rules load). While all
# is well it touches ${FENCE_STAMP}: a VM job starts QEMU only then.
A='${PF_ANCHOR}'
F='${MAC_ETC_DIR}/fence.pf'
E='${MAC_ETC_DIR}/fence.expected'
S='${FENCE_STAMP}'
U='${MAC_VM_USER}'
last=''
frozen=0
# Hold a reference: another tool's "pfctl -X" then cannot switch pf off under the VMs.
/sbin/pfctl -E >/dev/null 2>&1
/bin/rm -rf '${FENCE_STAMP_DIR}'
# The folder must be the one created here, root's: anything else could write the stamp.
/bin/mkdir -m 755 '${FENCE_STAMP_DIR}' || exit 1
[ "$(/usr/bin/stat -f %u '${FENCE_STAMP_DIR}')" = 0 ] || exit 1
while :; do
  addrs=$(/sbin/ifconfig 2>/dev/null | /usr/bin/awk '$1=="inet" {print $2}' | /usr/bin/sort | /usr/bin/tr '\\n' ' ')
  ok=1
  /sbin/pfctl -s info 2>/dev/null | /usr/bin/grep -q '^Status: Enabled' || ok=0
  /sbin/pfctl -s rules 2>/dev/null | /usr/bin/grep -q '^anchor "com.apple/\\*"' || ok=0
  /sbin/pfctl -s Interfaces -v 2>/dev/null | /usr/bin/grep -q '(skip)' && ok=0
  live=$(/sbin/pfctl -a "$A" -s rules 2>/dev/null | /usr/bin/awk '/^[^ \\t]/ {$1=$1; print}')
  if [ -z "$live" ] || [ "$live" != "$(/bin/cat "$E" 2>/dev/null)" ]; then ok=0; fi
  if [ "$ok" = 0 ] || [ "$addrs" != "$last" ]; then
    /bin/rm -f "$S"
    /usr/bin/pkill -STOP -u "$U" 2>/dev/null
    frozen=1
    /sbin/pfctl -s info 2>/dev/null | /usr/bin/grep -q '^Status: Enabled' || /sbin/pfctl -E >/dev/null 2>&1
    if /sbin/pfctl -a "$A" -f "$F" >/dev/null 2>&1; then last=$addrs; fi
  else
    if [ "$frozen" = 1 ]; then
      /usr/bin/pkill -CONT -u "$U" 2>/dev/null
      frozen=0
    fi
    /usr/bin/touch "$S"
  fi
  /bin/sleep 2
done
`;
}

/** The VM job's first step (as the VM user): QEMU starts only while the watchdog's stamp is fresh. */
export function macVmStartScript(): string {
	return `#!/bin/bash
# Ever Works fenced VM job (FL-21; written by ever-works-node vm). Runs as ${MAC_VM_USER} under launchd and
# starts QEMU (the arguments) only while the host fence is in place: the watchdog's stamp (rewritten every 2 s)
# is 0-5 s old.
S='${FENCE_STAMP}'
i=0
while [ "$i" -lt 15 ]; do
  if [ -f "$S" ]; then
    age=$(( $(/bin/date +%s) - $(/usr/bin/stat -f %m "$S") ))
    if [ "$age" -ge 0 ] && [ "$age" -le 5 ]; then exec "$@"; fi
  fi
  i=$((i + 1))
  /bin/sleep 2
done
echo "the host fence is not in place (no fresh $S): QEMU not started" >&2
exit 78
`;
}

/** XML text (plist strings). */
export function xmlText(s: string): string {
	return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export interface MacQemuOptions {
	qemuPath: string;
	firmware: MacFirmware;
	withSeed: boolean;
}

export function macQemuArgv(s: VmState, opts: MacQemuOptions): string[] {
	const run = macRuntimeDir(s);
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
		arm ? 'virt' : 'q35',
		'-accel',
		'hvf',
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
		`unix:${run}/qmp.sock,server=on,wait=off`
	);
	return args;
}

function plist(entries: string): string {
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${entries}</dict>
</plist>
`;
}

const strings = (xs: string[]) => xs.map((x) => `\t\t<string>${xmlText(x)}</string>\n`).join('');

/** launchd job of one VM: as the VM user, QEMU in the foreground, restarted after a crash but not after a power-off. */
export function macVmPlist(s: VmState, opts: MacQemuOptions): string {
	const run = macRuntimeDir(s);
	return plist(`\t<key>Label</key>
\t<string>${xmlText(macVmLabel(s.name))}</string>
\t<key>UserName</key>
\t<string>${MAC_VM_USER}</string>
\t<key>GroupName</key>
\t<string>${MAC_VM_USER}</string>
\t<key>ProgramArguments</key>
\t<array>
${strings(['/bin/bash', `${MAC_LIB_DIR}/vm-start.sh`, ...macQemuArgv(s, opts)])}\t</array>
\t<key>WorkingDirectory</key>
\t<string>${xmlText(run)}</string>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>KeepAlive</key>
\t<dict>
\t\t<key>SuccessfulExit</key>
\t\t<false/>
\t</dict>
\t<key>ThrottleInterval</key>
\t<integer>10</integer>
\t<key>ExitTimeOut</key>
\t<integer>130</integer>
\t<key>ProcessType</key>
\t<string>Background</string>
\t<key>Umask</key>
\t<integer>63</integer>
\t<key>StandardErrorPath</key>
\t<string>${xmlText(run)}/qemu.log</string>
`);
}

/** launchd job of the watchdog (root, always running). */
export function macWatchPlist(): string {
	return plist(`\t<key>Label</key>
\t<string>${WATCH_LABEL}</string>
\t<key>ProgramArguments</key>
\t<array>
${strings(['/bin/bash', `${MAC_LIB_DIR}/fence-watch.sh`])}\t</array>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>KeepAlive</key>
\t<true/>
\t<key>ProcessType</key>
\t<string>Interactive</string>
`);
}

// ─── Host facts and pf output (parsers, pure) ───────────────────────────────

/** `ifconfig` → every inet / inet6 address (scope stripped), loopback excluded. */
export function parseIfconfig(text: string): string[] {
	const out: string[] = [];
	for (const m of text.matchAll(/^\s+inet6?\s+(\S+)/gm)) {
		const a = m[1].replace(/%.*$/, '');
		if (a.startsWith('127.') || a === '::1') continue;
		out.push(a);
	}
	return [...new Set(out)];
}

/** `route -n get default` → the gateway. */
export function parseRouteDefault(text: string): string[] {
	const g = /^\s*gateway:\s*(\S+)/m.exec(text)?.[1];
	return g ? [g] : [];
}

/** `scutil --dns` → the resolvers. */
export function parseScutilDns(text: string): string[] {
	return [...new Set([...text.matchAll(/nameserver\[\d+\]\s*:\s*(\S+)/g)].map((m) => m[1]))];
}

/** `pfctl -t ewvm_probe -T show -v` → the addresses whose Out/Block counter is above zero. */
export function parsePfTableBlocked(text: string): Set<string> {
	const out = new Set<string>();
	let current: string | null = null;
	for (const line of text.split(/\r?\n/)) {
		const addr = /^\s*!?\s*([0-9a-fA-F.:]+(?:\/\d+)?)\s*$/.exec(line);
		if (addr) {
			current = addr[1].replace(/\/(32|128)$/, '');
			continue;
		}
		const blocked = /Out\/Block:\s*\[\s*Packets:\s*(\d+)/.exec(line);
		if (blocked && current && Number(blocked[1]) > 0) out.add(current);
	}
	return out;
}

/** `pfctl -a … -v -s rules` → packets matched by the block rules. */
export function sumPfBlockPackets(text: string): number {
	let total = 0;
	let isBlock = false;
	for (const line of text.split(/\r?\n/)) {
		if (/^\S/.test(line)) isBlock = line.startsWith('block');
		const m = /Packets:\s*(\d+)/.exec(line);
		if (m && isBlock) total += Number(m[1]);
	}
	return total;
}

/** pf rules as listed, whitespace-normalised and counter lines dropped (the "expected" fence). */
export function normalizePfRules(text: string): string {
	return text
		.split(/\r?\n/)
		.filter((l) => /^\S/.test(l))
		.map((l) => l.replace(/\s+/g, ' ').trim())
		.filter(Boolean)
		.join('\n');
}

// ─── The backend ────────────────────────────────────────────────────────────

export type MacQemuDeps = LinuxKvmDeps;

export function macosQemuBackend(deps: MacQemuDeps): FencedVmBackend {
	const archOrNull = vmArchFor(deps.arch);
	const arch: VmArch = archOrNull ?? 'arm64';
	const qemuName = arch === 'arm64' ? 'qemu-system-aarch64' : 'qemu-system-x86_64';
	/** The targets of the running fence test, the host-side address each is dropped at, and the table that drops it. */
	let probe: Array<{ target: string; hostIp: string; port: string; table: 'ewvm_deny' | 'ewvm_self' | null }> = [];

	const run = (cmd: string, args: string[], timeoutMs = 30_000) =>
		deps.runner.run(cmd, args, { timeoutMs, closeStdin: true });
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
		if (!p) throw new FencedVmError('missing_tool', `${name} not found on PATH (brew install qemu)`);
		return p;
	};
	const firmware = async (): Promise<MacFirmware | null> => {
		for (const f of macFirmwareCandidates(arch, await deps.which(qemuName)))
			if ((await deps.fs.exists(f.code)) && (await deps.fs.exists(f.vars))) return f;
		return null;
	};
	/** Root acts on what is in `path`: it and every folder above it must be root's, writable by no one else. */
	const assertRootOwned = async (path: string) => {
		// The real folder, not a link to it (macOS /var is itself a link to /private/var).
		const real = await run('/bin/sh', ['-c', 'cd -P -- "$1" && pwd -P', 'sh', path]);
		const resolved = real.stdout.trim();
		if (real.code !== 0 || !resolved.startsWith('/'))
			throw new FencedVmError('unsafe_root', `cannot resolve ${path}`);
		for (let p = resolved; ; p = posix.dirname(p)) {
			const r = await run('/usr/bin/stat', ['-f', '%u %Lp', p]);
			const m = /^(\d+) ([0-7]+)/.exec(r.stdout.trim());
			if (r.code !== 0 || !m) throw new FencedVmError('unsafe_root', `cannot check who owns ${p}`);
			if (m[1] !== '0' || (parseInt(m[2], 8) & 0o022) !== 0)
				throw new FencedVmError(
					'unsafe_root',
					`${p} is not root's alone (owner uid ${m[1]}, mode ${m[2]}): a fenced VM's files cannot live under it`
				);
			if (p === '/') return;
		}
	};
	const pfTables = ['ewvm_deny', 'ewvm_self'] as const;
	const extraDeny4 = async (publicEgress: string | null): Promise<string[]> => {
		const own = (await hostNetwork()).addresses.filter((a) => isPublicIpv4(a));
		return [...new Set([...own, ...(publicEgress && ipv4ToNumber(publicEgress) !== null ? [publicEgress] : [])])];
	};
	const qemuOptions = async (withSeed: boolean): Promise<MacQemuOptions> => {
		const fw = await firmware();
		if (!fw) throw new FencedVmError('missing_tool', 'UEFI firmware not found (brew install qemu)');
		return { qemuPath: await tool(qemuName), firmware: fw, withSeed };
	};
	const anyVmRunning = async () => (await run('/usr/bin/pgrep', ['-u', MAC_VM_USER])).code === 0;
	const liveRules = async (): Promise<string | null> => {
		const r = await run('/sbin/pfctl', ['-a', PF_ANCHOR, '-s', 'rules']);
		return r.code === 0 ? normalizePfRules(r.stdout) : null;
	};

	async function hostNetwork(): Promise<HostNetworkFacts> {
		const ifc = await run('/sbin/ifconfig', []);
		const route = await run('/sbin/route', ['-n', 'get', 'default']);
		const dns = await run('/usr/sbin/scutil', ['--dns']);
		return {
			addresses: ifc.code === 0 ? parseIfconfig(ifc.stdout) : [],
			gateways: route.code === 0 ? parseRouteDefault(route.stdout) : [],
			dns: dns.code === 0 ? parseScutilDns(dns.stdout) : []
		};
	}

	async function ensureUser(log: (line: string) => void): Promise<void> {
		if ((await run('/usr/bin/dscl', ['.', '-read', `/Users/${MAC_VM_USER}`])).code === 0) return;
		const taken = new Set<number>();
		for (const [path, key] of [
			['/Users', 'UniqueID'],
			['/Groups', 'PrimaryGroupID']
		] as const) {
			const r = await must('/usr/bin/dscl', ['.', '-list', path, key]);
			for (const m of r.matchAll(/\s(\d+)\s*$/gm)) taken.add(Number(m[1]));
		}
		let id = ID_RANGE[0];
		while (taken.has(id) && id <= ID_RANGE[1]) id += 1;
		if (id > ID_RANGE[1])
			throw new FencedVmError('command_failed', `no free system user id in ${ID_RANGE.join('-')}`);
		const g = `/Groups/${MAC_VM_USER}`;
		const u = `/Users/${MAC_VM_USER}`;
		for (const args of [
			[g],
			[g, 'PrimaryGroupID', String(id)],
			[g, 'RealName', 'Ever Works fenced VMs'],
			[u],
			[u, 'UniqueID', String(id)],
			[u, 'PrimaryGroupID', String(id)],
			[u, 'UserShell', '/usr/bin/false'],
			[u, 'NFSHomeDirectory', '/var/empty'],
			[u, 'RealName', 'Ever Works fenced VMs'],
			[u, 'IsHidden', '1'],
			[u, 'Password', '*']
		])
			await must('/usr/bin/dscl', ['.', '-create', ...args]);
		log(`created hidden system user ${MAC_VM_USER} (uid ${id})`);
	}

	return {
		id: 'macos-qemu',
		arch,

		async prepareRoot(root) {
			await deps.fs.mkdir(root, 0o711);
			await assertRootOwned(root);
		},

		diskPathFor: (dir) => posix.join(dir, 'vm', 'disk.qcow2'),

		async check({ root, diskGb }): Promise<HostCheck> {
			const problems: HostProblem[] = [];
			const facts: string[] = [];
			if (deps.getuid() !== 0) {
				problems.push({
					code: 'not_elevated',
					message: 'vm commands change the host: run them as root',
					fix: 'sudo ever-works-node vm …'
				});
			}
			if (!archOrNull) problems.push({ code: 'unsupported_host', message: `unsupported CPU ${deps.arch}` });
			const hv = await run('/usr/sbin/sysctl', ['-n', 'kern.hv_support']);
			if (hv.stdout.trim() !== '1')
				problems.push({
					code: 'unsupported_host',
					message: "Apple's hypervisor is not available on this Mac (kern.hv_support is not 1)"
				});
			for (const t of [qemuName, 'qemu-img']) {
				const p = await deps.which(t);
				if (!p) problems.push({ code: 'missing_tool', message: `${t} not found`, fix: 'brew install qemu' });
				else facts.push(`${t}: ${p}`);
			}
			const fw = await firmware();
			if (!fw)
				problems.push({ code: 'missing_tool', message: 'UEFI firmware not found', fix: 'brew install qemu' });
			else facts.push(`UEFI firmware: ${fw.code}`);
			const free = await deps.fs.freeBytes(root);
			const needGb = diskGb > 0 ? diskGb + 5 : 0;
			if (free !== null) {
				const freeGb = Math.floor(free / 1024 ** 3);
				facts.push(`free under ${root}: ${freeGb} GB`);
				if (needGb > 0 && freeGb < needGb)
					problems.push({
						code: 'unsupported_host',
						message: `only ${freeGb} GB free under ${root}; the VM needs ${needGb} GB (disk cap + 5 GB)`,
						fix: 'free space or pass --dir on another volume'
					});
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
				`hidden system user ${MAC_VM_USER} (no login, no home)`,
				`pf anchor ${PF_ANCHOR} (evaluated by the stock /etc/pf.conf; pf switched on): ${MAC_VM_USER}'s TCP and UDP to every address of this computer, ${FENCED_VM_DENY_V4.join(', ')}, the host's public addresses, its public egress address${s.publicEgress ? ` (${s.publicEgress})` : ''} and all IPv6 is dropped${s.llmGateway ? `, after allowing TCP ${s.llmGateway.ip}:${s.llmGateway.port} (the LLM gateway exception)` : ''}`,
				'self-check: with no fenced VM running, the anchor must count 0 packets for 45 s, else it is flushed and nothing else happens',
				`${LAUNCHD_DIR}/${WATCH_LABEL}.plist: a root watchdog keeps pf on and the anchor loaded, reloads it when this computer's addresses change, and freezes the VMs while the fence is missing`,
				`${macVmPlistPath(s.name)}: QEMU with Apple's hypervisor as ${MAC_VM_USER}, ${s.size.cpus} vCPU, ${s.size.memoryMb} MB, UEFI, user-mode networking without IPv6 or forwards; starts only while the fence is in place, and with the host`,
				`${s.dir}/ (root): state.json, seed.iso; ${macRuntimeDir(s)}/ (${MAC_VM_USER}): ${s.size.diskGb} GB qcow2 disk (grows as used), UEFI variables, serial + QMP sockets`
			];
		},

		async applyFence(s, others, log) {
			// The watchdog would reload the OLD anchor every 2 s (and reset the self-check's counters) while this runs.
			const watchPlist = `${LAUNCHD_DIR}/${WATCH_LABEL}.plist`;
			await run('/bin/launchctl', ['bootout', `system/${WATCH_LABEL}`]);
			// No VM may start on the stamp of the watchdog just stopped while the anchor is being replaced.
			await deps.fs.remove(FENCE_STAMP).catch(() => undefined);
			let done = false;
			try {
				await applyFenceInner();
				done = true;
			} finally {
				// Never leave running VMs without the watchdog: on any failure, bring the previous one back.
				if (!done && (await deps.fs.exists(watchPlist)))
					await run('/bin/launchctl', ['bootstrap', 'system', watchPlist]);
			}
			async function applyFenceInner(): Promise<void> {
				await ensureUser(log);
				await deps.fs.mkdir(MAC_ETC_DIR, 0o755);
				await deps.fs.mkdir(MAC_LIB_DIR, 0o755);
				await assertRootOwned(MAC_ETC_DIR);
				await assertRootOwned(MAC_LIB_DIR);
				const llmByKey = new Map<string, { ip: string; port: number }>();
				for (const v of [...others, s])
					if (v.llmGateway) llmByKey.set(`${v.llmGateway.ip}:${v.llmGateway.port}`, v.llmGateway);
				const deny = await extraDeny4(s.publicEgress);
				for (const o of others)
					if (o.publicEgress && ipv4ToNumber(o.publicEgress) !== null) deny.push(o.publicEgress);
				const text = pfAnchor({ extraDeny4: deny, llm: [...llmByKey.values()] });
				const tmp = `${MAC_ETC_DIR}/fence.pf.new`;
				await deps.fs.writeFile(tmp, text, 0o644);
				await must('/sbin/pfctl', ['-n', '-a', PF_ANCHOR, '-f', tmp]);
				const previous = await deps.fs.readFile(`${MAC_ETC_DIR}/fence.pf`);
				await deps.fs.copyFile(tmp, `${MAC_ETC_DIR}/fence.pf`);
				await deps.fs.remove(tmp);
				await must('/sbin/pfctl', ['-a', PF_ANCHOR, '-f', `${MAC_ETC_DIR}/fence.pf`]);
				await run('/sbin/pfctl', ['-E']); // takes a reference; the watchdog holds its own
				const info = await run('/sbin/pfctl', ['-s', 'info']);
				if (!/^Status: Enabled/m.test(info.stdout))
					throw new FencedVmError(
						'fence_failed',
						'pf could not be switched on, so the fence would not apply'
					);
				if (!(await anyVmRunning())) {
					log(
						'fence loaded; checking for 45 s that it matches no traffic of this computer (no VM is running)'
					);
					await deps.sleep(SELF_CHECK_MS);
					const r = await run('/sbin/pfctl', ['-a', PF_ANCHOR, '-v', '-s', 'rules']);
					const seen = r.code === 0 ? sumPfBlockPackets(r.stdout) : null;
					if (seen === null || seen > 0) {
						await run('/sbin/pfctl', ['-a', PF_ANCHOR, '-F', 'all']);
						if (previous !== null) await deps.fs.writeFile(`${MAC_ETC_DIR}/fence.pf`, previous, 0o644);
						throw new FencedVmError(
							'fence_failed',
							seen === null
								? 'could not read the fence counters; the anchor was flushed'
								: `the fence matched ${seen} packets of this computer with no VM running; the anchor was flushed`
						);
					}
					log('self-check passed: 0 packets matched in 45 s');
				} else {
					log(
						'fenced VMs are running, so the 45 s zero-traffic self-check is skipped (their own traffic counts)'
					);
				}
				const expected = await liveRules();
				if (expected === null)
					throw new FencedVmError('fence_failed', 'the anchor is not loaded after applying it');
				await deps.fs.writeFile(`${MAC_ETC_DIR}/fence.expected`, `${expected}\n`, 0o600);
				await deps.fs.writeFile(`${MAC_LIB_DIR}/fence-watch.sh`, macWatchScript(), 0o755);
				await deps.fs.writeFile(`${MAC_LIB_DIR}/vm-start.sh`, macVmStartScript(), 0o755);
				await deps.fs.writeFile(`${MAC_LIB_DIR}/qmp-powerdown.mjs`, qmpPowerdownScript(), 0o644);
				await deps.fs.writeFile(watchPlist, macWatchPlist(), 0o644);
				await must('/bin/launchctl', ['enable', `system/${WATCH_LABEL}`]);
				await must('/bin/launchctl', ['bootstrap', 'system', watchPlist]);
				log(`fence active: pf anchor ${PF_ANCHOR}, watchdog ${WATCH_LABEL}`);
			}
		},

		async verifyFence(s) {
			const findings: string[] = [];
			const info = await run('/sbin/pfctl', ['-s', 'info']);
			if (!/^Status: Enabled/m.test(info.stdout)) findings.push('pf is switched off');
			const live = await liveRules();
			if (live === null || live === '') findings.push(`pf anchor ${PF_ANCHOR} is not loaded`);
			else {
				const expected = await deps.fs.readFile(`${MAC_ETC_DIR}/fence.expected`);
				if (expected === null)
					findings.push(`${MAC_ETC_DIR}/fence.expected is missing (the fence was never applied by vm)`);
				else if (expected.replace(/\n+$/, '') !== live)
					findings.push('the live fence differs from the one applied');
			}
			const main = await run('/sbin/pfctl', ['-s', 'rules']);
			if (!/^anchor "com\.apple\/\*"/m.test(main.stdout))
				findings.push(
					'the main pf ruleset no longer evaluates anchor "com.apple/*", so the fence is never applied'
				);
			const ifs = await run('/sbin/pfctl', ['-s', 'Interfaces', '-v']);
			for (const m of ifs.stdout.matchAll(/^(\S+)\s.*\(skip\)/gm))
				findings.push(`pf skips ${m[1]}, so the fence does not apply to traffic on it`);
			const table = await run('/sbin/pfctl', ['-a', PF_ANCHOR, '-t', 'ewvm_deny', '-T', 'show']);
			// pfctl prints a single address without its /32: compare both sides without it.
			const bare = (x: string) => x.trim().replace(/\/32$/, '');
			const have = new Set(table.stdout.split(/\r?\n/).map(bare).filter(Boolean));
			for (const r of FENCED_VM_DENY_V4)
				if (!have.has(bare(r))) findings.push(`the fence's deny table lacks ${r}`);
			const watch = await run('/bin/launchctl', ['print', `system/${WATCH_LABEL}`]);
			if (watch.code !== 0 || !/state = running/.test(watch.stdout))
				findings.push(`the watchdog ${WATCH_LABEL} is not running`);
			const job = await deps.fs.readFile(macVmPlistPath(s.name));
			if (job !== null) {
				if (!job.includes(`<key>UserName</key>\n\t<string>${MAC_VM_USER}</string>`))
					findings.push(`${macVmLabel(s.name)} does not run as ${MAC_VM_USER}`);
				if (/hostfwd|guestfwd|smb=|virtfs|virtiofs|vsock|virtio-serial|9p/.test(job))
					findings.push(`${macVmLabel(s.name)} shares or forwards something`);
				if (!job.includes(`${MAC_LIB_DIR}/vm-start.sh`))
					findings.push(`${macVmLabel(s.name)} does not wait for the fence before starting QEMU`);
			}
			return findings;
		},

		async resetDropRecord(targets) {
			// Each probed address becomes a /32 inside the table that already covers it (the more specific entry takes
			// the counts), so a drop is recorded by the real rule. pf keeps no per-port record: the proof is per address.
			// An address neither table covers gets no record, so its probe cannot be proven and the test fails.
			// Through the VM gateway (10.0.2.2) QEMU connects to this computer's loopback.
			probe = [];
			for (const t of targets ?? []) {
				if (t.startsWith('[') || t.startsWith('+')) continue;
				const i = t.lastIndexOf(':');
				const ip = t.slice(0, i);
				const hostIp = ip === QEMU_VM_GATEWAY ? '127.0.0.1' : ip;
				let table: (typeof pfTables)[number] | null = null;
				for (const name of pfTables) {
					if ((await run('/sbin/pfctl', ['-a', PF_ANCHOR, '-t', name, '-T', 'test', hostIp])).code === 0) {
						table = name;
						break;
					}
				}
				if (table === 'ewvm_deny')
					await must('/sbin/pfctl', ['-a', PF_ANCHOR, '-t', table, '-T', 'add', `${hostIp}/32`]);
				probe.push({ target: t, hostIp, port: t.slice(i + 1), table });
			}
			for (const name of pfTables) await run('/sbin/pfctl', ['-a', PF_ANCHOR, '-t', name, '-T', 'zero']);
		},

		async droppedTargets() {
			const blocked = new Set<string>();
			for (const name of pfTables) {
				const r = await run('/sbin/pfctl', ['-a', PF_ANCHOR, '-t', name, '-T', 'show', '-v']);
				if (r.code !== 0) return null;
				for (const a of parsePfTableBlocked(r.stdout)) blocked.add(`${name} ${a}`);
			}
			// The CLI looks a gateway target up as 127.0.0.1:<port> (QEMU's view), every other as itself.
			return new Set(
				probe
					.filter((p) => p.table !== null && blocked.has(`${p.table} ${p.hostIp}`))
					.map((p) => (p.hostIp === '127.0.0.1' ? `127.0.0.1:${p.port}` : p.target))
			);
		},

		async prepareBaseImage(qcow2Path) {
			return qcow2Path;
		},

		async prepareDisk(s, baseImage) {
			const runDir = macRuntimeDir(s);
			if (await deps.fs.exists(s.diskPath))
				throw new FencedVmError(
					'vm_exists',
					`${s.diskPath} exists already: nothing is ever overwritten (vm destroy ${s.name} first)`
				);
			await deps.fs.mkdir(s.dir, 0o711);
			await deps.fs.mkdir(runDir, 0o700);
			await deps.fs.chown(runDir, MAC_VM_USER);
			await must(
				await tool('qemu-img'),
				['create', '-q', '-f', 'qcow2', '-F', 'qcow2', '-b', baseImage, s.diskPath, `${s.size.diskGb}G`],
				120_000
			);
			await deps.fs.chown(s.diskPath, MAC_VM_USER);
			const fw = await firmware();
			if (!fw) throw new FencedVmError('missing_tool', 'UEFI firmware not found (brew install qemu)');
			await deps.fs.copyFile(fw.vars, `${runDir}/efivars.fd`);
			await deps.fs.chown(`${runDir}/efivars.fd`, MAC_VM_USER);
		},

		async writeSeed(s, iso) {
			await deps.fs.writeFile(`${s.dir}/seed.iso`, iso, 0o444);
		},

		async define(s) {
			if (`${macRuntimeDir(s)}/serial.sock`.length > MAX_SOCKET_PATH)
				throw new FencedVmError(
					'bad_name',
					`${macRuntimeDir(s)} is too long for the VM's sockets on macOS (104 bytes): use a shorter --dir or name`
				);
			await deps.fs.writeFile(macVmPlistPath(s.name), macVmPlist(s, await qemuOptions(s.step !== 'done')), 0o644);
			await must('/usr/bin/plutil', ['-lint', macVmPlistPath(s.name)]);
		},

		async start(s) {
			const label = `system/${macVmLabel(s.name)}`;
			// A failed fence test disabled the job; a start (which follows a proven fence) enables it again.
			await must('/bin/launchctl', ['enable', label]);
			const loaded = await run('/bin/launchctl', ['print', label]);
			if (loaded.code === 0 && /state = running/.test(loaded.stdout)) return;
			// Loaded but not running: launchd still holds the definition it loaded, so load the current one.
			if (loaded.code === 0) await run('/bin/launchctl', ['bootout', label], 150_000);
			await must('/bin/launchctl', ['bootstrap', 'system', macVmPlistPath(s.name)], 60_000);
			// The seed stays until a definition without it is loaded (a crash restart reuses the loaded one).
			if (s.step === 'done') await deps.fs.remove(`${s.dir}/seed.iso`).catch(() => undefined);
		},

		async setAutostart(s, on) {
			await must('/bin/launchctl', [on ? 'enable' : 'disable', `system/${macVmLabel(s.name)}`]);
		},

		async stop(s, force) {
			const label = `system/${macVmLabel(s.name)}`;
			if (!force) {
				const uid = (await run('/usr/bin/id', ['-u', MAC_VM_USER])).stdout.trim();
				await run(
					deps.nodePath,
					[`${MAC_LIB_DIR}/qmp-powerdown.mjs`, `${macRuntimeDir(s)}/qmp.sock`, '120', ...(uid ? [uid] : [])],
					150_000
				);
			}
			// Unloading the job ends QEMU if it is still there (SIGTERM, then SIGKILL after ExitTimeOut).
			await run('/bin/launchctl', ['bootout', label], 150_000);
		},

		async status(s): Promise<VmRunState> {
			if (!(await deps.fs.exists(macVmPlistPath(s.name)))) return 'missing';
			const r = await run('/bin/launchctl', ['print', `system/${macVmLabel(s.name)}`]);
			if (r.code !== 0) return 'stopped';
			return /state = running/.test(r.stdout) ? 'running' : 'stopped';
		},

		serialPath: (s) => `${macRuntimeDir(s)}/serial.sock`,

		async detachSeed(s) {
			// The next start loads this definition and then removes seed.iso; until then a crash restart still needs it.
			await deps.fs.writeFile(macVmPlistPath(s.name), macVmPlist(s, await qemuOptions(false)), 0o644);
		},

		async destroy(s, others, log) {
			await run('/bin/launchctl', ['bootout', `system/${macVmLabel(s.name)}`], 150_000);
			await deps.fs.remove(macVmPlistPath(s.name));
			await deps.fs.remove(s.dir);
			log(`removed ${macVmLabel(s.name)} and ${s.dir}`);
			if (others.length === 0) {
				await run('/bin/launchctl', ['bootout', `system/${WATCH_LABEL}`]);
				await deps.fs.remove(`${LAUNCHD_DIR}/${WATCH_LABEL}.plist`);
				await run('/sbin/pfctl', ['-a', PF_ANCHOR, '-F', 'all']);
				for (const d of [MAC_ETC_DIR, MAC_LIB_DIR]) await deps.fs.remove(d);
				await run('/usr/bin/dscl', ['.', '-delete', `/Users/${MAC_VM_USER}`]);
				await run('/usr/bin/dscl', ['.', '-delete', `/Groups/${MAC_VM_USER}`]);
				await deps.fs.removeEmptyDir(posix.dirname(s.dir));
				log(`last fenced VM gone: removed the fence (pf anchor, watchdog) and user ${MAC_VM_USER}`);
			}
		}
	};
}
