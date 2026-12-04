import { describe, expect, it } from 'vitest';
import type { VmState } from '../state';
import {
	defineParams,
	DEFAULT_SUBNET,
	hypervBackend,
	hypervDenyList,
	hypervPipe,
	randomHypervMac,
	subnetParts,
	type HypervDeps,
	type HypervFs
} from './hyperv';
import { hypervScript, INTEGRATION_SERVICES_OFF, isAscii } from './hyperv-ps';

const state: VmState = {
	version: 1,
	name: 'office-vm',
	backend: 'hyperv',
	arch: 'amd64',
	size: { cpus: 2, memoryMb: 4096, diskGb: 20 },
	dir: 'C:\\ProgramData\\EverWorks\\VMs\\office-vm',
	diskPath: 'C:\\ProgramData\\EverWorks\\VMs\\office-vm\\vm\\disk.vhdx',
	image: { url: 'u', sha512: 'a'.repeat(128) },
	network: {
		guestIp: '192.168.250.10',
		prefix: 24,
		gateway: '192.168.250.1',
		dns: ['1.1.1.1'],
		mac: '00:15:5d:01:02:03'
	},
	llmGateway: null,
	publicEgress: '203.0.113.7',
	nodeName: 'office-vm',
	apiUrl: 'https://api.ever.works',
	nodeVersion: '0.2.14',
	withCodex: true,
	step: 'seed',
	createdAt: 'x',
	updatedAt: 'x'
};

