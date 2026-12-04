import { describe, expect, it } from 'vitest';
import type { VmState } from '../state';
import {
	fenceNft,
	installHint,
	ipAddressDeny,
	linuxKvmBackend,
	nftablesDropIn,
	parseDefaultGateways,
	parseIpAddrJson,
	qemuArgv,
	sumDropCounters,
	systemdQuote,
	vmUnit,
	watchScript,
	type LinuxFs,
	type LinuxKvmDeps
} from './linux-kvm';

const state: VmState = {
	version: 1,
	name: 'office-vm',
	backend: 'linux-kvm',
	arch: 'amd64',
	size: { cpus: 2, memoryMb: 4096, diskGb: 20 },
	dir: '/var/lib/ever-works-vm/office-vm',
	diskPath: '/var/lib/ever-works-vm/office-vm/vm/disk.qcow2',
	image: { url: 'u', sha512: 'a'.repeat(128) },
	network: { guestIp: null, prefix: null, gateway: '10.0.2.2', dns: ['1.1.1.1'], mac: '52:54:00:01:02:03' },
	llmGateway: null,
	publicEgress: '203.0.113.7',
	nodeName: 'office-vm',
	apiUrl: 'https://api.ever.works',
	nodeVersion: '0.2.14',
	withCodex: true,
	step: 'seed',
	createdAt: 'now',
	updatedAt: 'now'
};
const fw = { code: '/usr/share/OVMF/OVMF_CODE_4M.fd', vars: '/usr/share/OVMF/OVMF_VARS_4M.fd' };
const unitOpts = {
	qemuPath: '/usr/bin/qemu-system-x86_64',
	nftPath: '/usr/sbin/nft',
	nodePath: '/usr/bin/node',
	firmware: fw,
	extraDeny4: ['85.10.198.35', '203.0.113.7'],
	withSeed: true
};

describe('the Linux fence (FL-21 plan §5.2)', () => {
	const nft = fenceNft({ extraDeny4: ['85.10.198.35'], llm: [] });

	it('selects ONLY the VM user, with a positive match and a jump', () => {
		expect(nft).toContain('meta skuid "ever-works-vm" jump vm_egress');
		const rules = nft.split('\n').filter((l) => !l.trim().startsWith('#'));
		expect(rules.join('\n')).not.toMatch(/skuid\s*!=/);
		const output = nft.slice(nft.indexOf('chain output'), nft.indexOf('chain vm_egress'));
		expect(output).not.toMatch(/\bdrop\b/);
	});

	it('drops every address of the host, every FR-7 range, the host public address and all IPv6, with counters', () => {
		const chain = nft.slice(nft.indexOf('chain vm_egress'));
		expect(chain).toContain('fib daddr type local counter drop');
		// Every TCP drop is recorded per target, so the fence test can prove each blocked probe.
		expect(chain).toContain(
			'meta l4proto tcp fib daddr type local add @probe_seen { ip daddr . tcp dport } counter drop'
		);
		expect(chain).toContain(
			'meta l4proto tcp ip daddr @deny4 add @probe_seen { ip daddr . tcp dport } counter drop'
		);
		// No established-flow shortcut: a connection opened in a gap must not survive the fence's return.
		expect(chain).not.toContain('ct state');
		expect(chain).toContain('meta nfproto ipv6 counter drop');
		expect(chain).toContain('ip daddr @deny4 counter drop');
		expect(nft).toContain('100.64.0.0/10');
		expect(nft).toContain('85.10.198.35/32');
		expect(nft).toMatch(/table inet ever_works_vm\ndelete table inet ever_works_vm\n/);
	});

	it('allows the LLM gateway (TCP, one port) before any drop, only when asked', () => {
		expect(nft).not.toContain('elements = { 192.168');
		const withLlm = fenceNft({ extraDeny4: [], llm: [{ ip: '192.168.1.69', port: 8000 }] });
		expect(withLlm).toContain('elements = { 192.168.1.69 . 8000 }');
		const chain = withLlm.slice(withLlm.indexOf('chain vm_egress'));
		expect(chain.indexOf('@llm counter accept')).toBeLessThan(chain.indexOf('drop'));
		expect(chain).toContain('meta l4proto tcp ip daddr . tcp dport @llm');
	});

	it('the IP filter layer denies the same ranges, the host addresses and all IPv6', () => {
		const deny = ipAddressDeny(['85.10.198.35']);
		expect(deny.startsWith('localhost link-local multicast ')).toBe(true);
		expect(deny).toContain('10.0.0.0/8');
		expect(deny).toContain('85.10.198.35/32');
		expect(deny.endsWith('::/0')).toBe(true);
	});

	it('re-loads after the nftables service and watches the content', () => {
		expect(nftablesDropIn('/usr/sbin/nft')).toContain(
			'ExecStartPost=-/usr/sbin/nft -f /etc/ever-works-vm/fence.nft'
		);
		const w = watchScript('/usr/sbin/nft');
		expect(w).toContain('sleep 2');
		expect(w).toContain('systemctl freeze');
		expect(w.indexOf('systemctl freeze')).toBeLessThan(w.indexOf('-f "$E/fence.nft"'));
		expect(w).toContain('stay frozen');
	});

	it('sums only the drop counters', () => {
		const json = JSON.stringify({
			nftables: [
				{ metainfo: {} },
				{ rule: { expr: [{ match: {} }, { counter: { packets: 5, bytes: 1 } }, { accept: null }] } },
				{ rule: { expr: [{ match: {} }, { counter: { packets: 7, bytes: 1 } }, { drop: null }] } },
				{ rule: { expr: [{ counter: { packets: 3, bytes: 1 } }, { drop: null }] } }
			]
		});
		expect(sumDropCounters(json)).toBe(10);
		expect(sumDropCounters(json, false)).toBe(15);
		expect(sumDropCounters('not json')).toBeNull();
	});
});

