/**
 * Fenced VM (FL-21, plan §5.1) — the PowerShell side of the Hyper-V backend, as one script with one function per
 * operation. ASCII only and Windows PowerShell 5.1 syntax (NFR-5). Parameters arrive in a JSON file (no value is ever
 * pasted into script text); the result is the last stdout line, `EWVM-RESULT <json>`; a failure exits 1 with
 * `EWVM-ERROR <message>`.
 *
 * The fence is a port of Ever's proven homelab builder (`build-ewfleet-vm.ps1`, 2026-11-21):
 *  - NAT alone does not fence: WinNAT forwards guest traffic anywhere, the host's own addresses included, and a
 *    guest firewall can be switched off by root in the guest. So the switch PORT of the VM carries basic ACLs that
 *    deny every private, CGNAT, link-local and IPv6 range and every public address of the host, both directions.
 *  - IP port ACLs also filter ARP: the gateway /32 is ALLOWED (the more specific ACL wins), and an EXTENDED ACL at
 *    weight 10 then drops every IP packet to it, because traffic to the host's LAN address leaves WinNAT with the
 *    host's own source address and no host firewall rule can match it.
 *  - The LLM gateway exception: extended weight 11 denies every IP packet to that address, weight 20 allows TCP to
 *    its one port, and only THEN a basic /32 allow opens the address (without the pair it opened every port).
 *  - The host firewall rule (inbound from the VM subnet: block) is a second layer only. The homelab builder split it
 *    around the LLM gateway; this port does not, because guest traffic to the host's LAN address arrives with the
 *    host's own source and the rule never matches it (2026-11-21). Should a Windows build ever match it, the
 *    exception fails CLOSED and the fence test reports the gateway as unreachable.
 */

export const HYPERV_SCRIPT_VERSION = 1;

export const INTEGRATION_SERVICES_OFF: Readonly<Record<string, string>> = Object.freeze({
	'6C09BB55-D683-4DA0-8931-C9BF705F6480': 'Guest Service Interface',
	'2A34B1C2-FD73-4043-8A5B-DD2159BC743F': 'Key-Value Pair Exchange',
	'5CED1297-4598-4915-A5FC-AD21BB4D02A4': 'VSS'
});

