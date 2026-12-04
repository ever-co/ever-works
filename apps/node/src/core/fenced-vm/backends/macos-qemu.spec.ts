import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import type { CommandRunner } from '../../capabilities';
import type { VmState } from '../state';
import { defaultVmRoot } from '../state';
import type { LinuxFs } from './linux-kvm';
import {
	MAC_VM_USER,
	PF_ANCHOR,
	macQemuArgv,
	macVmPlist,
	macVmStartScript,
	macWatchPlist,
	macWatchScript,
	macosQemuBackend,
	normalizePfRules,
	parseIfconfig,
	parsePfTableBlocked,
	parseRouteDefault,
	parseScutilDns,
	pfAnchor,
	sumPfBlockPackets,
	xmlText
} from './macos-qemu';

const state = (arch: 'arm64' | 'amd64'): VmState => ({
	version: 1,
	name: 'studio-vm',
	backend: 'macos-qemu',
	arch,
	size: { cpus: 4, memoryMb: 8192, diskGb: 40 },
	dir: '/usr/local/var/ever-works-vm/studio-vm',
	diskPath: '/usr/local/var/ever-works-vm/studio-vm/vm/disk.qcow2',
	image: { url: 'u', sha512: 'a'.repeat(128) },
	network: { guestIp: null, prefix: null, gateway: '10.0.2.2', dns: ['1.1.1.1'], mac: '52:54:00:12:34:56' },
	llmGateway: null,
	publicEgress: '203.0.113.7',
	nodeName: 'studio-vm',
	apiUrl: 'https://api.ever.works',
	nodeVersion: '0.2.14',
	withCodex: true,
	step: 'seed',
	createdAt: 'x',
	updatedAt: 'x'
});

const fw = { code: '/opt/homebrew/share/qemu/edk2-aarch64-code.fd', vars: '/opt/homebrew/share/qemu/edk2-arm-vars.fd' };

/** bash -n where a bash exists (CI and dev machines); skipped otherwise. */
function bashSyntaxOk(script: string): boolean | null {
	const r = spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' });
	if (r.error) return null;
	return r.status === 0;
}

describe('macOS pf fence (FL-21 plan §5.3)', () => {
	it('drops the VM user to every FR-7 range, this computer, the egress and all IPv6; the LLM pass comes first', () => {
		const pf = pfAnchor({ extraDeny4: ['85.10.198.35', '203.0.113.7'], llm: [{ ip: '192.168.1.40', port: 8080 }] });
		expect(pf).toMatch(
			/^table <ewvm_deny> const \{ .*10\.0\.0\.0\/8.*100\.64\.0\.0\/10.*85\.10\.198\.35\/32, 203\.0\.113\.7\/32 \}$/m
		);
		expect(pf).toContain('table <ewvm_probe> persist counters');
		const rules = pf.split('\n').filter((l) => /^(pass|block)/.test(l));
		expect(rules).toEqual([
			`pass out quick proto tcp from any to 192.168.1.40 port 8080 user ${MAC_VM_USER}`,
			`block drop out quick proto { tcp udp } from any to <ewvm_probe> user ${MAC_VM_USER}`,
			`block drop out quick inet proto { tcp udp } from any to <ewvm_deny> user ${MAC_VM_USER}`,
			`block drop out quick inet proto { tcp udp } from any to self user ${MAC_VM_USER}`,
			`block drop out quick inet6 proto { tcp udp } all user ${MAC_VM_USER}`
		]);
		// Every rule is scoped to the VM user: nothing else on this computer is touched.
		expect(rules.every((r) => r.endsWith(`user ${MAC_VM_USER}`))).toBe(true);
	});

	it('the watchdog keeps pf on and the anchor loaded, freezes the VMs meanwhile, and reloads on address changes', () => {
		const w = macWatchScript();
		expect(w).toContain(`A='${PF_ANCHOR}'`);
		expect(w).toContain('/usr/bin/pkill -STOP -u "$U"');
		expect(w).toContain('/usr/bin/pkill -CONT -u "$U"');
		expect(w).toContain('/sbin/pfctl -e');
		expect(w).toContain('[ "$addrs" != "$last" ]');
		expect(w.indexOf('/bin/rm -f "$S"')).toBeLessThan(w.indexOf('/usr/bin/pkill -STOP'));
		expect(w).toContain("tr '\\n' ' '");
		const ok = bashSyntaxOk(w);
		if (ok !== null) expect(ok).toBe(true);
	});

	it('the VM job starts QEMU only while the watchdog stamp is fresh', () => {
		const v = macVmStartScript();
		expect(v).toContain('/usr/bin/stat -f %m "$S"');
		expect(v).toContain('if [ "$age" -le 10 ]; then exec "$@"; fi');
		expect(v).toContain('exit 78');
		const ok = bashSyntaxOk(v);
		if (ok !== null) expect(ok).toBe(true);
	});
});