describe('the VM unit and QEMU command line', () => {
	it('shares nothing and forwards nothing; UEFI; no IPv6', () => {
		const argv = qemuArgv(state, unitOpts).join(' ');
		for (const bad of [
			'hostfwd',
			'guestfwd',
			'smb',
			'9p',
			'virtfs',
			'virtiofs',
			'vhost-vsock',
			'vsock',
			'virtio-serial'
		]) {
			expect(argv).not.toContain(bad);
		}
		expect(argv).toContain('user,id=n0,ipv6=off');
		expect(argv).toContain('-no-user-config');
		expect(argv).toContain(`if=pflash,format=raw,readonly=on,file=${fw.code}`);
		expect(argv).toContain('if=pflash,format=raw,file=/var/lib/ever-works-vm/office-vm/vm/efivars.fd');
		expect(argv).toContain('mac=52:54:00:01:02:03');
		expect(argv).toContain('seed.iso');
		expect(qemuArgv(state, { ...unitOpts, withSeed: false }).join(' ')).not.toContain('seed.iso');
		expect(argv).toContain('-sandbox on,obsolete=deny');
		expect(qemuArgv({ ...state, arch: 'arm64' }, unitOpts).join(' ')).toContain('virt,accel=kvm');
	});

	it('runs as the VM user, fails closed without the fence, stops gracefully, is capped and hardened', () => {
		const u = vmUnit(state, unitOpts);
		expect(u).toContain('User=ever-works-vm');
		expect(u).toContain('BindsTo=ever-works-vm-fence.service');
		expect(u).toContain('ExecStartPre=+/usr/sbin/nft list chain inet ever_works_vm vm_egress');
		expect(u).toMatch(/^ExecStop=\+"\/usr\/bin\/node" "\/usr\/local\/lib\/ever-works-vm\/qmp-powerdown.mjs"/m);
		expect(u).toContain('TimeoutStopSec=130');
		expect(u).toContain('KillMode=mixed');
		expect(u).toContain('CPUQuota=200%');
		expect(u).toContain('MemoryMax=4608M');
		expect(u).toContain('ReadWritePaths=/var/lib/ever-works-vm/office-vm/vm');
		expect(u).toContain('DeviceAllow=/dev/kvm rw');
		expect(u).toMatch(/^IPAddressDeny=localhost link-local multicast .*203\.0\.113\.7\/32 ::\/0$/m);
		expect(u).not.toContain('IPAddressAllow');
		expect(vmUnit({ ...state, llmGateway: { ip: '192.168.1.69', port: 8000 } }, unitOpts)).toContain(
			'IPAddressAllow=192.168.1.69/32'
		);
		expect(vmUnit({ ...state, dir: '/home/me/vms/office-vm' }, unitOpts)).toContain('ProtectHome=read-only');
	});

	it('quotes every argument for systemd (spaces, %, $)', () => {
		expect(systemdQuote('/srv/my vms/a%b$c"d')).toBe('"/srv/my vms/a%%b$$c\\"d"');
		expect(() => systemdQuote('a\nb')).toThrow();
	});
});

