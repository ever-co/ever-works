import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import type { CommandRunner } from '../../capabilities';
import type { VmState } from '../state';
import { defaultVmRoot } from '../state';
import type { LinuxFs } from './linux-kvm';
import {
	FENCE_STAMP,
	MAC_ETC_DIR,
	MAC_LIB_DIR,
	MAC_VM_USER,
	PF_ANCHOR,
	macFirmwareCandidates,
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
			/^table <ewvm_deny> persist counters \{ .*10\.0\.0\.0\/8.*100\.64\.0\.0\/10.*85\.10\.198\.35\/32, 203\.0\.113\.7\/32 \}$/m
		);
		expect(pf).toContain('table <ewvm_self> persist counters { self }');
		const rules = pf.split('\n').filter((l) => /^(pass|block)/.test(l));
		expect(rules).toEqual([
			`pass out quick proto tcp from any to 192.168.1.40 port 8080 user ${MAC_VM_USER}`,
			`block drop out quick inet proto { tcp udp } from any to <ewvm_deny> user ${MAC_VM_USER}`,
			`block drop out quick inet proto { tcp udp } from any to <ewvm_self> user ${MAC_VM_USER}`,
			`block drop out quick inet6 proto { tcp udp } all user ${MAC_VM_USER}`
		]);
		// Every rule is scoped to the VM user: nothing else on this computer is touched. No separate probe rule: the
		// fence test's record is the real rules' table counters.
		expect(rules.every((r) => r.endsWith(`user ${MAC_VM_USER}`))).toBe(true);
		expect(pf).not.toContain('ewvm_probe');
	});

	it('the watchdog holds pf on, checks the anchor is evaluated and unchanged, freezes meanwhile, reloads on IPv4 changes', () => {
		const w = macWatchScript();
		expect(w).toContain(`A='${PF_ANCHOR}'`);
		expect(w).toContain(`S='${FENCE_STAMP}'`);
		expect(w).toContain('/usr/bin/pkill -STOP -u "$U"');
		expect(w).toContain('/usr/bin/pkill -CONT -u "$U"');
		expect(w).toContain('/sbin/pfctl -E');
		expect(w).not.toContain('/sbin/pfctl -e ');
		expect(w).toContain(`/usr/bin/grep -q '^anchor "com.apple/\\*"' || ok=0`);
		expect(w).toContain("/usr/bin/grep -q '(skip)' && ok=0");
		expect(w).toContain('[ "$live" != "$(/bin/cat "$E" 2>/dev/null)" ]');
		// IPv4 only: rotating IPv6 privacy addresses must not freeze the VMs.
		expect(w).toContain(`/usr/bin/awk '$1=="inet" {print $2}'`);
		expect(w.indexOf('/bin/rm -f "$S"')).toBeLessThan(w.indexOf('/usr/bin/pkill -STOP'));
		const ok = bashSyntaxOk(w);
		if (ok !== null) expect(ok).toBe(true);
	});

	it('the VM job starts QEMU only while the watchdog stamp is fresh (and not from the future)', () => {
		const v = macVmStartScript();
		expect(v).toContain(`S='${FENCE_STAMP}'`);
		expect(FENCE_STAMP).toBe('/var/run/ever-works-vm/fence-ok');
		expect(macWatchScript()).toContain("/bin/mkdir -m 755 '/var/run/ever-works-vm' || exit 1");
		expect(macWatchScript()).toContain(`[ "$(/usr/bin/stat -f %u '/var/run/ever-works-vm')" = 0 ] || exit 1`);
		expect(v).toContain('/usr/bin/stat -f %m "$S"');
		expect(v).toContain('if [ "$age" -ge 0 ] && [ "$age" -le 5 ]; then exec "$@"; fi');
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
		expect(p).toContain(
			'<key>ProgramArguments</key>\n\t<array>\n\t\t<string>/bin/bash</string>\n\t\t<string>/Library/Application Support/EverWorks/libexec/vm-start.sh</string>\n\t\t<string>/opt/homebrew/bin/qemu-system-aarch64</string>'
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

	it('keeps everything in root-owned folders on macOS (not /usr/local, which Homebrew hands to a user)', () => {
		expect(defaultVmRoot('darwin', {})).toBe('/Library/Application Support/EverWorks/VMs');
		expect(MAC_ETC_DIR.startsWith('/Library/Application Support/EverWorks/')).toBe(true);
		expect(MAC_LIB_DIR.startsWith('/Library/Application Support/EverWorks/')).toBe(true);
	});

	it('finds the firmware next to the QEMU it found first (MacPorts, Nix), then Homebrew', () => {
		const c = macFirmwareCandidates('arm64', '/opt/local/bin/qemu-system-aarch64');
		expect(c[0]).toEqual({
			code: '/opt/local/share/qemu/edk2-aarch64-code.fd',
			vars: '/opt/local/share/qemu/edk2-arm-vars.fd'
		});
		expect(c.map((f) => f.code)).toContain('/opt/homebrew/share/qemu/edk2-aarch64-code.fd');
		expect(macFirmwareCandidates('amd64', null)[0].code).toBe('/opt/homebrew/share/qemu/edk2-x86_64-code.fd');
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
			// The longest matching prefix answers (a specific path beats a whole command).
			const hit = Object.keys(answers)
				.filter((k) => line.startsWith(k))
				.sort((a, b) => b.length - a.length)[0];
			const a = hit ? answers[hit] : cmd === '/bin/sh' && args[0] === '-c' ? { stdout: `${args[3]}\n` } : {};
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

	it('the drop record is the REAL tables: each probe gets a /32 inside the table that covers it; uncovered is unproven', async () => {
		const A = PF_ANCHOR;
		const h = fakeHost({
			// 10.0.0.1 and 192.168.1.1 are in the deny ranges, 127.0.0.1 (the VM gateway seen from the host) is self,
			// 8.8.8.8 is in neither: it must never be "proven".
			[`/sbin/pfctl -a ${A} -t ewvm_deny -T test 10.0.0.1`]: { code: 0 },
			[`/sbin/pfctl -a ${A} -t ewvm_deny -T test 192.168.1.1`]: { code: 0 },
			[`/sbin/pfctl -a ${A} -t ewvm_deny -T test 127.0.0.1`]: { code: 1 },
			[`/sbin/pfctl -a ${A} -t ewvm_self -T test 127.0.0.1`]: { code: 0 },
			[`/sbin/pfctl -a ${A} -t ewvm_deny -T test 8.8.8.8`]: { code: 1 },
			[`/sbin/pfctl -a ${A} -t ewvm_self -T test 8.8.8.8`]: { code: 1 },
			[`/sbin/pfctl -a ${A} -t ewvm_deny -T show -v`]: {
				stdout: '   10.0.0.0/8\n\tOut/Block:   [ Packets: 9   Bytes: 1 ]\n   10.0.0.1\n\tOut/Block:   [ Packets: 1   Bytes: 1 ]\n   192.168.1.1\n\tOut/Block:   [ Packets: 0   Bytes: 0 ]\n'
			},
			[`/sbin/pfctl -a ${A} -t ewvm_self -T show -v`]: {
				stdout: '   127.0.0.1\n\tOut/Block:   [ Packets: 2   Bytes: 1 ]\n   8.8.8.8\n\tOut/Block:   [ Packets: 5   Bytes: 1 ]\n'
			}
		});
		await h.backend.resetDropRecord([
			'10.0.2.2:22',
			'10.0.0.1:80',
			'192.168.1.1:80',
			'8.8.8.8:53',
			'[2606:4700::1111]:443'
		]);
		expect(h.calls).toContain(`/sbin/pfctl -a ${A} -t ewvm_deny -T add 10.0.0.1/32`);
		expect(h.calls).toContain(`/sbin/pfctl -a ${A} -t ewvm_deny -T add 192.168.1.1/32`);
		expect(h.calls.some((c) => c.includes('-T add 127.0.0.1') || c.includes('-T add 8.8.8.8'))).toBe(false);
		expect(h.calls).toContain(`/sbin/pfctl -a ${A} -t ewvm_deny -T zero`);
		expect(h.calls).toContain(`/sbin/pfctl -a ${A} -t ewvm_self -T zero`);
		const dropped = await h.backend.droppedTargets();
		// 192.168.1.1 was covered but not dropped; 8.8.8.8 is covered by neither table, whatever a counter says.
		expect([...(dropped ?? [])].sort()).toEqual(['10.0.0.1:80', '127.0.0.1:22']);
	});

	it('start enables the job (a failed fence test disabled it), reloads a stale definition, then removes the seed', async () => {
		const h = fakeHost({
			'/bin/launchctl print system/works.ever.vm.studio-vm': { code: 0, stdout: '\tstate = not running\n' }
		});
		await h.backend.start({ ...state('arm64'), step: 'done' });
		const launch = h.calls.filter((c) => c.startsWith('/bin/launchctl'));
		expect(launch).toEqual([
			'/bin/launchctl enable system/works.ever.vm.studio-vm',
			'/bin/launchctl print system/works.ever.vm.studio-vm',
			'/bin/launchctl bootout system/works.ever.vm.studio-vm',
			'/bin/launchctl bootstrap system /Library/LaunchDaemons/works.ever.vm.studio-vm.plist'
		]);
		const running = fakeHost({
			'/bin/launchctl print system/works.ever.vm.studio-vm': { stdout: '\tstate = running\n' }
		});
		await running.backend.start(state('arm64'));
		expect(running.calls.some((c) => c.includes('bootstrap'))).toBe(false);
	});

	it('applyFence: syntax check, load, pf on, 45 s zero-packet check; a hit flushes the anchor and keeps the old file', async () => {
		const h = fakeHost({
			'/usr/bin/dscl . -read /Users/_everworksvm': { code: 0 },
			'/usr/bin/stat -f %u %Lp': { stdout: '0 755\n' },
			'/sbin/pfctl -s info': { stdout: 'Status: Enabled\n' },
			'/usr/bin/pgrep -u _everworksvm': { code: 1 },
			[`/sbin/pfctl -a ${PF_ANCHOR} -v -s rules`]: {
				stdout: 'block drop out quick inet proto tcp from any to <ewvm_deny> user = 451\n  [ Evaluations: 3  Packets: 2  Bytes: 1  States: 0 ]\n'
			}
		});
		h.files.set(`${MAC_ETC_DIR}/fence.pf`, 'OLD');
		await expect(h.backend.applyFence(state('arm64'), [], () => undefined)).rejects.toMatchObject({
			code: 'fence_failed'
		});
		const pf = h.calls.filter((c) => c.startsWith('/sbin/pfctl'));
		expect(pf.indexOf(`/sbin/pfctl -n -a ${PF_ANCHOR} -f ${MAC_ETC_DIR}/fence.pf.new`)).toBe(0);
		expect(pf).toContain(`/sbin/pfctl -a ${PF_ANCHOR} -f ${MAC_ETC_DIR}/fence.pf`);
		expect(pf).toContain('/sbin/pfctl -E');
		expect(pf).toContain(`/sbin/pfctl -a ${PF_ANCHOR} -F all`);
		expect(h.files.get(`${MAC_ETC_DIR}/fence.pf`)).toBe('OLD');
		expect(h.calls.some((c) => c.startsWith('/bin/launchctl bootstrap'))).toBe(false);
	});

	it('refuses folders root does not own alone, and picks the first free hidden-user id', async () => {
		const unsafe = fakeHost({
			'/usr/bin/stat -f %u %Lp /Library': { stdout: '501 775\n' },
			'/usr/bin/stat': { stdout: '0 755\n' }
		});
		await expect(unsafe.backend.prepareRoot('/Library/Application Support/EverWorks/VMs')).rejects.toMatchObject({
			code: 'unsafe_root'
		});
		const h = fakeHost({
			'/usr/bin/dscl . -read /Users/_everworksvm': { code: 56 },
			'/usr/bin/dscl . -list /Users UniqueID': { stdout: '_amavisd 83\n_x 450\nroot 0\n' },
			'/usr/bin/dscl . -list /Groups PrimaryGroupID': { stdout: '_y 451\n' },
			'/usr/bin/stat': { stdout: '0 755\n' },
			'/sbin/pfctl -s info': { stdout: 'Status: Enabled\n' },
			'/usr/bin/pgrep': { code: 0 }
		});
		await h.backend.applyFence(state('arm64'), [], () => undefined);
		expect(h.calls).toContain('/usr/bin/dscl . -create /Users/_everworksvm UniqueID 452');
		expect(h.calls).toContain('/usr/bin/dscl . -create /Users/_everworksvm Password *');
	});

	it('status follows launchd; a missing job is "missing"', async () => {
		const h = fakeHost({
			'/bin/launchctl print system/works.ever.vm.studio-vm': { stdout: '\tstate = running\n' }
		});
		expect(await h.backend.status(state('arm64'))).toBe('missing');
		h.files.set('/Library/LaunchDaemons/works.ever.vm.studio-vm.plist', 'x');
		expect(await h.backend.status(state('arm64'))).toBe('running');
	});

	it('verify flags pf off, a missing anchor, an anchor the main ruleset no longer evaluates, any skipped interface, a gap in the deny table, a missing watchdog', async () => {
		const h = fakeHost({
			'/sbin/pfctl -s info': { stdout: 'Status: Disabled\n' },
			[`/sbin/pfctl -a ${PF_ANCHOR} -s rules`]: { stdout: '' },
			'/sbin/pfctl -s rules': { stdout: 'scrub-anchor "com.apple/*" all fragment reassemble\n' },
			'/sbin/pfctl -s Interfaces -v': { stdout: 'lo0 (skip)\nutun3 (skip)\nen0\n' },
			[`/sbin/pfctl -a ${PF_ANCHOR} -t ewvm_deny -T show`]: { stdout: '   10.0.0.0/8\n' },
			'/bin/launchctl print system/works.ever.vm.fence': { code: 113 }
		});
		const f = (await h.backend.verifyFence(state('arm64'), [])).join('\n');
		expect(f).toContain('pf is switched off');
		expect(f).toContain('is not loaded');
		expect(f).toContain('no longer evaluates anchor "com.apple/*"');
		expect(f).toContain('pf skips lo0');
		expect(f).toContain('pf skips utun3');
		expect(f).toContain("the fence's deny table lacks 192.168.0.0/16");
		expect(f).not.toContain('lacks 10.0.0.0/8');
		expect(f).toContain('watchdog works.ever.vm.fence is not running');
	});

	it('an intact fence verifies clean (pfctl prints a single address without /32)', async () => {
		const deny = pfAnchor({ extraDeny4: [], llm: [] })
			.match(/<ewvm_deny> persist counters \{ (.*) \}/)![1]
			.split(', ')
			.map((r) => `   ${r.replace(/\/32$/, '')}`)
			.join('\n');
		const rules = 'block drop out quick inet proto tcp from any to <ewvm_deny> user = 451';
		const h = fakeHost({
			'/sbin/pfctl -s info': { stdout: 'Status: Enabled\n' },
			[`/sbin/pfctl -a ${PF_ANCHOR} -s rules`]: { stdout: `${rules}\n` },
			'/sbin/pfctl -s rules': { stdout: 'scrub-anchor "com.apple/*" all\nanchor "com.apple/*" all\n' },
			'/sbin/pfctl -s Interfaces -v': { stdout: 'lo0\nen0\n' },
			[`/sbin/pfctl -a ${PF_ANCHOR} -t ewvm_deny -T show`]: { stdout: `${deny}\n` },
			'/bin/launchctl print system/works.ever.vm.fence': { stdout: '\tstate = running\n' }
		});
		h.files.set(`${MAC_ETC_DIR}/fence.expected`, `${rules}\n`);
		expect(deny).toMatch(/^ {3}168\.63\.129\.16$/m);
		expect(await h.backend.verifyFence(state('arm64'), [])).toEqual([]);
	});

	it('applyFence stops the watchdog first and brings it back when it fails', async () => {
		const h = fakeHost({
			'/usr/bin/dscl . -read /Users/_everworksvm': { code: 0 },
			'/bin/sh -c': { stdout: '/Library/Application Support/EverWorks/fence\n' },
			'/usr/bin/stat': { stdout: '0 755\n' },
			'/sbin/pfctl -n': { code: 1 }
		});
		h.files.set('/Library/LaunchDaemons/works.ever.vm.fence.plist', 'old');
		h.files.set(FENCE_STAMP, '');
		await expect(h.backend.applyFence(state('arm64'), [], () => undefined)).rejects.toMatchObject({
			code: 'command_failed'
		});
		const launch = h.calls.filter((c) => c.startsWith('/bin/launchctl'));
		expect(launch[0]).toBe('/bin/launchctl bootout system/works.ever.vm.fence');
		expect(h.files.has(FENCE_STAMP)).toBe(false);
		expect(launch.at(-1)).toBe('/bin/launchctl bootstrap system /Library/LaunchDaemons/works.ever.vm.fence.plist');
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
