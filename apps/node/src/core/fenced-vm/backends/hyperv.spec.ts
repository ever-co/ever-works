import { describe, expect, it } from 'vitest';
import type { VmState } from '../state';
import {
	defineParams,
	DEFAULT_SUBNET,
	hypervBackend,
	hypervDenyList,
	hypervPipe,
	randomHypervMac,
	ancestorsOf,
	hypervSerialTarget,
	hypervVmSid,
	parseHypervSerialTarget,
	secureHypervRoot,
	subnetParts,
	type HypervDeps,
	type HypervFs
} from './hyperv';
import {
	HYPERV_BOOTSTRAP,
	hypervEncodedBootstrap,
	hypervInput,
	hypervScript,
	INTEGRATION_SERVICES_OFF,
	isAscii
} from './hyperv-ps';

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

	it('is ASCII-only PowerShell that takes its values from the JSON first line of stdin', () => {
		expect(isAscii(ps)).toBe(true);
		expect(ps).toContain('$In = $global:EwvmIn | ConvertFrom-Json');
		expect(ps).not.toContain('ParamsFile');
		expect(ps).not.toMatch(/^param\(/m);
		expect(ps).not.toMatch(/\$\{/);
		expect(ps).not.toContain('`');
	});

	it('reaches PowerShell on stdin: a fixed bootstrap, the parameters as one ASCII JSON line, then the script', () => {
		expect(Buffer.from(hypervEncodedBootstrap(), 'base64').toString('utf16le')).toBe(HYPERV_BOOTSTRAP);
		expect(HYPERV_BOOTSTRAP).toContain('[Console]::In.ReadToEnd()');
		const input = hypervInput('define', { name: "ewvm-x'; Remove-VM *", path: 'C:\\Users\\Ren\u00e9e' });
		expect(isAscii(input)).toBe(true);
		const [first, ...rest] = input.split('\n');
		expect(JSON.parse(first)).toEqual({
			op: 'define',
			p: { name: "ewvm-x'; Remove-VM *", path: 'C:\\Users\\Ren\u00e9e' }
		});
		expect(rest.join('\n')).toBe(ps);
	});

	it('never reuses a script-level variable name in another case (PowerShell names ignore case: $p hides $P)', () => {
		const scriptVars = [...ps.matchAll(/^\$([A-Za-z]+) = /gm)].map((m) => m[1]);
		expect(scriptVars).toEqual(expect.arrayContaining(['In', 'Op', 'P']));
		for (const name of scriptVars) {
			const spellings = new Set([...ps.matchAll(new RegExp(`\\$${name}\\b`, 'gi'))].map((m) => m[0]));
			expect([...spellings], `$${name}`).toEqual([`$${name}`]);
		}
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
		expect(ps).toContain("$w = @(@{ w = 10; a = 'Deny'; ip = (Norm-Ip $P.gateway); port = 'ANY'; proto = 'ANY' })");
		// The extended deny goes in BEFORE the allow it limits.
		expect(define.indexOf('if ($x.w -eq 10) { [void](Set-ExtAcl $x) }')).toBeLessThan(
			define.indexOf('-RemoteIPAddress $P.gateway -Direction Both -Action Allow')
		);
		// A refused deny fails the whole define: fail closed, never a partial fence.
		expect(define).toContain('throw ("port ACL deny refused: "');
		// Extended rules the fence does not use are removed.
		expect(define).toContain('if (-not $slot) { $r | Remove-VMNetworkAdapterExtendedAcl');
		// ...but never a wanted slot, and every wanted rule must read back, or the VM goes off.
		expect(define).toContain('does not read back as it was set; the VM is off');
	});

	it('replaces an extended rule only with the VM off, and leaves it off on any error (never fails open)', () => {
		const set = ps.slice(ps.indexOf('function Set-ExtAcl'), ps.indexOf('function Has-Acl'));
		expect(set.indexOf('Stop-VM -Name $P.name -TurnOff -Force')).toBeLessThan(
			set.indexOf('$cur | Remove-VMNetworkAdapterExtendedAcl')
		);
		expect(set).toMatch(/catch \{[\s\S]*Stop-VM -Name \$P\.name -TurnOff -Force[\s\S]*throw/);
	});

	it('opens the LLM gateway in the proven order: deny IP (11), allow TCP port (20), THEN the /32', () => {
		const wanted = ps.slice(ps.indexOf('function Get-ExtWanted'), ps.indexOf('function Test-ExtMatch'));
		const d11 = wanted.indexOf("w = 11; a = 'Deny'; ip = (Norm-Ip $P.llmIp); port = 'ANY'");
		const a20 = wanted.indexOf(
			"w = 20; a = 'Allow'; ip = (Norm-Ip $P.llmIp); port = [string]$P.llmPort; proto = 'TCP'"
		);
		expect(d11).toBeGreaterThanOrEqual(0);
		expect(d11).toBeLessThan(a20);
		const define = ps.slice(ps.indexOf('function Op-Define'), ps.indexOf('function Op-Verify'));
		expect(define.indexOf('if ($x.w -ne 10) { [void](Set-ExtAcl $x) }')).toBeLessThan(
			define.indexOf('-RemoteIPAddress $P.llmIp -Direction Both -Action Allow')
		);
	});

	it('refuses a switch another --dir uses, a NAT for another subnet, and a subnet this computer already uses', () => {
		const shared = ps.slice(ps.indexOf('function Op-SharedFence'), ps.indexOf('function Norm-Ip'));
		expect(shared).toContain('every fenced VM on this computer must use the same --dir');
		expect(shared).toContain('use the same --subnet as the other fenced VMs');
		expect(shared).toContain("this computer's network");
		expect(shared).toContain('this computer routes');
	});

	it('writes disks under a temporary name and renames them when complete', () => {
		for (const fn of ['function Op-ConvertVhd', 'function Op-CopyResize']) {
			const body = ps.slice(ps.indexOf(fn), ps.indexOf('}\n', ps.indexOf('Move-Item', ps.indexOf(fn))));
			expect(body).toContain('$P.tmp');
			expect(body).toContain('Move-Item -LiteralPath $P.tmp -Destination $P.dest -Force');
		}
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
		expect(() => subnetParts('192.168.250.128/24')).toThrow(/192\.168\.250\.0\/24/);
	});

	it('names the VM, the pipe and the MAC as Hyper-V wants them', () => {
		const p = defineParams({ state, extraDeny4: ['203.0.113.7'], subnet: DEFAULT_SUBNET }, 'C:\\x\\seed.iso');
		expect(p.name).toBe('ewvm-office-vm');
		expect(p.mac).toBe('00155D010203');
		expect(p.subnet).toBe(DEFAULT_SUBNET);
		expect(hypervPipe('office-vm', 'ab12')).toBe('\\\\.\\pipe\\everworks-vm-office-vm-ab12');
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
		openRead: async () => ({ read: async () => Buffer.alloc(0), close: async () => undefined }),
		list: async (dir) => [...files.keys()].filter((k) => k.startsWith(`${dir}\\`))
	};
	const deps: HypervDeps = {
		root: 'C:\\ProgramData\\EverWorks\\VMs',
		fs,
		fetchFn: async () => new Response('ip=203.0.113.7\n'),
		convertQcow2: async () => undefined,
		runner: {
			run: async (cmd, args, o) => {
				if (cmd === 'icacls') return { code: 0, stdout: 'processed', stderr: '' };
				expect(args).toEqual([
					'-NoProfile',
					'-NonInteractive',
					'-ExecutionPolicy',
					'Bypass',
					'-EncodedCommand',
					hypervEncodedBootstrap()
				]);
				const first = JSON.parse(String(o?.input).split('\n')[0]) as { op: string; p: Record<string, unknown> };
				const op = first.op;
				const params = first.p;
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

	it('prepareRoot makes and checks the root, then switches NTFS compression off (Hyper-V refuses compressed disks)', async () => {
		const { deps, calls } = fakeDeps({ 'check-ancestors': { findings: [] }, 'inspect-root': { findings: [] } });
		await hypervBackend(deps).prepareRoot(deps.root);
		expect(calls.map((c) => c.op)).toEqual(['make-root', 'check-ancestors', 'inspect-root', 'uncompress']);
		const ps = hypervScript();
		for (const fn of ['function Op-MakeRoot', 'function Op-ConvertVhd', 'function Op-CopyResize']) {
			const body = ps.slice(ps.indexOf(fn), ps.indexOf('\nfunction ', ps.indexOf(fn) + 1));
			expect(body, fn).toContain('Clear-Compression');
		}
	});

	it('a root that stays compressed is a clear error, not a later 0xC03A001A', async () => {
		const { deps } = fakeDeps({
			'check-ancestors': { findings: [] },
			'inspect-root': { findings: [] },
			uncompress: { compressed: true }
		});
		await expect(hypervBackend(deps).prepareRoot(deps.root)).rejects.toThrow(/still NTFS-compressed.*compact \/u/);
		const ps = hypervScript();
		for (const fn of ['function Op-ConvertVhd', 'function Op-CopyResize'])
			expect(ps.slice(ps.indexOf(fn), ps.indexOf('\nfunction ', ps.indexOf(fn) + 1)), fn).toContain(
				'Assert-Uncompressed'
			);
	});

	it('writes nothing to disk to run an operation', async () => {
		const { deps, files } = fakeDeps({});
		await hypervBackend(deps).start(state);
		expect([...files.keys()]).toEqual([]);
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

	it('start gives COM1 a new random pipe each time; the serial target names the pipe AND the VM that must serve it', async () => {
		const id = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
		const pipe = '\\\\.\\pipe\\everworks-vm-office-vm-x';
		const { deps, calls } = fakeDeps({ start: { pipe, vmId: id } });
		const b = hypervBackend(deps);
		await b.start(state);
		await b.start(state);
		const pipes = calls.filter((c) => c.op === 'start').map((c) => String(c.params.pipe));
		expect(pipes[0]).toMatch(/^\\\\\.\\pipe\\everworks-vm-office-vm-[0-9a-f]{32}$/);
		expect(pipes[0]).not.toBe(pipes[1]);
		expect(await b.serialPathNow?.(state)).toBe(hypervSerialTarget(id, pipe));
		const fresh = fakeDeps({ 'com-path': { pipe, vmId: id } });
		expect(await hypervBackend(fresh.deps).serialPathNow?.(state)).toBe(`hyperv-serial:${id}:${pipe}`);
		expect(fresh.calls.map((c) => c.op)).toEqual(['com-path']);
		expect(parseHypervSerialTarget(hypervSerialTarget(id, pipe))).toEqual({
			vmId: id,
			pipeName: 'everworks-vm-office-vm-x'
		});
		// A bare pipe path (or anything else) is not a target: the relay would have no VM to check against.
		expect(parseHypervSerialTarget(pipe)).toBeNull();
		expect(parseHypervSerialTarget(`hyperv-serial:${id}:\\\\server\\pipe\\x`)).toBeNull();
	});

	it('define checks the state file again: the LLM gateway must be this computer, the disk under the root', async () => {
		const { deps } = fakeDeps({ 'host-network': { addresses: ['192.168.1.40'], gateways: [], dns: [] } });
		const b = hypervBackend(deps);
		await expect(b.define({ ...state, llmGateway: { ip: '192.168.1.1', port: 22 } }, [])).rejects.toMatchObject({
			code: 'llm_gateway_not_own'
		});
		await expect(b.define({ ...state, diskPath: 'D:\\elsewhere\\disk.vhdx' }, [])).rejects.toMatchObject({
			code: 'bad_name'
		});
		await expect(
			b.define({ ...state, llmGateway: { ip: '192.168.1.40', port: 8080 } }, [])
		).resolves.toBeUndefined();
	});

	it("the shared fence knows this folder's VMs", async () => {
		const { deps, calls } = fakeDeps({ 'shared-fence': { log: [] } });
		await hypervBackend(deps).applyFence(state, [{ ...state, name: 'other' }], () => undefined);
		expect(calls[0].params).toMatchObject({ known: ['ewvm-office-vm', 'ewvm-other'], root: deps.root });
	});

	it('the script checks every rule it creates', () => {
		const verify = hypervScript().slice(
			hypervScript().indexOf('function Op-Verify'),
			hypervScript().indexOf('function Op-ConvertVhd')
		);
		for (const finding of [
			'port ACL deny $cidr (both directions) is missing',
			'port ACL allow $($P.gateway)/32 is missing',
			'unexpected port ACL allow',
			'("extended ACL weight " + $x.w',
			'unexpected extended ACL weight',
			'network adapters; a fenced VM has exactly one',
			'not Internal',
			'IPv6 is bound to vEthernet',
			'host firewall rule EverWorksVM-Block-Guest-To-Host-',
			'NAT $($P.switch) is for',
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
		expect(calls[0].params.tmp).toBe(`C:\\ProgramData\\EverWorks\\VMs\\images\\${sha}.partial.vhdx`);
		expect(files.has(`C:\\ProgramData\\EverWorks\\VMs\\images\\${sha}.vhd`)).toBe(false);
		files.set(out, 'vhdx');
		await b.prepareBaseImage('C:\\img.qcow2', sha);
		expect(converted).toBe(1);
	});
});

describe("secureHypervRoot: the root must be Administrators' alone; anything else is refused, never repaired", () => {
	const root = 'C:\\ProgramData\\EverWorks\\VMs';
	function rootDeps(exists: boolean, findings: Record<string, string[]> = {}, fail = false) {
		const ops: Array<{ op: string; p: Record<string, unknown> }> = [];
		const deps = {
			fs: { exists: async () => exists },
			runner: {
				run: async (_cmd: string, _args: string[], o?: { input?: string }) => {
					const first = JSON.parse(String(o?.input).split('\n')[0]) as {
						op: string;
						p: Record<string, unknown>;
					};
					ops.push(first);
					if (fail)
						return {
							code: 1,
							stdout: 'EWVM-ERROR Attempted to perform an unauthorized operation.',
							stderr: ''
						};
					const result = first.op === 'make-root' ? { ok: true } : { findings: findings[first.op] ?? [] };
					return { code: 0, stdout: `EWVM-RESULT ${JSON.stringify(result)}`, stderr: '' };
				}
			}
		};
		return { deps, ops };
	}

	it('names every folder above the root, the drive left out', () => {
		expect(ancestorsOf(root)).toEqual(['C:\\ProgramData\\EverWorks', 'C:\\ProgramData', 'C:\\']);
		expect(ancestorsOf('D:\\vms')).toEqual(['D:\\']);
	});

	it("names a VM's own account as Hyper-V does (NT VIRTUAL MACHINE\\<VM Id>): checked on EVERDESK4", () => {
		// The real one: vmwp.exe of VM 07464019-B61F-49A1-8051-014583C0C967 ran as this SID (2026-12-04).
		expect(hypervVmSid('07464019-b61f-49a1-8051-014583c0c967')).toBe(
			'S-1-5-83-1-122044441-1235334687-1157714304-1741275267'
		);
		// Data1 0x5FC38FA9 = 1606651817; the rest is the Id's bytes in .NET order, read little-endian.
		expect(hypervVmSid('5FC38FA9-1234-5678-9ABC-DEF012345678')).toBe(
			`S-1-5-83-1-1606651817-${0x56781234}-${0xf0debc9a}-${0x78563412}`
		);
		expect(() => hypervVmSid('not-a-guid')).toThrow();
	});

	it('a missing root is made only when asked (a dry run makes nothing), and is checked right after', async () => {
		const dry = rootDeps(false);
		await secureHypervRoot(dry.deps, root, false);
		expect(dry.ops).toEqual([]);
		const made = rootDeps(false);
		await secureHypervRoot(made.deps, root, true);
		expect(made.ops.map((o) => o.op)).toEqual(['make-root', 'check-ancestors', 'inspect-root']);
		expect(made.ops[1].p).toEqual({ paths: ['C:\\ProgramData\\EverWorks', 'C:\\ProgramData', 'C:\\'] });
		// Production never widens the trusted set (the specs' extraTrusted seam).
		expect(made.ops.every((o) => !('extraTrusted' in o.p))).toBe(true);
	});

	it("refuses a root (or a folder above it) that is not Administrators' alone, without touching it", async () => {
		const x = rootDeps(true, {
			'check-ancestors': ['C:\\ProgramData\\EverWorks belongs to EVERDESK4\\bob'],
			'inspect-root': ['C:\\ProgramData\\EverWorks\\VMs gives access to S-1-5-32-545']
		});
		await expect(secureHypervRoot(x.deps, root, true)).rejects.toMatchObject({
			code: 'unsafe_root',
			message: expect.stringContaining('belongs to EVERDESK4\\bob')
		});
		expect(x.ops.map((o) => o.op)).toEqual(['check-ancestors', 'inspect-root']);
	});

	it('a failure that is not a refusal keeps its own message (not "run elevated")', async () => {
		const ops: string[] = [];
		const deps = {
			fs: { exists: async () => true },
			runner: {
				run: async (_c: string, _a: string[], o?: { input?: string }) => {
					ops.push(JSON.parse(String(o?.input).split('\n')[0]).op);
					return { code: 1, stdout: 'EWVM-ERROR Could not find a part of the path', stderr: '' };
				}
			}
		};
		await expect(secureHypervRoot(deps, root, false)).rejects.toMatchObject({
			code: 'command_failed',
			message: expect.not.stringContaining('Run as administrator')
		});
	});

	it('cannot check without elevation, and says so', async () => {
		const x = rootDeps(true, {}, true);
		await expect(secureHypervRoot(x.deps, root, false)).rejects.toMatchObject({
			code: 'not_elevated',
			message: expect.stringContaining('Run as administrator')
		});
	});
});
