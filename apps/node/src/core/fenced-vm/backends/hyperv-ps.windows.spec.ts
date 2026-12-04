import { execFile } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { hypervDenyList } from './hyperv';
import { hypervEncodedBootstrap, hypervInput } from './hyperv-ps';

/**
 * The real operations script under Windows PowerShell 5.1, with every Hyper-V / network cmdlet it calls replaced by
 * a stub (a function shadows a cmdlet of the same name). This is what the text-matching specs in `hyperv.spec.ts`
 * cannot show: how `verify` and `define` judge what the cmdlets RETURN (addresses with or without /32, a rule per
 * direction, a second adapter, an extra extended rule), and the order of the changes they make.
 */

const GW = '192.168.250.1';
const SUBNET = '192.168.250.0/24';

interface Fake {
	vmState?: string;
	adapters?: string[];
	acls?: string[];
	ext?: string[];
	otherSwitchVms?: string[];
	/** How the Add-Ext stub stores an unset remote port (Hyper-V's spelling, as far as the script can tell). */
	extPort?: string;
}

const adapter = (vm = 'ewvm-t') =>
	`[pscustomobject]@{ VMName = '${vm}'; IsManagementOs = $false; SwitchName = 'EverWorks-VM'; MacAddressSpoofing = 'Off'; DhcpGuard = 'On'; RouterGuard = 'On' }`;
const acl = (action: string, dir: string, addr: string) =>
	`[pscustomobject]@{ Action = '${action}'; Direction = '${dir}'; RemoteAddress = '${addr}' }`;
const ext = (w: number, action: string, ip: string, port = 'ANY', proto = 'ANY') =>
	`[pscustomobject]@{ Weight = ${w}; Action = '${action}'; Direction = 'Outbound'; RemoteIPAddress = '${ip}'; RemotePort = '${port}'; Protocol = '${proto}'; LocalIPAddress = 'ANY'; LocalPort = 'ANY' }`;

function goodAcls(extraDeny: string[] = []): string[] {
	return [...hypervDenyList(extraDeny).map((c) => acl('Deny', 'Both', c)), acl('Allow', 'Both', `${GW}/32`)];
}

function stubs(f: Fake): string {
	const list = (items: string[] | undefined) => `@(${(items ?? []).join(', ')})`;
	return `
$global:Log = @()
$global:ComPath = $null
$global:FakeVM = [pscustomobject]@{ Name = 'ewvm-t'; State = '${f.vmState ?? 'Off'}'; AutomaticStopAction = 'ShutDown' }
$global:Adapters = ${list(f.adapters ?? [adapter()])}
$global:Others = ${list((f.otherSwitchVms ?? []).map((n) => adapter(n)))}
$global:Acls = ${list(f.acls ?? goodAcls())}
$global:Ext = ${list(f.ext ?? [ext(10, 'Deny', `${GW}/32`)])}
function L { [Console]::Out.WriteLine('EWVM-LOG1 ' + ($args -join ' ')) }
function Get-VM { $global:FakeVM }
function Get-VMSwitch { [pscustomobject]@{ Name = 'EverWorks-VM'; SwitchType = 'Internal' } }
function Get-NetNat { [pscustomobject]@{ Name = 'EverWorks-VM'; InternalIPInterfaceAddressPrefix = '${SUBNET}' } }
function Get-NetAdapterBinding { [pscustomobject]@{ Enabled = $false } }
function Get-NetFirewallRule { [pscustomobject]@{ Name = 'x' } }
function Get-VMNetworkAdapter { if ($args -contains '-All') { @($global:Adapters) + @($global:Others) } else { $global:Adapters } }
function Get-VMNetworkAdapterAcl { $global:Acls }
function Get-VMNetworkAdapterExtendedAcl { $global:Ext }
function Get-VMIntegrationService { @([pscustomobject]@{ Name = 'Guest Service Interface'; Enabled = $false; Id = 'Microsoft:X\\6C09BB55-D683-4DA0-8931-C9BF705F6480' }) }
function Get-VMComPort { [pscustomobject]@{ Path = $global:ComPath } }
function Get-VMDvdDrive { @() }
function Get-VMHardDiskDrive { [pscustomobject]@{ Path = 'd' } }
function Stop-VM { L 'Stop-VM' @args; $global:FakeVM.State = 'Off' }
function Start-VM { L 'Start-VM'; $global:FakeVM.State = 'Running' }
function Set-VMComPort { $i = [array]::IndexOf($args, '-Path'); $global:ComPath = $args[$i + 1]; L 'Set-VMComPort' $global:ComPath }
function ArgVal($a, [string]$n) { for ($i = 0; $i -lt $a.Count - 1; $i++) { if ([string]$a[$i] -eq ('-' + $n) -or [string]$a[$i] -eq ('-' + $n + ':')) { return $a[$i + 1] } }; return $null }
function Remove-VMNetworkAdapterExtendedAcl { process { $w = $_.Weight; $global:Ext = @($global:Ext | Where-Object { $_.Weight -ne $w }); L 'Remove-Ext' $w } }
function Add-VMNetworkAdapterExtendedAcl {
  L 'Add-Ext' @args
  $port = ArgVal $args 'RemotePort'; $proto = ArgVal $args 'Protocol'
  if (-not $port) { $port = '${f.extPort ?? 'ANY'}' }; if (-not $proto) { $proto = 'ANY' }
  $global:Ext = @($global:Ext) + @([pscustomobject]@{ Weight = [int](ArgVal $args 'Weight'); Action = [string](ArgVal $args 'Action'); Direction = 'Outbound'; RemoteIPAddress = [string](ArgVal $args 'RemoteIPAddress'); RemotePort = $port; Protocol = $proto; LocalIPAddress = 'ANY'; LocalPort = 'ANY' })
}
function Add-VMNetworkAdapterAcl {
  L 'Add-Acl' @args
  $global:Acls = @($global:Acls) + @([pscustomobject]@{ Action = [string](ArgVal $args 'Action'); Direction = [string](ArgVal $args 'Direction'); RemoteAddress = [string](ArgVal $args 'RemoteIPAddress') })
}
function Set-VM { L 'Set-VM' }
function Set-VMFirmware { }
function Set-VMNetworkAdapter { }
function Connect-VMNetworkAdapter { L 'Connect' @args }
function Disable-VMIntegrationService { }
function Remove-VM { L 'Remove-VM' }
function Remove-NetNat { L 'Remove-NetNat' }
function Remove-VMSwitch { L 'Remove-VMSwitch' }
function Remove-NetFirewallRule { L 'Remove-NetFirewallRule' }
`;
}

