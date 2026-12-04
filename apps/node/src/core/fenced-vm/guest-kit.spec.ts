import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { metaData, networkConfig, randomQemuMac, userData, type GuestConfig } from './cloud-init';
import {
	agentScript,
	fenceTestScript,
	firstbootScript,
	guestEnv,
	guestKitFiles,
	guestNftables,
	internetChecks
} from './guest-kit';

const base: GuestConfig = {
	vmName: 'office-vm',
	nodeName: 'office-vm',
	apiUrl: 'https://api.ever.works',
	nodeVersion: '0.2.14',
	withCodex: true,
	arch: 'amd64',
	dns: ['1.1.1.1', '9.9.9.9'],
	llmGateway: null,
	hostname: 'office-vm',
	network: { guestIp: null, prefix: null, gateway: '10.0.2.2', dns: ['1.1.1.1', '9.9.9.9'], mac: '52:54:00:ab:cd:ef' }
};

function hasBash(): boolean {
	return spawnSync('bash', ['-c', 'true']).status === 0;
}

function bashParses(script: string, shell: 'bash' | 'sh' = 'bash'): void {
	const dir = mkdtempSync(join(tmpdir(), 'ewvm-'));
	try {
		const f = join(dir, 's');
		writeFileSync(f, script);
		const r = spawnSync(shell === 'sh' ? 'bash' : 'bash', shell === 'sh' ? ['--posix', '-n', f] : ['-n', f], {
			encoding: 'utf8'
		});
		expect(r.stderr).toBe('');
		expect(r.status).toBe(0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe('cloud-init documents (FL-21 FR-14, FR-16)', () => {
	it('creates no user, no SSH, no password, and masks the serial login first', () => {
		const ud = userData(base);
		expect(ud.startsWith('#cloud-config\n')).toBe(true);
		expect(ud).toMatch(/^users: \[\]$/m);
		expect(ud).toMatch(/^disable_root: true$/m);
		expect(ud).toMatch(/^ssh_pwauth: false$/m);
		expect(ud).not.toMatch(/ssh_authorized_keys|passwd|password:|chpasswd/);
		expect(ud).toContain('[systemctl, mask, --now, serial-getty@ttyS0.service]');
		expect(ud.indexOf('bootcmd:')).toBeLessThan(ud.indexOf('runcmd:'));
		expect(ud).toContain('[systemctl, start, --no-block, ever-works-vm-setup.service]');
	});

	it('carries the guest kit LF-only and as base64', () => {
		const ud = userData(base);
		expect(ud).not.toContain('\r');
		for (const f of guestKitFiles(base)) {
			expect(ud).toContain(`path: ${f.path}`);
			expect(ud).toContain(Buffer.from(f.content).toString('base64'));
			expect(f.content).not.toContain('\r');
		}
	});

	it('pins the NIC to eth0 by MAC; DHCP without its DNS on QEMU', () => {
		const n = networkConfig(base);
		expect(n).toContain('macaddress: "52:54:00:ab:cd:ef"');
		expect(n).toContain('set-name: eth0');
		expect(n).toContain('dhcp4: true');
		expect(n).toContain('use-dns: false');
		expect(n).toContain('addresses: [1.1.1.1, 9.9.9.9]');
	});

	it('uses a static address when one is given (Hyper-V)', () => {
		const n = networkConfig({
			network: { ...base.network, guestIp: '192.168.250.10', prefix: 24, gateway: '192.168.250.1' }
		});
		expect(n).toContain('dhcp4: false');
		expect(n).toContain('addresses: [192.168.250.10/24]');
		expect(n).toContain('via: 192.168.250.1');
	});

	it('names the instance uniquely', () => {
		expect(metaData(base, 'abcd1234')).toBe('instance-id: ewvm-office-vm-abcd1234\nlocal-hostname: office-vm\n');
	});

	it('makes locally administered QEMU MACs', () => {
		expect(randomQemuMac(Buffer.from([1, 2, 255]))).toBe('52:54:00:01:02:ff');
	});
});

describe('guest kit (FL-21 FR-11, FR-13, FR-17)', () => {
	it('settings hold no secret and refuse unsafe values', () => {
		const env = guestEnv(base);
		expect(env).toContain("NODE_NAME='office-vm'");
		expect(env).toContain("LLM=''");
		expect(env).not.toMatch(/TOKEN|CLAUDE_CODE_OAUTH/);
		expect(() => guestEnv({ ...base, nodeName: "x'; rm -rf /" })).toThrow();
	});

	it('internet checks follow the API host', () => {
		expect(internetChecks('https://api.example.test/api')).toEqual([
			'https://api.example.test/',
			'https://registry.npmjs.org/',
			'https://github.com/'
		]);
	});

	it('the guest firewall carries the LLM exception only when there is one', () => {
		expect(guestNftables(base)).not.toContain('elements =');
		const withLlm = guestNftables({ ...base, llmGateway: { ip: '192.168.1.69', port: 8000 } });
		expect(withLlm).toContain('elements = { 192.168.1.69 . 8000 }');
		expect(withLlm).toContain('ip daddr { 1.1.1.1, 9.9.9.9 } meta l4proto { tcp, udp } th dport 53 accept');
		const output = withLlm.slice(withLlm.indexOf('chain output'));
		expect(output.indexOf('@llm_gateway accept')).toBeLessThan(output.indexOf('10.0.0.0/8'));
	});

	it('setup: fence with the guest firewall off first, token only after both fence tests', () => {
		const s = firstbootScript();
		const off = s.indexOf('fence host-only');
		const fw = s.indexOf('step guest-firewall');
		const on = s.indexOf('fence guest-firewall');
		const tok = s.indexOf('await TOKEN NEED-TOKEN');
		expect(off).toBeGreaterThan(0);
		expect(off).toBeLessThan(fw);
		expect(fw).toBeLessThan(on);
		expect(on).toBeLessThan(tok);
		expect(s).toContain('stty raw -echo -ixon -ixoff');
		// A 077 umask made Node.js root-only, so the node user could not run it (EVERTECH3 2026-12-04).
		expect(s).toContain('umask 022');
		expect(s).not.toContain('umask 077');
		expect(s).toContain('FAIL enroll (try $try): ');
		expect(s.indexOf('stty raw -echo')).toBeLessThan(off);
		expect(s).not.toMatch(/set -x|echo "?\$tok|say "?\$tok/);
		expect(s).toContain('--token-file "$d/token"');
		expect(s).toContain('touch /etc/cloud/cloud-init.disabled');
		expect(s).toContain('EVER_WORKS_NODE_CLAUDE_PATH /opt/ever-works-vm/claude-not-signed-in');
	});

	it.runIf(hasBash())('every script parses', () => {
		bashParses(firstbootScript());
		bashParses(agentScript());
		bashParses(fenceTestScript(), 'sh');
	});

	it('the fence test reports connects, never judges them', () => {
		const s = fenceTestScript();
		expect(s).toContain("-w '%{time_connect}'");
		expect(s).toContain('FENCE-END unexpected=$bad');
	});
});