describe('host facts and hints', () => {
	it('parses ip -j output', () => {
		const addr = JSON.stringify([
			{ ifname: 'lo', addr_info: [{ local: '127.0.0.1' }] },
			{ ifname: 'eth0', addr_info: [{ local: '85.10.198.35' }, { local: '2a01:4f8::1' }] }
		]);
		expect(parseIpAddrJson(addr)).toEqual(['85.10.198.35', '2a01:4f8::1']);
		expect(parseDefaultGateways(JSON.stringify([{ dst: 'default', gateway: '85.10.198.1' }]))).toEqual([
			'85.10.198.1'
		]);
	});

	it('names the install command for the distribution', () => {
		expect(installHint('ID=ubuntu\nID_LIKE=debian\n', 'amd64')).toContain(
			'apt-get install qemu-system-x86 qemu-utils ovmf nftables'
		);
		expect(installHint('ID="fedora"\n', 'amd64')).toContain('dnf install');
		expect(installHint('ID=arch\n', 'arm64')).toContain('pacman -S');
	});
});

// ─── Flows with a fake host ────────────────────────────────────────────────

function fakeHost(
	opts: { counters?: number[]; activeVms?: boolean; uid?: number; failCheck?: boolean; watchEnabled?: boolean } = {}
) {
	const files = new Map<string, string>();
	const calls: string[] = [];
	const counters = [...(opts.counters ?? [0])];
	const fs: LinuxFs = {
		readFile: async (p) => files.get(p) ?? null,
		writeFile: async (p, c) => {
			files.set(p, String(c));
		},
		mkdir: async () => undefined,
		chown: async () => undefined,
		exists: async (p) => files.has(p) || p.startsWith('/usr/share/OVMF/') || p === '/dev/kvm',
		copyFile: async (a, b) => {
			files.set(b, files.get(a) ?? '');
		},
		remove: async (p) => {
			for (const k of [...files.keys()]) if (k === p || k.startsWith(`${p}/`)) files.delete(k);
		},
		removeEmptyDir: async () => undefined,
		freeBytes: async () => 100 * 1024 ** 3,
		canReadWrite: async () => true
	};
	const deps: LinuxKvmDeps = {
		runner: {
			run: async (cmd, args) => {
				const line = `${cmd} ${args.join(' ')}`;
				calls.push(line);
				if (cmd === 'id') return { code: 1, stdout: '', stderr: 'no such user' };
				if (opts.failCheck && args[0] === '-c') return { code: 1, stdout: '', stderr: 'syntax error' };
				if (line.includes('is-enabled')) {
					return { code: 0, stdout: opts.watchEnabled ? 'enabled\n' : 'disabled\n', stderr: '' };
				}
				if (line.includes('list-units'))
					return {
						code: 0,
						stdout: opts.activeVms ? 'ewvm-a.service loaded active running x\n' : '',
						stderr: ''
					};
				if (line.includes('-j list chain')) {
					const n = counters.length > 1 ? (counters.shift() ?? 0) : counters[0];
					return {
						code: 0,
						stdout: JSON.stringify({
							nftables: [{ rule: { expr: [{ counter: { packets: n } }, { drop: null }] } }]
						}),
						stderr: ''
					};
				}
				if (line.includes('list table'))
					return {
						code: 0,
						stdout: 'table inet ever_works_vm {\n meta skuid "ever-works-vm" jump vm_egress\n counter packets 0 bytes 0 drop\n}\n',
						stderr: ''
					};
				if (cmd === 'ip') return { code: 0, stdout: '[]', stderr: '' };
				if (line.includes('is-active')) return { code: 0, stdout: 'active\n', stderr: '' };
				return { code: 0, stdout: '', stderr: '' };
			}
		},
		fs,
		fetchFn: async () => new Response('fl=1\nip=203.0.113.7\nts=1\n'),
		sleep: async () => undefined,
		getuid: () => opts.uid ?? 0,
		arch: 'x64',
		nodePath: '/usr/bin/node',
		env: {},
		which: async (c) => `/usr/bin/${c}`
	};
	return { backend: linuxKvmBackend(deps), files, calls };
}