/** Runs one operation with the stubs; returns its result object and the log of changes it made. */
async function run(
	op: string,
	params: Record<string, unknown>,
	f: Fake
): Promise<{ result: Record<string, unknown> | null; error: string | null; log: string[] }> {
	const [json, ...script] = hypervInput(op, params).split('\n');
	// The stubs go in before the script (a function shadows the cmdlet of the same name).
	const input = `${json}\n${stubs(f)}\n${script.join('\n')}\n`;
	const out = await new Promise<string>((resolve) => {
		const child = execFile(
			'powershell.exe',
			[
				'-NoProfile',
				'-NonInteractive',
				'-ExecutionPolicy',
				'Bypass',
				'-EncodedCommand',
				hypervEncodedBootstrap()
			],
			{ windowsHide: true, timeout: 60_000 },
			(_e, stdout) => resolve(String(stdout))
		);
		child.stdin?.end(input);
	});
	const lines = out.split(/\r?\n/);
	const res = lines.find((l) => l.startsWith('EWVM-RESULT '));
	const err = lines.find((l) => l.startsWith('EWVM-ERROR '));
	return {
		result: res ? (JSON.parse(res.slice(12)) as Record<string, unknown>) : null,
		error: err ? err.slice(11) : null,
		// Printed as each change happens (the stubs write straight to stdout), so an error path keeps its log.
		log: lines.filter((l) => l.startsWith('EWVM-LOG1 ')).map((l) => l.slice(10).trimEnd())
	};
}

const base = {
	name: 'ewvm-t',
	switch: 'EverWorks-VM',
	subnet: SUBNET,
	gateway: GW,
	deny: hypervDenyList([]),
	llmIp: null as string | null,
	llmPort: null as number | null
};