export function hypervScript(): string {
	const guids = Object.keys(INTEGRATION_SERVICES_OFF)
		.map((g) => `'${g}'`)
		.join(', ');
	return `# Ever Works fenced VM (FL-21): Hyper-V operations, written and run by ever-works-node vm (elevated).
# ASCII only, Windows PowerShell 5.1. Version ${HYPERV_SCRIPT_VERSION}.
param([Parameter(Mandatory = $true)][string]$Op, [Parameter(Mandatory = $true)][string]$ParamsFile)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$P = [System.IO.File]::ReadAllText($ParamsFile) | ConvertFrom-Json
$OffIds = @(${guids})

function Out-Result($obj) { Write-Output ('EWVM-RESULT ' + ($obj | ConvertTo-Json -Compress -Depth 6)) }

function Op-Check {
  $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  $edition = (Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion' -ErrorAction SilentlyContinue).EditionID
  $cmdlets = [bool](Get-Command Get-VM -ErrorAction SilentlyContinue)
  $vmms = $null; $svc = Get-Service vmms -ErrorAction SilentlyContinue; if ($svc) { $vmms = [string]$svc.Status }
  $feature = $null
  if ($isAdmin) { try { $feature = [string](Get-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V -ErrorAction Stop).State } catch { $feature = $null } }
  $free = $null
  try { $q = Split-Path -Qualifier $P.root; $free = [double](Get-CimInstance Win32_LogicalDisk -Filter ("DeviceID='" + $q + "'")).FreeSpace } catch { $free = $null }
  Out-Result @{ isAdmin = $isAdmin; editionId = [string]$edition; cmdlets = $cmdlets; vmms = $vmms; feature = $feature; freeBytes = $free }
}

function Op-HostNetwork {
  $addrs = @(Get-NetIPAddress -ErrorAction SilentlyContinue | ForEach-Object { ($_.IPAddress -replace '%.*$', '') } | Where-Object { $_ -and $_ -notlike '127.*' -and $_ -ne '::1' })
  $gws = @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | ForEach-Object { $_.NextHop } | Where-Object { $_ -and $_ -ne '0.0.0.0' })
  $dns = @(Get-DnsClientServerAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | ForEach-Object { $_.ServerAddresses } | Where-Object { $_ })
  Out-Result @{ addresses = $addrs; gateways = $gws; dns = $dns }
}

function Get-PrefixRange([string]$cidr) {
  $parts = $cidr.Split('/'); $b = ([System.Net.IPAddress]::Parse($parts[0])).GetAddressBytes(); [Array]::Reverse($b)
  $n = [BitConverter]::ToUInt32($b, 0); $len = [int]$parts[1]
  $mask = if ($len -eq 0) { [uint32]0 } else { [uint32]([uint32]::MaxValue -shl (32 - $len)) }
  $first = $n -band $mask; $last = $first -bor (-bnot $mask -band [uint32]::MaxValue)
  return @([uint32]$first, [uint32]$last)
}

function Op-SharedFence {
  $log = @()
  $sw = Get-VMSwitch -Name $P.switch -ErrorAction SilentlyContinue
  if (-not $sw) { New-VMSwitch -SwitchName $P.switch -SwitchType Internal | Out-Null; $log += "created Internal vSwitch $($P.switch)" }
  $ad = Get-NetAdapter -Name ("vEthernet (" + $P.switch + ")")
  if (-not (Get-NetIPAddress -InterfaceIndex $ad.ifIndex -IPAddress $P.hostIp -ErrorAction SilentlyContinue)) {
    New-NetIPAddress -IPAddress $P.hostIp -PrefixLength $P.prefix -InterfaceIndex $ad.ifIndex | Out-Null
    $log += "host address $($P.hostIp)/$($P.prefix) on vEthernet ($($P.switch))"
  }
  $nat = Get-NetNat -Name $P.switch -ErrorAction SilentlyContinue
  if (-not $nat) {
    $mine = Get-PrefixRange $P.subnet
    foreach ($other in @(Get-NetNat -ErrorAction SilentlyContinue)) {
      $r = Get-PrefixRange $other.InternalIPInterfaceAddressPrefix
      if ($r[0] -le $mine[1] -and $mine[0] -le $r[1]) { throw "the NAT network $($other.Name) ($($other.InternalIPInterfaceAddressPrefix)) overlaps $($P.subnet): pass --subnet with a free private /24" }
    }
    try { New-NetNat -Name $P.switch -InternalIPInterfaceAddressPrefix $P.subnet | Out-Null }
    catch {
      $names = (@(Get-NetNat -ErrorAction SilentlyContinue | ForEach-Object { $_.Name + ' (' + $_.InternalIPInterfaceAddressPrefix + ')' }) -join ', ')
      throw "New-NetNat failed ($($_.Exception.Message)); existing NAT networks: $names. Older Windows builds allow only one."
    }
    $log += "NAT $($P.switch) for $($P.subnet)"
  }
  Disable-NetAdapterBinding -Name $ad.Name -ComponentID ms_tcpip6 -ErrorAction SilentlyContinue
  $fw = 'EverWorksVM-Block-Guest-To-Host-' + $P.switch
  if (-not (Get-NetFirewallRule -Name $fw -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -Name $fw -DisplayName ("Ever Works fenced VMs (" + $P.subnet + ") -> this PC: blocked") -Direction Inbound -Action Block -RemoteAddress $P.subnet -Profile Any | Out-Null
    $log += "host firewall: inbound from $($P.subnet) blocked (second layer)"
  }
  Out-Result @{ log = $log }
}

function Set-ExtAcl([string]$vm, [int]$weight, [string]$action, [string]$ip, [string]$port, [string]$proto) {
  $cur = @(Get-VMNetworkAdapterExtendedAcl -VMName $vm | Where-Object { $_.Weight -eq $weight -and [string]$_.Direction -eq 'Outbound' })
  $want = if ($port) { $port } else { 'ANY' }; $wantProto = if ($proto) { $proto } else { 'ANY' }
  $same = $cur | Where-Object { [string]$_.Action -eq $action -and [string]$_.RemoteIPAddress -eq $ip -and [string]$_.RemotePort -eq $want -and [string]$_.Protocol -eq $wantProto }
  if ($same) { return }
  $cur | Remove-VMNetworkAdapterExtendedAcl
  $a = @{ VMName = $vm; Weight = $weight; Action = $action; Direction = 'Outbound'; RemoteIPAddress = $ip }
  if ($port) { $a.RemotePort = $port; $a.Protocol = $proto }
  Add-VMNetworkAdapterExtendedAcl @a
}

function Has-Acl([string]$vm, [string]$action, [string]$cidr) {
  $bare = $cidr -replace '/32$', '' -replace '/128$', ''
  return [bool](Get-VMNetworkAdapterAcl -VMName $vm | Where-Object { [string]$_.Action -eq $action -and ([string]$_.RemoteAddress -eq $cidr -or [string]$_.RemoteAddress -eq $bare) })
}

function Op-Define {
  $log = @()
  $vm = Get-VM -Name $P.name -ErrorAction SilentlyContinue
  if (-not $vm) {
    New-VM -Name $P.name -Generation 2 -MemoryStartupBytes ([int64]$P.memoryMb * 1MB) -VHDPath $P.diskPath -SwitchName $P.switch -Path $P.vmPath | Out-Null
    $log += "created Gen2 VM $($P.name)"
  }
  if ((Get-VM -Name $P.name).State -eq 'Off') {
    Set-VM -Name $P.name -StaticMemory -MemoryStartupBytes ([int64]$P.memoryMb * 1MB) -ProcessorCount $P.cpus -CheckpointType Disabled -AutomaticCheckpointsEnabled $false -AutomaticStartAction Nothing -AutomaticStopAction ShutDown
    Set-VMFirmware -VMName $P.name -EnableSecureBoot On -SecureBootTemplate MicrosoftUEFICertificateAuthority
    Set-VMNetworkAdapter -VMName $P.name -StaticMacAddress $P.mac
    Set-VMComPort -VMName $P.name -Number 1 -Path $P.pipe
    $dvd = @(Get-VMDvdDrive -VMName $P.name)
    if ($P.seedPath) {
      if ($dvd.Count -eq 0) { Add-VMDvdDrive -VMName $P.name -Path $P.seedPath } else { Set-VMDvdDrive -VMName $P.name -ControllerNumber $dvd[0].ControllerNumber -ControllerLocation $dvd[0].ControllerLocation -Path $P.seedPath }
    }
    Set-VMFirmware -VMName $P.name -FirstBootDevice (Get-VMHardDiskDrive -VMName $P.name | Select-Object -First 1)
  }
  Set-VM -Name $P.name -AutomaticStopAction ShutDown -ErrorAction SilentlyContinue
  Set-VMNetworkAdapter -VMName $P.name -DhcpGuard On -RouterGuard On -MacAddressSpoofing Off
  foreach ($svc in Get-VMIntegrationService -VMName $P.name) {
    $guid = ($svc.Id -split '\\\\')[-1].ToUpper()
    if ($OffIds -contains $guid -and $svc.Enabled) { Disable-VMIntegrationService -VMIntegrationService $svc; $log += "integration service off: $($svc.Name)" }
  }
  $failed = @()
  foreach ($cidr in $P.deny) {
    if (Has-Acl $P.name 'Deny' $cidr) { continue }
    try { Add-VMNetworkAdapterAcl -VMName $P.name -RemoteIPAddress $cidr -Direction Both -Action Deny }
    catch { $failed += "$cidr ($($_.Exception.Message))" }
  }
  if ($failed.Count -gt 0) { throw ("port ACL deny refused: " + ($failed -join '; ')) }
  if (-not (Has-Acl $P.name 'Allow' ($P.gateway + '/32'))) { Add-VMNetworkAdapterAcl -VMName $P.name -RemoteIPAddress $P.gateway -Direction Both -Action Allow }
  Set-ExtAcl $P.name 10 'Deny' $P.gateway $null $null
  if ($P.llmIp) {
    Set-ExtAcl $P.name 11 'Deny' $P.llmIp $null $null
    Set-ExtAcl $P.name 20 'Allow' $P.llmIp ([string]$P.llmPort) 'TCP'
    if (-not (Has-Acl $P.name 'Allow' ($P.llmIp + '/32'))) { Add-VMNetworkAdapterAcl -VMName $P.name -RemoteIPAddress $P.llmIp -Direction Both -Action Allow }
  }
  $log += ("switch port ACLs: deny " + ($P.deny -join ', ') + "; allow $($P.gateway)/32 (ARP), extended deny of every IP packet to it")
  Out-Result @{ log = $log }
}

function Op-Verify {
  $f = @()
  if (-not (Get-VMSwitch -Name $P.switch -ErrorAction SilentlyContinue)) { $f += "vSwitch $($P.switch) is missing" }
  if (-not (Get-NetNat -Name $P.switch -ErrorAction SilentlyContinue)) { $f += "NAT $($P.switch) is missing" }
  $vm = Get-VM -Name $P.name -ErrorAction SilentlyContinue
  if (-not $vm) { $f += "VM $($P.name) is missing"; Out-Result @{ findings = $f }; return }
  foreach ($cidr in $P.deny) { if (-not (Has-Acl $P.name 'Deny' $cidr)) { $f += "port ACL deny $cidr is missing" } }
  if (-not (Has-Acl $P.name 'Allow' ($P.gateway + '/32'))) { $f += "port ACL allow $($P.gateway)/32 is missing" }
  $ext = @(Get-VMNetworkAdapterExtendedAcl -VMName $P.name)
  if (-not ($ext | Where-Object { $_.Weight -eq 10 -and [string]$_.Action -eq 'Deny' -and [string]$_.RemoteIPAddress -eq $P.gateway })) { $f += "extended ACL weight 10 (deny every IP to $($P.gateway)) is missing" }
  $allowIps = @(Get-VMNetworkAdapterAcl -VMName $P.name | Where-Object { [string]$_.Action -eq 'Allow' } | ForEach-Object { ([string]$_.RemoteAddress) -replace '/32$', '' })
  foreach ($ip in $allowIps) { if ($ip -ne $P.gateway -and $ip -ne $P.llmIp) { $f += "unexpected port ACL allow $ip" } }
  if ($P.llmIp) {
    if (-not ($ext | Where-Object { $_.Weight -eq 11 -and [string]$_.Action -eq 'Deny' -and [string]$_.RemoteIPAddress -eq $P.llmIp })) { $f += "extended ACL weight 11 (deny $($P.llmIp)) is missing" }
    if (-not ($ext | Where-Object { $_.Weight -eq 20 -and [string]$_.Action -eq 'Allow' -and [string]$_.RemotePort -eq [string]$P.llmPort })) { $f += "extended ACL weight 20 (allow TCP $($P.llmPort)) is missing" }
  }
  foreach ($svc in Get-VMIntegrationService -VMName $P.name) {
    $guid = ($svc.Id -split '\\\\')[-1].ToUpper()
    if ($OffIds -contains $guid -and $svc.Enabled) { $f += "integration service $($svc.Name) is on" }
  }
  if ([string]$vm.AutomaticStopAction -ne 'ShutDown') { $f += "automatic stop action is $($vm.AutomaticStopAction) (Save writes guest memory to disk)" }
  $na = Get-VMNetworkAdapter -VMName $P.name | Select-Object -First 1
  if ($na.SwitchName -ne $P.switch) { $f += "the network adapter is on $($na.SwitchName), not $($P.switch)" }
  if ([string]$na.MacAddressSpoofing -ne 'Off' -or [string]$na.DhcpGuard -ne 'On' -or [string]$na.RouterGuard -ne 'On') { $f += 'MAC spoofing / DHCP guard / router guard not as required' }
  Out-Result @{ findings = $f }
}

function Op-ConvertVhd { Convert-VHD -Path $P.src -DestinationPath $P.dest -VHDType Dynamic; Out-Result @{ ok = $true } }

function Op-CopyResize {
  Copy-Item -LiteralPath $P.base -Destination $P.dest
  if ((Get-VHD -Path $P.dest).Size -lt [int64]$P.sizeBytes) { Resize-VHD -Path $P.dest -SizeBytes ([int64]$P.sizeBytes) }
  Out-Result @{ ok = $true }
}

function Op-Start { Start-VM -Name $P.name; Out-Result @{ ok = $true } }
function Op-Autostart { if ($P.on) { Set-VM -Name $P.name -AutomaticStartAction Start -AutomaticStartDelay 0 } else { Set-VM -Name $P.name -AutomaticStartAction Nothing }; Out-Result @{ ok = $true } }
function Op-Stop {
  $vm = Get-VM -Name $P.name -ErrorAction SilentlyContinue
  if ($vm -and $vm.State -ne 'Off') { if ($P.force) { Stop-VM -Name $P.name -TurnOff -Force } else { Stop-VM -Name $P.name -Force } }
  Out-Result @{ ok = $true }
}
function Op-Status { $vm = Get-VM -Name $P.name -ErrorAction SilentlyContinue; $s = if ($vm) { [string]$vm.State } else { 'Missing' }; Out-Result @{ state = $s } }
function Op-DetachSeed { foreach ($d in @(Get-VMDvdDrive -VMName $P.name -ErrorAction SilentlyContinue)) { Set-VMDvdDrive -VMName $P.name -ControllerNumber $d.ControllerNumber -ControllerLocation $d.ControllerLocation -Path $null }; Out-Result @{ ok = $true } }
function Op-Destroy {
  $log = @()
  $vm = Get-VM -Name $P.name -ErrorAction SilentlyContinue
  if ($vm) { if ($vm.State -ne 'Off') { Stop-VM -Name $P.name -TurnOff -Force }; Remove-VM -Name $P.name -Force; $log += "removed VM $($P.name)" }
  if ($P.last) {
    if (Get-NetNat -Name $P.switch -ErrorAction SilentlyContinue) { Remove-NetNat -Name $P.switch -Confirm:$false; $log += "removed NAT $($P.switch)" }
    if (Get-VMSwitch -Name $P.switch -ErrorAction SilentlyContinue) { Remove-VMSwitch -Name $P.switch -Force; $log += "removed vSwitch $($P.switch)" }
    $fw = 'EverWorksVM-Block-Guest-To-Host-' + $P.switch
    if (Get-NetFirewallRule -Name $fw -ErrorAction SilentlyContinue) { Remove-NetFirewallRule -Name $fw; $log += "removed firewall rule $fw" }
  }
  Out-Result @{ log = $log }
}
function Op-GuestCommunicationServices {
  $k = 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Virtualization\\GuestCommunicationServices'
  $names = @(); if (Test-Path $k) { $names = @(Get-ChildItem $k | ForEach-Object { $_.PSChildName + ' ' + [string](Get-ItemProperty $_.PSPath).ElementName }) }
  Out-Result @{ services = $names }
}

try {
  switch ($Op) {
    'check' { Op-Check } 'host-network' { Op-HostNetwork } 'shared-fence' { Op-SharedFence } 'define' { Op-Define }
    'verify' { Op-Verify } 'convert-vhd' { Op-ConvertVhd } 'copy-resize' { Op-CopyResize } 'start' { Op-Start }
    'autostart' { Op-Autostart } 'stop' { Op-Stop } 'status' { Op-Status } 'detach-seed' { Op-DetachSeed }
    'destroy' { Op-Destroy } 'gcs' { Op-GuestCommunicationServices }
    default { throw "unknown operation $Op" }
  }
} catch {
  Write-Output ('EWVM-ERROR ' + ($_.Exception.Message -replace '[\\r\\n]+', ' '))
  exit 1
}
`;
}

/** NFR-5: a Windows PowerShell 5.1 script must be pure ASCII. */
export function isAscii(text: string): boolean {
	return /^[\x00-\x7f]*$/.test(text);
}