describe('Hyper-V script (FL-21 plan §5.1, NFR-5)', () => {
	const ps = hypervScript();

	it('is ASCII-only PowerShell that takes its values from a JSON file', () => {
		expect(isAscii(ps)).toBe(true);
		expect(ps).toContain('[System.IO.File]::ReadAllText($ParamsFile) | ConvertFrom-Json');
		expect(ps).not.toMatch(/\$\{/);
		expect(ps).not.toContain('`');
	});

	it('detects Windows Home by EditionID, never by the localized caption', () => {
		expect(ps).toContain("Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion'");
		expect(ps).toContain('.EditionID');
		expect(ps).not.toContain('Caption');
	});

	it('builds a Gen2 VM with Secure Boot (Microsoft UEFI CA), checkpoints off, shut down (never save) on host stop', () => {
		expect(ps).toContain('New-VM -Name $P.name -Generation 2');
		expect(ps).toContain('-SecureBootTemplate MicrosoftUEFICertificateAuthority');
		expect(ps).toContain('-CheckpointType Disabled -AutomaticCheckpointsEnabled $false');
		expect(ps).toContain('-AutomaticStartAction Nothing -AutomaticStopAction ShutDown');
		expect(ps).toContain('Set-VMComPort -VMName $P.name -Number 1 -Path $P.pipe');
		expect(ps).toContain('-DhcpGuard On -RouterGuard On -MacAddressSpoofing Off');
	});

	it('switches off Guest Service Interface, Key-Value Pair Exchange and VSS by GUID', () => {
		for (const guid of Object.keys(INTEGRATION_SERVICES_OFF)) expect(ps).toContain(`'${guid}'`);
		expect(ps).toContain('Disable-VMIntegrationService');
	});

	it('denies every range both ways, allows the gateway /32 for ARP, and drops every IP packet to it (weight 10)', () => {
		const define = ps.slice(ps.indexOf('function Op-Define'), ps.indexOf('function Op-Verify'));
		expect(define).toContain(
			'Add-VMNetworkAdapterAcl -VMName $P.name -RemoteIPAddress $cidr -Direction Both -Action Deny'
		);
		expect(define).toContain(
			'Add-VMNetworkAdapterAcl -VMName $P.name -RemoteIPAddress $P.gateway -Direction Both -Action Allow'
		);
		expect(define).toContain("Set-ExtAcl $P.name 10 'Deny' $P.gateway $null $null");
		// A refused deny fails the whole define: fail closed, never a partial fence.
		expect(define).toContain('throw ("port ACL deny refused: "');
	});

	it('opens the LLM gateway in the proven order: deny IP (11), allow TCP port (20), THEN the /32', () => {
		const define = ps.slice(ps.indexOf('if ($P.llmIp) {'), ps.indexOf('$log += ("switch port ACLs'));
		const d11 = define.indexOf("Set-ExtAcl $P.name 11 'Deny' $P.llmIp");
		const a20 = define.indexOf("Set-ExtAcl $P.name 20 'Allow' $P.llmIp ([string]$P.llmPort) 'TCP'");
		const basic = define.indexOf('-RemoteIPAddress $P.llmIp -Direction Both -Action Allow');
		expect(d11).toBeGreaterThanOrEqual(0);
		expect(d11).toBeLessThan(a20);
		expect(a20).toBeLessThan(basic);
	});

	it('refuses an overlapping NAT by name, and says when Windows allows only one', () => {
		expect(ps).toContain('overlaps $($P.subnet)');
		expect(ps).toContain('Older Windows builds allow only one.');
		expect(ps).toContain('Disable-NetAdapterBinding -Name $ad.Name -ComponentID ms_tcpip6');
	});

	it('removes the shared switch, NAT and firewall rule only with the last VM', () => {
		const destroy = ps.slice(
			ps.indexOf('function Op-Destroy'),
			ps.indexOf('function Op-GuestCommunicationServices')
		);
		expect(destroy.indexOf('if ($P.last)')).toBeLessThan(destroy.indexOf('Remove-NetNat'));
		expect(destroy).toContain('Remove-VMSwitch');
	});
});

describe('Hyper-V parameters', () => {
	it('denies FR-7 IPv4, all IPv6 and the host public addresses', () => {
		const deny = hypervDenyList(['85.10.198.35', '203.0.113.7', '203.0.113.7']);
		expect(deny).toContain('10.0.0.0/8');
		expect(deny).toContain('100.64.0.0/10');
		expect(deny).toContain('::/0');
		expect(deny.filter((d) => d === '203.0.113.7/32')).toHaveLength(1);
	});

	it('takes only a private /24 as the VM subnet', () => {
		expect(subnetParts(DEFAULT_SUBNET)).toMatchObject({ gateway: '192.168.250.1', prefix: 24 });
		expect(() => subnetParts('8.8.8.0/24')).toThrow(/RFC 1918/);
		expect(() => subnetParts('192.168.0.0/16')).toThrow();
	});

	it('names the VM, the pipe and the MAC as Hyper-V wants them', () => {
		const p = defineParams({ state, extraDeny4: ['203.0.113.7'], subnet: DEFAULT_SUBNET }, 'C:\\x\\seed.iso');
		expect(p.name).toBe('ewvm-office-vm');
		expect(p.mac).toBe('00155D010203');
		expect(p.pipe).toBe(hypervPipe('office-vm'));
		expect(p.pipe).toBe('\\\\.\\pipe\\everworks-vm-office-vm');
		expect(p.llmIp).toBeNull();
		expect(randomHypervMac(Buffer.from([1, 2, 255]))).toBe('00:15:5d:01:02:ff');
	});
});

function fakeDeps(results: Record<string, unknown>, opts: { failOp?: string } = {}) {
	const files = new Map<string, string | Buffer>();
	const calls: Array<{ op: string; params: Record<string, unknown> }> = [];
	const fs: HypervFs = {
		readFile: async (p) => (files.has(p) ? String(files.get(p)) : null),
		writeFile: async (p, c) => void files.set(p, c),
		mkdir: async () => undefined,
		exists: async (p) => files.has(p),
		remove: async (p) => void files.delete(p),
		writeStream: () => ({ write: async () => undefined, close: async () => undefined }),
		openRead: async () => ({ read: async () => Buffer.alloc(0), close: async () => undefined })
	};
	const deps: HypervDeps = {
		root: 'C:\\ProgramData\\EverWorks\\VMs',
		fs,
		fetchFn: async () => new Response('ip=203.0.113.7\n'),
		convertQcow2: async () => undefined,
		runner: {
			run: async (cmd, args) => {
				if (cmd === 'icacls') return { code: 0, stdout: 'processed', stderr: '' };
				const op = args[args.indexOf('-Op') + 1];
				const params = JSON.parse(String(files.get(args[args.indexOf('-ParamsFile') + 1])));
				calls.push({ op, params });
				if (op === opts.failOp)
					return { code: 1, stdout: 'EWVM-ERROR port ACL deny refused: ::/0 (bad)', stderr: '' };
				return {
					code: 0,
					stdout: `noise\nEWVM-RESULT ${JSON.stringify(results[op] ?? { ok: true })}`,
					stderr: ''
				};
			}
		}
	};
	return { deps, files, calls };
}

describe('hypervBackend flows', () => {
	const checkOk = {
		isAdmin: true,
		editionId: 'Professional',
		cmdlets: true,
		vmms: 'Running',
		feature: 'Enabled',
		freeBytes: 100 * 1024 ** 3
	};

	it('check: Windows Home gets the plain answer', async () => {
		const { deps } = fakeDeps({ check: { ...checkOk, editionId: 'Core' } });
		const r = await hypervBackend(deps).check({ root: deps.root, diskGb: 20 });
		expect(r.ok).toBe(false);
		expect(r.problems[0].message).toContain('Hyper-V is not available on Windows Home');
	});

	it('check: Hyper-V off names the command, never runs it', async () => {
		const { deps, calls } = fakeDeps({ check: { ...checkOk, cmdlets: false, feature: 'Disabled' } });
		const r = await hypervBackend(deps).check({ root: deps.root, diskGb: 20 });
		expect(r.problems[0].fix).toBe('Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V -All');
		expect(calls.map((c) => c.op)).toEqual(['check']);
	});

	it('check: not elevated', async () => {
		const { deps } = fakeDeps({ check: { ...checkOk, isAdmin: false } });
		const r = await hypervBackend(deps).check({ root: deps.root, diskGb: 20 });
		expect(r.problems[0].code).toBe('not_elevated');
	});

	it('define passes the deny list (with the egress and the host public addresses), and the seed until done', async () => {
		const { deps, calls } = fakeDeps({
			'host-network': { addresses: ['192.168.1.40', '85.10.198.35'], gateways: ['192.168.1.1'], dns: [] }
		});
		await hypervBackend(deps).define(state, []);
		const p = calls.find((c) => c.op === 'define')?.params as { deny: string[]; seedPath: string | null };
		expect(p.deny).toContain('85.10.198.35/32');
		expect(p.deny).toContain('203.0.113.7/32');
		expect(p.deny).not.toContain('192.168.1.40/32');
		expect(p.seedPath).toBe(`${state.dir}\\seed.iso`);
		await hypervBackend(deps).define({ ...state, step: 'done' }, []);
		expect(
			(calls.filter((c) => c.op === 'define').at(-1)?.params as { seedPath: string | null }).seedPath
		).toBeNull();
	});

	it('a refused ACL is an error (fail closed), with the reason', async () => {
		const { deps } = fakeDeps({ 'host-network': { addresses: [], gateways: [], dns: [] } }, { failOp: 'define' });
		await expect(hypervBackend(deps).define(state, [])).rejects.toThrow(/port ACL deny refused: ::\/0/);
	});

	it('the parameter files are removed after each operation; the root is locked to Administrators + SYSTEM', async () => {
		const { deps, files } = fakeDeps({});
		const b = hypervBackend(deps);
		await b.start(state);
		expect([...files.keys()].filter((k) => k.endsWith('.json'))).toEqual([]);
		expect(files.has('C:\\ProgramData\\EverWorks\\VMs\\ps\\ewvm.ps1')).toBe(true);
		const run = deps.runner.run;
		const seen: string[][] = [];
		deps.runner.run = async (cmd, args, o) => {
			seen.push([cmd, ...args]);
			return run(cmd, args, o);
		};
		await b.prepareRoot(deps.root);
		expect(seen[0]).toEqual([
			'icacls',
			deps.root,
			'/inheritance:r',
			'/grant:r',
			'*S-1-5-32-544:(OI)(CI)F',
			'*S-1-5-18:(OI)(CI)F'
		]);
	});

	it('verifyFence reports what the script found missing, and asks for the full deny list', async () => {
		const { deps, calls } = fakeDeps({
			'host-network': { addresses: ['85.10.198.35'], gateways: [], dns: [] },
			verify: { findings: ['port ACL deny ::/0 is missing', 'integration service Guest Service Interface is on'] }
		});
		const findings = await hypervBackend(deps).verifyFence(state, []);
		expect(findings).toEqual([
			'port ACL deny ::/0 is missing',
			'integration service Guest Service Interface is on'
		]);
		const p = calls.find((c) => c.op === 'verify')?.params as { deny: string[]; gateway: string };
		expect(p.deny).toContain('::/0');
		expect(p.deny).toContain('85.10.198.35/32');
		expect(p.gateway).toBe('192.168.250.1');
	});

	it('the script checks every rule it creates', () => {
		const verify = hypervScript().slice(
			hypervScript().indexOf('function Op-Verify'),
			hypervScript().indexOf('function Op-ConvertVhd')
		);
		for (const finding of [
			'port ACL deny $cidr is missing',
			'port ACL allow $($P.gateway)/32 is missing',
			'extended ACL weight 10',
			'extended ACL weight 11',
			'extended ACL weight 20',
			'unexpected port ACL allow',
			'integration service $($svc.Name) is on',
			'automatic stop action is',
			'MAC spoofing / DHCP guard / router guard'
		])
			expect(verify).toContain(finding);
	});

	it('allocates the first free address, the gateway and a Hyper-V MAC', () => {
		const { deps } = fakeDeps({});
		const n = hypervBackend(deps).allocateNetwork([state], ['1.1.1.1']);
		expect(n.guestIp).toBe('192.168.250.11');
		expect(n.gateway).toBe('192.168.250.1');
		expect(n.mac.startsWith('00:15:5d:')).toBe(true);
	});

	it('keeps no per-target drop record: only a timeout counts as blocked', async () => {
		const { deps } = fakeDeps({});
		expect(await hypervBackend(deps).droppedTargets()).toBeNull();
	});

	it('destroy removes the shared objects only with the last VM', async () => {
		const a = fakeDeps({});
		await hypervBackend(a.deps).destroy(state, [{ ...state, name: 'other' }], () => undefined);
		expect((a.calls[0].params as { last: boolean }).last).toBe(false);
		const b = fakeDeps({});
		await hypervBackend(b.deps).destroy(state, [], () => undefined);
		expect((b.calls[0].params as { last: boolean }).last).toBe(true);
	});

	it('converts the image once per checksum and drops the intermediate VHD', async () => {
		const { deps, files, calls } = fakeDeps({});
		let converted = 0;
		deps.convertQcow2 = async (_s, dest) => {
			converted += 1;
			files.set(dest, 'vhd');
		};
		const b = hypervBackend(deps);
		const sha = 'b'.repeat(128);
		const out = await b.prepareBaseImage('C:\\img.qcow2', sha);
		expect(out).toBe(`C:\\ProgramData\\EverWorks\\VMs\\images\\${sha}.vhdx`);
		expect(calls.map((c) => c.op)).toEqual(['convert-vhd']);
		expect(files.has(`C:\\ProgramData\\EverWorks\\VMs\\images\\${sha}.vhd`)).toBe(false);
		files.set(out, 'vhdx');
		await b.prepareBaseImage('C:\\img.qcow2', sha);
		expect(converted).toBe(1);
	});
});