describe.skipIf(process.platform !== 'win32')('Hyper-V script against stubbed cmdlets (PowerShell 5.1)', () => {
	it('verify: a complete fence has no findings, however Hyper-V prints the rules', async () => {
		// One rule per direction, a gateway with /32 on the extended rule, TCP as protocol number 6.
		const perDirection = hypervDenyList([]).flatMap((c) => [acl('Deny', 'Inbound', c), acl('Deny', 'Outbound', c)]);
		const r = await run(
			'verify',
			{ ...base, llmIp: '192.168.1.40', llmPort: 8080 },
			{
				acls: [...perDirection, acl('Allow', 'Both', GW), acl('Allow', 'Both', '192.168.1.40/32')],
				ext: [
					ext(10, 'Deny', `${GW}/32`),
					ext(11, 'Deny', '192.168.1.40'),
					ext(20, 'Allow', '192.168.1.40/32', '8080', '6')
				]
			}
		);
		expect(r.error).toBeNull();
		expect(r.result).toEqual({ findings: [] });
	});

	it('verify: a second network adapter, a one-way deny and an extra extended allow are all findings', async () => {
		const acls = goodAcls().filter((a) => !a.includes("'10.0.0.0/8'"));
		const r = await run('verify', base, {
			adapters: [adapter(), adapter()],
			acls: [...acls, acl('Deny', 'Inbound', '10.0.0.0/8')],
			ext: [ext(10, 'Deny', GW), ext(15, 'Allow', GW)]
		});
		const findings = (r.result?.findings as string[]) ?? [];
		expect(findings.join('\n')).toContain('a fenced VM has exactly one');
		expect(findings).toContain('port ACL deny 10.0.0.0/8 (both directions) is missing');
		expect(findings.join('\n')).toContain('unexpected extended ACL weight 15');
	});

	it('verify: the LLM allow must name the gateway address, not just the port', async () => {
		const r = await run(
			'verify',
			{ ...base, llmIp: '192.168.1.40', llmPort: 8080 },
			{
				acls: [...goodAcls(), acl('Allow', 'Both', '192.168.1.40/32')],
				ext: [
					ext(10, 'Deny', GW),
					ext(11, 'Deny', '192.168.1.40'),
					ext(20, 'Allow', '192.168.1.41', '8080', 'TCP')
				]
			}
		);
		const findings = ((r.result?.findings as string[]) ?? []).join('\n');
		expect(findings).toContain('extended ACL weight 20 (Allow 192.168.1.40 port 8080 TCP, outbound) is missing');
		expect(findings).toContain('unexpected extended ACL weight 20');
	});

	it('define: a wrong extended rule on a RUNNING VM is replaced only after the VM is off', async () => {
		const r = await run(
			'define',
			{ ...base, memoryMb: 4096, cpus: 2, mac: '00155D000001', seedPath: null, diskPath: 'd', vmPath: 'v' },
			{ vmState: 'Running', ext: [ext(10, 'Deny', '192.168.250.9')] }
		);
		expect(r.error).toBeNull();
		const stop = r.log.findIndex((l) => l.startsWith('Stop-VM'));
		const remove = r.log.indexOf('Remove-Ext 10');
		const add = r.log.findIndex((l) => l.startsWith('Add-Ext') && l.includes('-Weight: 10'));
		expect(stop).toBeGreaterThanOrEqual(0);
		expect(stop).toBeLessThan(remove);
		expect(remove).toBeLessThan(add);
		// The right rule is now the only one: nothing else is removed afterwards.
		expect(r.log.filter((l) => l.startsWith('Remove-Ext'))).toEqual(['Remove-Ext 10']);
	});

	it('define: the gateway /32 allow comes only after its extended deny', async () => {
		const r = await run(
			'define',
			{ ...base, memoryMb: 4096, cpus: 2, mac: '00155D000001', seedPath: null, diskPath: 'd', vmPath: 'v' },
			{ acls: goodAcls().filter((a) => !a.includes("'Allow'")), ext: [] }
		);
		expect(r.error).toBeNull();
		const ext10 = r.log.findIndex((l) => l.startsWith('Add-Ext') && l.includes('-Weight: 10'));
		const allow = r.log.findIndex((l) => l.startsWith('Add-Acl') && l.includes('-Action Allow'));
		expect(ext10).toBeGreaterThanOrEqual(0);
		expect(ext10).toBeLessThan(allow);
	});

	it('define: a rule that does not read back as set turns a RUNNING VM off and fails', async () => {
		const r = await run(
			'define',
			{ ...base, memoryMb: 4096, cpus: 2, mac: '00155D000001', seedPath: null, diskPath: 'd', vmPath: 'v' },
			{ vmState: 'Running', ext: [], extPort: 'some new spelling' }
		);
		expect(r.error).toContain('extended ACL weight 10 does not read back as it was set; the VM is off');
		expect(r.log.some((l) => l.startsWith('Stop-VM'))).toBe(true);
		// The rule it just set was NOT removed by the clean-up.
		expect(r.log.filter((l) => l.startsWith('Remove-Ext'))).toEqual([]);
	});

	it('start: COM1 gets the new pipe name before the VM starts', async () => {
		const pipe = '\\\\.\\pipe\\everworks-vm-t-0123456789abcdef';
		const r = await run('start', { name: 'ewvm-t', pipe }, {});
		expect(r.log).toEqual([`Set-VMComPort ${pipe}`, 'Start-VM']);
		expect(r.result).toMatchObject({ pipe });
	});

	it('destroy: the shared switch stays while another VM uses it', async () => {
		const r = await run(
			'destroy',
			{ name: 'ewvm-t', switch: 'EverWorks-VM', last: true },
			{ otherSwitchVms: ['ewvm-other'] }
		);
		expect(r.log).toEqual(['Remove-VM']);
		expect(String((r.result?.log as string[]).at(-1))).toContain('ewvm-other still use it');
	});
});