describe('macOS QEMU and launchd', () => {
	it('arm64: virt with Apple hypervisor, UEFI, user-mode net without IPv6, no forwards or shares', () => {
		const a = macQemuArgv(state('arm64'), {
			qemuPath: '/opt/homebrew/bin/qemu-system-aarch64',
			firmware: fw,
			withSeed: true
		});
		const s = a.join(' ');
		expect(a[0]).toBe('/opt/homebrew/bin/qemu-system-aarch64');
		expect(s).toContain('-machine virt -accel hvf -cpu host -smp 4 -m 8192');
		expect(s).toContain(`if=pflash,format=raw,readonly=on,file=${fw.code}`);
		expect(s).toContain('-netdev user,id=n0,ipv6=off');
		expect(s).toContain('seed.iso,if=virtio,format=raw,readonly=on');
		expect(s).not.toMatch(/hostfwd|guestfwd|smb=|virtfs|9p|-sandbox/);
	});

	it('x86_64: q35 with Apple hypervisor; no seed once set up', () => {
		const s = macQemuArgv(state('amd64'), {
			qemuPath: '/usr/local/bin/qemu-system-x86_64',
			firmware: {
				code: '/usr/local/share/qemu/edk2-x86_64-code.fd',
				vars: '/usr/local/share/qemu/edk2-i386-vars.fd'
			},
			withSeed: false
		}).join(' ');
		expect(s).toContain('-machine q35 -accel hvf -cpu host');
		expect(s).not.toContain('seed.iso');
	});

	it('the VM job runs as the VM user, waits for the fence, restarts after a crash but not after a power-off', () => {
		const p = macVmPlist(state('arm64'), {
			qemuPath: '/opt/homebrew/bin/qemu-system-aarch64',
			firmware: fw,
			withSeed: false
		});
		expect(p).toContain('<string>works.ever.vm.studio-vm</string>');
		expect(p).toContain(`<key>UserName</key>\n\t<string>${MAC_VM_USER}</string>`);
		expect(p).toMatch(
			/<key>ProgramArguments<\/key>\n\t<array>\n\t\t<string>\/bin\/bash<\/string>\n\t\t<string>\/usr\/local\/libexec\/ever-works-vm\/vm-start\.sh<\/string>\n\t\t<string>\/opt\/homebrew\/bin\/qemu-system-aarch64<\/string>/
		);
		expect(p).toContain('<key>SuccessfulExit</key>\n\t\t<false/>');
		expect(p).not.toMatch(/<string>[^<]*[<>&"][^<]*<\/string>/);
		expect(xmlText('a<b>&"c')).toBe('a&lt;b&gt;&amp;&quot;c');
	});

	it('the watchdog job is root (no UserName) and always kept alive', () => {
		const p = macWatchPlist();
		expect(p).toContain('<string>works.ever.vm.fence</string>');
		expect(p).not.toContain('<key>UserName</key>');
		expect(p).toContain('<key>KeepAlive</key>\n\t<true/>');
	});

	it('defaults the VM root to /usr/local/var on macOS', () => {
		expect(defaultVmRoot('darwin', {})).toBe('/usr/local/var/ever-works-vm');
	});
});

describe('macOS parsers', () => {
	it('reads ifconfig, the default route and scutil', () => {
		expect(
			parseIfconfig(`lo0: flags=8049
	inet 127.0.0.1 netmask 0xff000000
	inet6 ::1 prefixlen 128
en0: flags=8863
	inet6 fe80::1c2:3%en0 prefixlen 64 secured scopeid 0x6
	inet 192.168.1.23 netmask 0xffffff00 broadcast 192.168.1.255
utun3: flags=8051
	inet 100.100.7.9 --> 100.100.7.9 netmask 0xffffffff`)
		).toEqual(['fe80::1c2:3', '192.168.1.23', '100.100.7.9']);
		expect(parseRouteDefault('   route to: default\ndestination: default\n    gateway: 192.168.1.1\n')).toEqual([
			'192.168.1.1'
		]);
		expect(parseScutilDns('resolver #1\n  nameserver[0] : 192.168.1.1\n  nameserver[1] : 1.1.1.1\n')).toEqual([
			'192.168.1.1',
			'1.1.1.1'
		]);
	});

	it('reads the per-address block counters of the probe table', () => {
		const out = `   10.0.0.1
	Cleared:     Thu Dec  4 14:00:00 2026
	In/Block:    [ Packets: 0                  Bytes: 0                  ]
	In/Pass:     [ Packets: 0                  Bytes: 0                  ]
	Out/Block:   [ Packets: 3                  Bytes: 180                ]
	Out/Pass:    [ Packets: 0                  Bytes: 0                  ]
   127.0.0.1
	Cleared:     Thu Dec  4 14:00:00 2026
	Out/Block:   [ Packets: 0                  Bytes: 0                  ]
`;
		expect([...parsePfTableBlocked(out)]).toEqual(['10.0.0.1']);
	});

	it('sums the block rules only, and normalises the rule listing', () => {
		const v = `pass out quick proto tcp from any to 192.168.1.40 port = 8080 user = 451
  [ Evaluations: 10        Packets: 7         Bytes: 900         States: 1     ]
block drop out quick inet proto tcp from any to <ewvm_deny> user = 451
  [ Evaluations: 10        Packets: 2         Bytes: 120         States: 0     ]
`;
		expect(sumPfBlockPackets(v)).toBe(2);
		expect(normalizePfRules(v)).toBe(
			'pass out quick proto tcp from any to 192.168.1.40 port = 8080 user = 451\nblock drop out quick inet proto tcp from any to <ewvm_deny> user = 451'
		);
	});
});

function fakeHost(answers: Record<string, { code?: number; stdout?: string }> = {}) {
	const calls: string[] = [];
	const files = new Map<string, string>();
	const runner: CommandRunner = {
		run: async (cmd, args) => {
			const line = [cmd, ...args].join(' ');
			calls.push(line);
			const hit = Object.keys(answers).find((k) => line.startsWith(k));
			const a = hit ? answers[hit] : {};
			return { code: a.code ?? 0, stdout: a.stdout ?? '', stderr: '' };
		}
	};
	const fs: LinuxFs = {
		readFile: async (p) => files.get(p) ?? null,
		writeFile: async (p, c) => void files.set(p, String(c)),
		mkdir: async () => undefined,
		chown: async () => undefined,
		exists: async (p) => files.has(p) || p.endsWith('.fd'),
		copyFile: async (a, b) => void files.set(b, files.get(a) ?? ''),
		remove: async (p) => void files.delete(p),
		freeBytes: async () => 200 * 1024 ** 3,
		removeEmptyDir: async () => undefined,
		canReadWrite: async () => true
	};
	const backend = macosQemuBackend({
		runner,
		fs,
		fetchFn: async () => new Response('ip=203.0.113.7\n'),
		sleep: async () => undefined,
		getuid: () => 0,
		arch: 'arm64',
		nodePath: '/usr/local/bin/node',
		env: {},
		which: async (c) => `/opt/homebrew/bin/${c}`
	});
	return { calls, files, backend };
}

describe('macosQemuBackend flows', () => {
	it('check: not root, and no Apple hypervisor, are both problems; with both, none', async () => {
		const check = (uid: number, hv: string) =>
			macosQemuBackend({
				runner: { run: async (c) => ({ code: 0, stdout: c === '/usr/sbin/sysctl' ? hv : '', stderr: '' }) },
				fs: { exists: async () => true, freeBytes: async () => null } as unknown as LinuxFs,
				fetchFn: async () => new Response(''),
				sleep: async () => undefined,
				getuid: () => uid,
				arch: 'arm64',
				nodePath: 'node',
				env: {},
				which: async (c) => `/opt/homebrew/bin/${c}`
			}).check({ root: '/usr/local/var/ever-works-vm', diskGb: 20 });
		expect((await check(501, '0\n')).problems.map((p) => p.code)).toEqual(['not_elevated', 'unsupported_host']);
		expect((await check(0, '1\n')).problems).toEqual([]);
	});

	it('the drop record: probe addresses go into the counters table (the VM gateway as loopback), proven per address', async () => {
		const h = fakeHost({
			[`/sbin/pfctl -a ${PF_ANCHOR} -t ewvm_probe -T show -v`]: {
				stdout: '   127.0.0.1\n\tOut/Block:   [ Packets: 2   Bytes: 1 ]\n   10.0.0.1\n\tOut/Block:   [ Packets: 1   Bytes: 1 ]\n   192.168.1.1\n\tOut/Block:   [ Packets: 0   Bytes: 0 ]\n'
			}
		});
		await h.backend.resetDropRecord(['10.0.2.2:22', '10.0.0.1:80', '192.168.1.1:80', '[2606:4700::1111]:443']);
		expect(h.calls).toContain(
			`/sbin/pfctl -a ${PF_ANCHOR} -t ewvm_probe -T replace 127.0.0.1 10.0.0.1 192.168.1.1`
		);
		expect(h.calls).toContain(`/sbin/pfctl -a ${PF_ANCHOR} -t ewvm_probe -T zero`);
		const dropped = await h.backend.droppedTargets();
		expect([...(dropped ?? [])].sort()).toEqual(['10.0.0.1:80', '127.0.0.1:22']);
	});

	it('status follows launchd; a missing job is "missing"', async () => {
		const h = fakeHost({
			'/bin/launchctl print system/works.ever.vm.studio-vm': { stdout: '\tstate = running\n' }
		});
		expect(await h.backend.status(state('arm64'))).toBe('missing');
		h.files.set('/Library/LaunchDaemons/works.ever.vm.studio-vm.plist', 'x');
		expect(await h.backend.status(state('arm64'))).toBe('running');
	});

	it('verify flags a stopped pf, a missing anchor, a skipped lo0 and a missing watchdog', async () => {
		const h = fakeHost({
			'/sbin/pfctl -s info': { stdout: 'Status: Disabled\n' },
			[`/sbin/pfctl -a ${PF_ANCHOR} -s rules`]: { stdout: '' },
			'/sbin/pfctl -s Interfaces -v': { stdout: 'lo0 (skip)\nen0\n' },
			'/bin/launchctl print system/works.ever.vm.fence': { code: 113 }
		});
		const f = await h.backend.verifyFence(state('arm64'), []);
		expect(f.join('\n')).toContain('pf is switched off');
		expect(f.join('\n')).toContain('is not loaded');
		expect(f.join('\n')).toContain('pf skips lo0');
		expect(f.join('\n')).toContain('watchdog works.ever.vm.fence is not running');
	});

	it('destroy removes the fence, the watchdog and the user only with the last VM', async () => {
		const a = fakeHost();
		await a.backend.destroy(state('arm64'), [{ ...state('arm64'), name: 'other' }], () => undefined);
		expect(a.calls.some((c) => c.includes('-F all'))).toBe(false);
		const b = fakeHost();
		await b.backend.destroy(state('arm64'), [], () => undefined);
		expect(b.calls).toContain(`/sbin/pfctl -a ${PF_ANCHOR} -F all`);
		expect(b.calls).toContain(`/usr/bin/dscl . -delete /Users/${MAC_VM_USER}`);
	});
});