describe('linuxKvmBackend flows', () => {
	it('check: refuses without root and names the fix', async () => {
		const { backend } = fakeHost({ uid: 1000 });
		const r = await backend.check({ root: '/var/lib/ever-works-vm', diskGb: 20 });
		expect(r.ok).toBe(false);
		expect(r.problems[0].code).toBe('not_elevated');
	});

	it('applyFence: user, table, 45 s zero-traffic self-check, units, watchdog', async () => {
		const { backend, files, calls } = fakeHost();
		const log: string[] = [];
		await backend.applyFence(state, [], (l) => log.push(l));
		expect(calls.some((c) => c.startsWith('useradd --system'))).toBe(true);
		expect(calls).toContain('/usr/bin/nft -c -f /etc/ever-works-vm/fence.nft.new');
		expect(calls).toContain('/usr/bin/nft -f /etc/ever-works-vm/fence.nft');
		expect(log.join('\n')).toContain('self-check passed');
		expect(files.get('/etc/ever-works-vm/fence.nft')).toContain('203.0.113.7/32');
		expect(files.has('/etc/systemd/system/ever-works-vm-fence-watch.service')).toBe(true);
		expect(files.has('/etc/systemd/system/nftables.service.d/ever-works-vm.conf')).toBe(true);
		expect(calls).toContain('systemctl enable --now ever-works-vm-fence.service');
	});

	it('applyFence: a table that matches host traffic is deleted at once and nothing else happens', async () => {
		const { backend, calls, files } = fakeHost({ counters: [12] });
		await expect(backend.applyFence(state, [], () => undefined)).rejects.toMatchObject({ code: 'fence_failed' });
		expect(calls).toContain('/usr/bin/nft delete table inet ever_works_vm');
		expect(files.has('/etc/systemd/system/ever-works-vm-fence.service')).toBe(false);
	});

	it('applyFence: skips the self-check while fenced VMs run (their traffic counts)', async () => {
		const { backend } = fakeHost({ counters: [99], activeVms: true });
		const log: string[] = [];
		await backend.applyFence(state, [], (l) => log.push(l));
		expect(log.join('\n')).toContain('self-check is skipped');
	});

	it('a failed apply never leaves running VMs without the watchdog', async () => {
		const { backend, calls } = fakeHost({ failCheck: true, watchEnabled: true });
		await expect(backend.applyFence(state, [], () => undefined)).rejects.toMatchObject({ code: 'command_failed' });
		expect(calls.indexOf('systemctl stop ever-works-vm-fence-watch.service')).toBeLessThan(
			calls.indexOf('systemctl restart ever-works-vm-fence-watch.service')
		);
		expect(calls).toContain('systemctl restart ever-works-vm-fence-watch.service');
	});

	it('writes one LLM exception element per gateway, even when several VMs share it', async () => {
		const { backend, files } = fakeHost();
		const llm = { ip: '192.168.1.69', port: 8000 };
		await backend.applyFence(
			{ ...state, llmGateway: llm },
			[{ ...state, name: 'b', llmGateway: llm }],
			() => undefined
		);
		expect(files.get('/etc/ever-works-vm/fence.nft')?.match(/192\.168\.1\.69 \. 8000/g)).toHaveLength(1);
	});

	it('destroy keeps the shared fence while another VM exists, removes it with the last', async () => {
		const a = fakeHost();
		await a.backend.destroy(state, [{ ...state, name: 'other' }], () => undefined);
		expect(a.calls.some((c) => c.includes('delete table'))).toBe(false);
		expect(a.calls.some((c) => c.startsWith('userdel'))).toBe(false);
		const b = fakeHost();
		await b.backend.destroy(state, [], () => undefined);
		expect(b.calls).toContain('/usr/bin/nft delete table inet ever_works_vm');
		expect(b.calls).toContain('userdel ever-works-vm');
	});

	it('prepareDisk never overwrites an existing disk', async () => {
		const { backend, files } = fakeHost();
		files.set(state.diskPath, 'x');
		await expect(backend.prepareDisk(state, '/img.qcow2')).rejects.toMatchObject({ code: 'vm_exists' });
	});

	it('publicEgress reads the address the internet sees', async () => {
		expect(await fakeHost().backend.publicEgress()).toBe('203.0.113.7');
	});
});
