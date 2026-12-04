/**
 * Fenced VM (FL-21, plan §5.1) — the PowerShell side of the Hyper-V backend, as one script with one function per
 * operation. ASCII only and Windows PowerShell 5.1 syntax (NFR-5). The script and its parameters reach PowerShell
 * on STDIN, never through a file: a fixed bootstrap (`-EncodedCommand`) reads the first line as JSON
 * (`{"op": ..., "p": {...}}`, no value is ever pasted into script text) and runs the rest as the script. Nothing
 * executed elevated is read from disk, so no other user can plant or swap it. The result is the last stdout line,
 * `EWVM-RESULT <json>`; a failure exits 1 with `EWVM-ERROR <message>`.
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

export const HYPERV_SCRIPT_VERSION = 2;

export const INTEGRATION_SERVICES_OFF: Readonly<Record<string, string>> = Object.freeze({
	'6C09BB55-D683-4DA0-8931-C9BF705F6480': 'Guest Service Interface',
	'2A34B1C2-FD73-4043-8A5B-DD2159BC743F': 'Key-Value Pair Exchange',
	'5CED1297-4598-4915-A5FC-AD21BB4D02A4': 'VSS'
});

/**
 * The only command line PowerShell gets. It reads all of stdin, keeps the first line (the JSON parameters) in a
 * global, and runs the rest as a script block. UTF-8 output, no progress records on stderr.
 */
export const HYPERV_BOOTSTRAP =
	"$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; " +
	"$t = [Console]::In.ReadToEnd(); $i = $t.IndexOf([char]10); if ($i -lt 1) { Write-Output 'EWVM-ERROR no input'; exit 1 }; " +
	'$global:EwvmIn = $t.Substring(0, $i); & ([scriptblock]::Create($t.Substring($i + 1)))';

/** `-EncodedCommand` takes base64 of UTF-16LE. */
export function hypervEncodedBootstrap(): string {
	return Buffer.from(HYPERV_BOOTSTRAP, 'utf16le').toString('base64');
}

/** The stdin of one operation: its parameters as one ASCII JSON line (non-ASCII escaped), then the script. */
export function hypervInput(op: string, params: Record<string, unknown>): string {
	const json = JSON.stringify({ op, p: params }).replace(
		/[\u007f-\uffff]/g,
		(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`
	);
	return `${json}\n${hypervScript()}`;
}

export function hypervScript(): string {
	const guids = Object.keys(INTEGRATION_SERVICES_OFF)
		.map((g) => `'${g}'`)
		.join(', ');
	return `# Ever Works fenced VM (FL-21): Hyper-V operations, sent on stdin and run by ever-works-node vm (elevated).
# ASCII only, Windows PowerShell 5.1. Version ${HYPERV_SCRIPT_VERSION}.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$In = $global:EwvmIn | ConvertFrom-Json
$Op = [string]$In.op
$P = $In.p
$OffIds = @(${guids})

function Out-Result($obj) { Write-Output ('EWVM-RESULT ' + ($obj | ConvertTo-Json -Compress -Depth 6)) }

# The VM root: Administrators own it, and only Administrators and SYSTEM may use it. OWNER RIGHTS (OW) gets read
# permissions only, so an owner who is not an Administrator (a file written by an elevated user whose default owner
# is that user) cannot change the permissions of what it owns.
$RootSddl = 'O:BAD:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;RC;;;OW)'
$TrustedSids = @('S-1-5-32-544', 'S-1-5-18') + @($P.extraTrusted | Where-Object { $_ })
$TrustedOwners = $TrustedSids + @('S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')

# Hyper-V refuses a compressed (or sparse, or encrypted) virtual disk: 0xC03A001A. NTFS compression of a folder is
# inherited by everything created in it, and some computers compress their whole system drive. So the root, and
# everything in it, is kept uncompressed (compact /u also marks each folder so new files stay uncompressed).
function Clear-Compression([string]$path) {
  if (-not $path -or -not (Test-Path -LiteralPath $path)) { return }
  $compact = Join-Path $env:SystemRoot 'System32\\compact.exe'
  $it = Get-Item -LiteralPath $path -Force
  if ($it.PSIsContainer) {
    $null = & $compact /u /s:$path /i /q 2>&1
    $null = & $compact /u $path /i /q 2>&1
  } elseif (($it.Attributes -band [System.IO.FileAttributes]::Compressed) -ne 0) {
    $null = & $compact /u $path /i /q 2>&1
  }
}

# Hyper-V would only say 0xC03A001A: say what is wrong and how to fix it instead.
function Assert-Uncompressed([string]$path) {
  if (((Get-Item -LiteralPath $path -Force).Attributes -band [System.IO.FileAttributes]::Compressed) -ne 0) {
    throw ($path + ' is still NTFS-compressed, and Hyper-V refuses a compressed virtual disk. As administrator: compact /u "' + $path + '"')
  }
}

function Op-Uncompress { Clear-Compression $P.root; Out-Result @{ compressed = [bool]((Get-Item -LiteralPath $P.root -Force).Attributes -band [System.IO.FileAttributes]::Compressed) } }

function Op-MakeRoot {
  # Folders above the root that do not exist yet get the root's own permissions, set as each is created: owned by
  # Administrators and nothing inherited, so no CREATOR OWNER entry can turn into an entry for the user, whatever
  # this computer's default owner for an administrator's objects is (check-ancestors would refuse them otherwise).
  $sd = New-Object System.Security.AccessControl.DirectorySecurity
  $sd.SetSecurityDescriptorSddlForm($RootSddl)
  # (Never a one-letter p here: PowerShell names ignore case, so it would hide the parameters, $P.)
  $missing = @(); $dir = Split-Path -Parent $P.root
  while ($dir -and -not (Test-Path -LiteralPath $dir)) { $missing = @($dir) + $missing; $dir = Split-Path -Parent $dir }
  foreach ($m in $missing) { [void][System.IO.Directory]::CreateDirectory($m, $sd) }
  [void][System.IO.Directory]::CreateDirectory($P.root, $sd)
  Clear-Compression $P.root
  Out-Result @{ ok = $true }
}

# Folders above the root: whoever owns one, or may delete, rename or re-permission it, could swap the root.
function Op-CheckAncestors {
  $f = @()
  foreach ($dir in @($P.paths)) {
    if (-not (Test-Path -LiteralPath $dir)) { continue }
    # GENERIC_ALL, WRITE_OWNER, WRITE_DAC, DELETE_CHILD, and DELETE except on a drive root (which cannot be renamed).
    $danger = if ([System.IO.Path]::GetPathRoot($dir) -eq $dir) { [int64]0x100C0040 } else { [int64]0x100D0040 }
    $it = Get-Item -LiteralPath $dir -Force
    if (($it.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { $f += "$dir is a link"; continue }
    $acl = Get-Acl -LiteralPath $dir
    $owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
    if ($TrustedOwners -notcontains $owner) { $f += "$dir belongs to $($acl.Owner)" }
    foreach ($r in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
      if ([string]$r.AccessControlType -ne 'Allow') { continue }
      if (([int]$r.PropagationFlags -band 2) -ne 0) { continue }
      $sid = $r.IdentityReference.Value
      if ($TrustedOwners -contains $sid) { continue }
      if (([int64]$r.FileSystemRights -band $danger) -ne 0) { $f += "$dir lets $sid delete, rename or re-permission it" }
    }
  }
  Out-Result @{ findings = @($f) }
}

# Everything in the root, the root included: no links, no access for anyone else, Administrators or SYSTEM as owner
# (or an owner whose rights OWNER RIGHTS cuts to reading the permissions).
function Op-InspectRoot {
  $f = @()
  $stack = New-Object System.Collections.Stack
  $stack.Push((Get-Item -LiteralPath $P.root -Force))
  $n = 0
  while ($stack.Count -gt 0) {
    $it = $stack.Pop(); $n++
    if ($n -gt 20000) { $f += "more than 20000 items in $($P.root)"; break }
    if (($it.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { $f += "$($it.FullName) is a link"; continue }
    $acl = Get-Acl -LiteralPath $it.FullName
    $limited = $false
    foreach ($r in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
      if ([string]$r.AccessControlType -ne 'Allow') { continue }
      $sid = $r.IdentityReference.Value
      if ($sid -eq 'S-1-3-4') {
        if (([int64]$r.FileSystemRights -band (-bnot [int64]0x20000)) -eq 0) { $limited = $true } else { $f += "$($it.FullName) gives its owner more than reading its permissions" }
        continue
      }
      # NT VIRTUAL MACHINE\<VM Id> (and the Virtual Machines group): Hyper-V grants the VM's worker its disk, seed
      # and configuration. No user can act as those accounts. Access only: never accepted as an owner.
      if ($sid -match '^S-1-5-83-(0|1-[0-9]+-[0-9]+-[0-9]+-[0-9]+)$') { continue }
      # Capability SIDs (Hyper-V adds S-1-15-3-1024-...): they only narrow what an app-sandboxed process may do,
      # and never grant a user anything on their own. CREATOR OWNER as an inherit-only template: what it grants goes
      # to the owner of a new item, and every owner is checked below.
      if ($sid -like 'S-1-15-3-*') { continue }
      if ($sid -eq 'S-1-3-0' -and ([int]$r.PropagationFlags -band 2) -ne 0) { continue }
      if ($TrustedSids -notcontains $sid) { $f += "$($it.FullName) gives access to $sid" }
    }
    $owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
    if ($TrustedSids -notcontains $owner -and -not ($limited -and $n -gt 1)) { $f += "$($it.FullName) belongs to $($acl.Owner)" }
    if ($n -eq 1 -and -not $acl.AreAccessRulesProtected) { $f += "$($P.root) takes access from the folder above it" }
    if ($it.PSIsContainer) { foreach ($c in @(Get-ChildItem -LiteralPath $it.FullName -Force)) { $stack.Push($c) } }
  }
  Out-Result @{ findings = @($f | Select-Object -First 20) }
}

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

function Test-Overlap([string]$a, [string]$b) {
  $x = Get-PrefixRange $a; $y = Get-PrefixRange $b
  return ($x[0] -le $y[1] -and $y[0] -le $x[1])
}

# The VMs connected to the switch, by name (the host's own vEthernet adapter is not one).
function Get-SwitchVMs {
  return @(Get-VMNetworkAdapter -All -ErrorAction SilentlyContinue | Where-Object { $_.SwitchName -eq $P.switch -and $_.VMName -and -not $_.IsManagementOs } | ForEach-Object { [string]$_.VMName } | Sort-Object -Unique)
}

function Op-SharedFence {
  $log = @()
  $known = @($P.known)
  $foreign = @(Get-SwitchVMs | Where-Object { $known -notcontains $_ })
  if ($foreign.Count -gt 0) { throw ("the switch " + $P.switch + " is used by " + ($foreign -join ', ') + ", which " + $P.root + " does not know: every fenced VM on this computer must use the same --dir") }
  $nat = Get-NetNat -Name $P.switch -ErrorAction SilentlyContinue
  if ($nat -and [string]$nat.InternalIPInterfaceAddressPrefix -ne $P.subnet) { throw "the NAT $($P.switch) is for $($nat.InternalIPInterfaceAddressPrefix), not $($P.subnet): use the same --subnet as the other fenced VMs (or none)" }
  $sw = Get-VMSwitch -Name $P.switch -ErrorAction SilentlyContinue
  if ($sw -and [string]$sw.SwitchType -ne 'Internal') { throw "the switch $($P.switch) is $($sw.SwitchType), not Internal" }
  if (-not $sw) { New-VMSwitch -SwitchName $P.switch -SwitchType Internal | Out-Null; $log += "created Internal vSwitch $($P.switch)" }
  $ad = Get-NetAdapter -Name ("vEthernet (" + $P.switch + ")")
  if (-not (Get-NetIPAddress -InterfaceIndex $ad.ifIndex -IPAddress $P.hostIp -ErrorAction SilentlyContinue)) {
    # A subnet this computer already uses would cut it off from that network.
    foreach ($a in @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.InterfaceIndex -ne $ad.ifIndex -and $_.IPAddress -notlike '169.254.*' })) {
      if (Test-Overlap ($a.IPAddress + '/' + $a.PrefixLength) $P.subnet) { throw "this computer's network $($a.IPAddress)/$($a.PrefixLength) ($($a.InterfaceAlias)) overlaps $($P.subnet): pass --subnet with a free private /24" }
    }
    foreach ($rt in @(Get-NetRoute -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.InterfaceIndex -ne $ad.ifIndex })) {
      $len = [int]($rt.DestinationPrefix.Split('/')[1])
      if ($len -lt 24 -or $len -eq 32) { continue }
      if (Test-Overlap $rt.DestinationPrefix $P.subnet) { throw "this computer routes $($rt.DestinationPrefix) through $($rt.InterfaceAlias), which overlaps $($P.subnet): pass --subnet with a free private /24" }
    }
    New-NetIPAddress -IPAddress $P.hostIp -PrefixLength $P.prefix -InterfaceIndex $ad.ifIndex | Out-Null
    $log += "host address $($P.hostIp)/$($P.prefix) on vEthernet ($($P.switch))"
  }
  if (-not $nat) {
    foreach ($other in @(Get-NetNat -ErrorAction SilentlyContinue)) {
      if (Test-Overlap $other.InternalIPInterfaceAddressPrefix $P.subnet) { throw "the NAT network $($other.Name) ($($other.InternalIPInterfaceAddressPrefix)) overlaps $($P.subnet): pass --subnet with a free private /24" }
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

# Hyper-V prints an address with or without /32, a port or protocol as ANY, empty, a name or a number.
function Norm-Ip([string]$a) { if (-not $a) { return '' }; return ($a.Trim() -replace '/32$', '' -replace '/128$', '') }
function Norm-Any([string]$v) {
  if (-not $v) { return 'ANY' }
  $t = $v.Trim().ToUpper()
  if ($t -eq 'ANY' -or $t -eq '*' -or $t -eq '0.0.0.0/0' -or $t -eq '::/0') { return 'ANY' }
  return $t
}
function Norm-Proto([string]$v) { $n = Norm-Any $v; if ($n -eq '6') { return 'TCP' }; if ($n -eq '17') { return 'UDP' }; return $n }

# The extended ACLs a fenced VM has, and nothing else: weight 10 drops every IP packet to the host's NAT address;
# with the LLM gateway, weight 11 drops every IP packet to it and weight 20 allows its one TCP port.
function Get-ExtWanted {
  $w = @(@{ w = 10; a = 'Deny'; ip = (Norm-Ip $P.gateway); port = 'ANY'; proto = 'ANY' })
  if ($P.llmIp) {
    $w += @{ w = 11; a = 'Deny'; ip = (Norm-Ip $P.llmIp); port = 'ANY'; proto = 'ANY' }
    $w += @{ w = 20; a = 'Allow'; ip = (Norm-Ip $P.llmIp); port = [string]$P.llmPort; proto = 'TCP' }
  }
  return ,$w
}
function Test-ExtMatch($r, $want) {
  return ([int]$r.Weight -eq $want.w -and [string]$r.Action -eq $want.a -and [string]$r.Direction -eq 'Outbound' -and (Norm-Ip ([string]$r.RemoteIPAddress)) -eq $want.ip -and (Norm-Any ([string]$r.RemotePort)) -eq $want.port -and (Norm-Proto ([string]$r.Protocol)) -eq $want.proto -and (Norm-Any ([string]$r.LocalIPAddress)) -eq 'ANY' -and (Norm-Any ([string]$r.LocalPort)) -eq 'ANY')
}
function Test-ExtWanted($r, $wanted) { foreach ($x in $wanted) { if (Test-ExtMatch $r $x) { return $true } }; return $false }

# Put one wanted extended ACL in place. Never fail open: a rule that must be REPLACED is replaced with the VM off,
# and any error leaves the VM off.
function Set-ExtAcl($want) {
  $cur = @(Get-VMNetworkAdapterExtendedAcl -VMName $P.name | Where-Object { [int]$_.Weight -eq $want.w -and [string]$_.Direction -eq 'Outbound' })
  if ($cur.Count -eq 1 -and (Test-ExtMatch $cur[0] $want)) { return $false }
  try {
    if ($cur.Count -gt 0 -and (Get-VM -Name $P.name).State -ne 'Off') { Stop-VM -Name $P.name -TurnOff -Force }
    $cur | Remove-VMNetworkAdapterExtendedAcl
    $a = @{ VMName = $P.name; Weight = $want.w; Action = $want.a; Direction = 'Outbound'; RemoteIPAddress = $want.ip }
    if ($want.port -ne 'ANY') { $a.RemotePort = $want.port; $a.Protocol = $want.proto }
    Add-VMNetworkAdapterExtendedAcl @a
  } catch {
    $v = Get-VM -Name $P.name -ErrorAction SilentlyContinue
    if ($v -and $v.State -ne 'Off') { Stop-VM -Name $P.name -TurnOff -Force -ErrorAction SilentlyContinue }
    throw ("extended ACL weight " + $want.w + " could not be set (" + $_.Exception.Message + "); the VM is off")
  }
  return $true
}

# A basic port ACL holds only when BOTH directions are covered (one rule for Both, or one per direction).
function Has-Acl([string]$vm, [string]$action, [string]$cidr) {
  $bare = Norm-Ip $cidr
  $rules = @(Get-VMNetworkAdapterAcl -VMName $vm | Where-Object { [string]$_.Action -eq $action -and (Norm-Ip ([string]$_.RemoteAddress)) -eq $bare })
  foreach ($d in @('Inbound', 'Outbound')) { if (-not ($rules | Where-Object { [string]$_.Direction -eq $d -or [string]$_.Direction -eq 'Both' })) { return $false } }
  return $true
}

function Op-Define {
  $log = @()
  $vm = Get-VM -Name $P.name -ErrorAction SilentlyContinue
  if (-not $vm) {
    New-VM -Name $P.name -Generation 2 -MemoryStartupBytes ([int64]$P.memoryMb * 1MB) -VHDPath $P.diskPath -SwitchName $P.switch -Path $P.vmPath | Out-Null
    $log += "created Gen2 VM $($P.name)"
  }
  $nas = @(Get-VMNetworkAdapter -VMName $P.name)
  if ($nas.Count -ne 1) { throw "VM $($P.name) has $($nas.Count) network adapters; a fenced VM has exactly one" }
  if ($nas[0].SwitchName -ne $P.switch) { Connect-VMNetworkAdapter -VMName $P.name -SwitchName $P.switch; $log += "network adapter moved to $($P.switch)" }
  if ((Get-VM -Name $P.name).State -eq 'Off') {
    Set-VM -Name $P.name -StaticMemory -MemoryStartupBytes ([int64]$P.memoryMb * 1MB) -ProcessorCount $P.cpus -CheckpointType Disabled -AutomaticCheckpointsEnabled $false -AutomaticStartAction Nothing -AutomaticStopAction ShutDown
    Set-VMFirmware -VMName $P.name -EnableSecureBoot On -SecureBootTemplate MicrosoftUEFICertificateAuthority
    Set-VMNetworkAdapter -VMName $P.name -StaticMacAddress $P.mac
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
  # Every allow comes AFTER the extended deny that limits it: never a moment with the address open.
  $wanted = Get-ExtWanted
  foreach ($x in $wanted) { if ($x.w -eq 10) { [void](Set-ExtAcl $x) } }
  if (-not (Has-Acl $P.name 'Allow' ($P.gateway + '/32'))) { Add-VMNetworkAdapterAcl -VMName $P.name -RemoteIPAddress $P.gateway -Direction Both -Action Allow }
  if ($P.llmIp) {
    foreach ($x in $wanted) { if ($x.w -ne 10) { [void](Set-ExtAcl $x) } }
    if (-not (Has-Acl $P.name 'Allow' ($P.llmIp + '/32'))) { Add-VMNetworkAdapterAcl -VMName $P.name -RemoteIPAddress $P.llmIp -Direction Both -Action Allow }
  }
  foreach ($r in @(Get-VMNetworkAdapterExtendedAcl -VMName $P.name)) {
    $slot = $false
    foreach ($x in $wanted) { if ([int]$r.Weight -eq $x.w -and [string]$r.Direction -eq 'Outbound') { $slot = $true } }
    if (-not $slot) { $r | Remove-VMNetworkAdapterExtendedAcl; $log += "removed an extended ACL the fence does not use (weight $($r.Weight), $($r.Direction) $($r.Action) $($r.RemoteIPAddress))" }
  }
  # Every wanted rule must read back exactly as set; if Hyper-V shows one differently, the VM must not run.
  $now = @(Get-VMNetworkAdapterExtendedAcl -VMName $P.name)
  foreach ($x in $wanted) {
    if (-not ($now | Where-Object { Test-ExtMatch $_ $x })) {
      $v = Get-VM -Name $P.name
      if ($v.State -ne 'Off') { Stop-VM -Name $P.name -TurnOff -Force }
      throw ("extended ACL weight " + $x.w + " does not read back as it was set; the VM is off")
    }
  }
  $log += ("switch port ACLs: deny " + ($P.deny -join ', ') + "; allow $($P.gateway)/32 (ARP), extended deny of every IP packet to it")
  Out-Result @{ log = $log }
}

function Op-Verify {
  $f = @()
  $sw = Get-VMSwitch -Name $P.switch -ErrorAction SilentlyContinue
  if (-not $sw) { $f += "vSwitch $($P.switch) is missing" } elseif ([string]$sw.SwitchType -ne 'Internal') { $f += "vSwitch $($P.switch) is $($sw.SwitchType), not Internal" }
  $nat = Get-NetNat -Name $P.switch -ErrorAction SilentlyContinue
  if (-not $nat) { $f += "NAT $($P.switch) is missing" } elseif ([string]$nat.InternalIPInterfaceAddressPrefix -ne $P.subnet) { $f += "NAT $($P.switch) is for $($nat.InternalIPInterfaceAddressPrefix), not $($P.subnet)" }
  $bind = Get-NetAdapterBinding -Name ("vEthernet (" + $P.switch + ")") -ComponentID ms_tcpip6 -ErrorAction SilentlyContinue
  if ($bind -and $bind.Enabled) { $f += "IPv6 is bound to vEthernet ($($P.switch))" }
  if (-not (Get-NetFirewallRule -Name ('EverWorksVM-Block-Guest-To-Host-' + $P.switch) -ErrorAction SilentlyContinue)) { $f += "host firewall rule EverWorksVM-Block-Guest-To-Host-$($P.switch) is missing" }
  $vm = Get-VM -Name $P.name -ErrorAction SilentlyContinue
  if (-not $vm) { $f += "VM $($P.name) is missing"; Out-Result @{ findings = $f }; return }
  $nas = @(Get-VMNetworkAdapter -VMName $P.name)
  if ($nas.Count -ne 1) { $f += "the VM has $($nas.Count) network adapters; a fenced VM has exactly one" }
  foreach ($na in $nas) {
    if ($na.SwitchName -ne $P.switch) { $f += "a network adapter is on $($na.SwitchName), not $($P.switch)" }
    if ([string]$na.MacAddressSpoofing -ne 'Off' -or [string]$na.DhcpGuard -ne 'On' -or [string]$na.RouterGuard -ne 'On') { $f += 'MAC spoofing / DHCP guard / router guard not as required' }
  }
  foreach ($cidr in $P.deny) { if (-not (Has-Acl $P.name 'Deny' $cidr)) { $f += "port ACL deny $cidr (both directions) is missing" } }
  if (-not (Has-Acl $P.name 'Allow' ($P.gateway + '/32'))) { $f += "port ACL allow $($P.gateway)/32 is missing" }
  $allowIps = @(Get-VMNetworkAdapterAcl -VMName $P.name | Where-Object { [string]$_.Action -eq 'Allow' } | ForEach-Object { Norm-Ip ([string]$_.RemoteAddress) })
  foreach ($ip in $allowIps) { if ($ip -ne (Norm-Ip $P.gateway) -and $ip -ne (Norm-Ip $P.llmIp)) { $f += "unexpected port ACL allow $ip" } }
  $wanted = Get-ExtWanted
  $ext = @(Get-VMNetworkAdapterExtendedAcl -VMName $P.name)
  foreach ($x in $wanted) {
    if (-not ($ext | Where-Object { Test-ExtMatch $_ $x })) { $f += ("extended ACL weight " + $x.w + " (" + $x.a + " " + $x.ip + " port " + $x.port + " " + $x.proto + ", outbound) is missing") }
  }
  foreach ($r in $ext) { if (-not (Test-ExtWanted $r $wanted)) { $f += "unexpected extended ACL weight $($r.Weight) ($($r.Action) $($r.Direction) $($r.RemoteIPAddress) port $($r.RemotePort))" } }
  foreach ($svc in Get-VMIntegrationService -VMName $P.name) {
    $guid = ($svc.Id -split '\\\\')[-1].ToUpper()
    if ($OffIds -contains $guid -and $svc.Enabled) { $f += "integration service $($svc.Name) is on" }
  }
  if ([string]$vm.AutomaticStopAction -ne 'ShutDown') { $f += "automatic stop action is $($vm.AutomaticStopAction) (Save writes guest memory to disk)" }
  Out-Result @{ findings = $f }
}

# Written under a temporary name and renamed when complete: a run that is killed never leaves a disk that looks done.
function Op-ConvertVhd {
  if (Test-Path -LiteralPath $P.tmp) { Remove-Item -LiteralPath $P.tmp -Force }
  Clear-Compression (Split-Path -Parent $P.dest)
  Clear-Compression $P.src
  Assert-Uncompressed $P.src
  Convert-VHD -Path $P.src -DestinationPath $P.tmp -VHDType Dynamic
  if (-not (Test-VHD -Path $P.tmp)) { throw "Convert-VHD wrote an unusable disk" }
  Move-Item -LiteralPath $P.tmp -Destination $P.dest -Force
  Out-Result @{ ok = $true }
}

function Op-CopyResize {
  if (Test-Path -LiteralPath $P.tmp) { Remove-Item -LiteralPath $P.tmp -Force }
  Clear-Compression (Split-Path -Parent $P.dest)
  Copy-Item -LiteralPath $P.base -Destination $P.tmp
  Clear-Compression $P.tmp
  Assert-Uncompressed $P.tmp
  if ((Get-VHD -Path $P.tmp).Size -lt [int64]$P.sizeBytes) { Resize-VHD -Path $P.tmp -SizeBytes ([int64]$P.sizeBytes) }
  Move-Item -LiteralPath $P.tmp -Destination $P.dest -Force
  Out-Result @{ ok = $true }
}

# COM1 gets a new random pipe name on every start, before the VM (and so Hyper-V's pipe) exists: a name nobody knew
# in advance cannot have been created first by another process to pose as the guest.
function Op-Start {
  $vm = Get-VM -Name $P.name
  if ($vm.State -eq 'Off') {
    Set-VMComPort -VMName $P.name -Number 1 -Path $P.pipe
    Start-VM -Name $P.name
  } elseif ($vm.State -ne 'Running') { Start-VM -Name $P.name }
  Out-Result @{ pipe = [string](Get-VMComPort -VMName $P.name -Number 1).Path; vmId = [string](Get-VM -Name $P.name).Id }
}
function Op-ComPath { Out-Result @{ pipe = [string](Get-VMComPort -VMName $P.name -Number 1).Path; vmId = [string](Get-VM -Name $P.name).Id } }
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
  # The switch, NAT and firewall rule are shared: they go only with the last VM that uses them, whatever its --dir.
  $users = @(Get-SwitchVMs | Where-Object { $_ -ne $P.name })
  if ($P.last -and $users.Count -eq 0) {
    if (Get-NetNat -Name $P.switch -ErrorAction SilentlyContinue) { Remove-NetNat -Name $P.switch -Confirm:$false; $log += "removed NAT $($P.switch)" }
    if (Get-VMSwitch -Name $P.switch -ErrorAction SilentlyContinue) { Remove-VMSwitch -Name $P.switch -Force; $log += "removed vSwitch $($P.switch)" }
    $fw = 'EverWorksVM-Block-Guest-To-Host-' + $P.switch
    if (Get-NetFirewallRule -Name $fw -ErrorAction SilentlyContinue) { Remove-NetFirewallRule -Name $fw; $log += "removed firewall rule $fw" }
  } elseif ($users.Count -gt 0) { $log += ("kept " + $P.switch + ": " + ($users -join ', ') + " still use it") }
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
    'destroy' { Op-Destroy } 'gcs' { Op-GuestCommunicationServices } 'com-path' { Op-ComPath }
    'make-root' { Op-MakeRoot } 'check-ancestors' { Op-CheckAncestors } 'inspect-root' { Op-InspectRoot }
    'uncompress' { Op-Uncompress }
    default { throw "unknown operation $Op" }
  }
} catch {
  Write-Output ('EWVM-ERROR ' + ($_.Exception.Message -replace '[\\r\\n]+', ' '))
  exit 1
}
`;
}

/**
 * The host end of a Hyper-V VM's serial line. Node cannot ask Windows who serves a named pipe, so this relay does:
 * it connects to the pipe, refuses unless `GetNamedPipeServerProcessId` names the VM's own worker process
 * (`vmwp.exe` from System32, running as the VM's own account, its command line carrying the VM's Id), prints `EWVM-SERIAL-OK`, then copies bytes both ways
 * between its stdin/stdout and the pipe. A process that created the pipe first to pose as the guest is refused
 * before anything (the enrollment token above all) is sent. Parameters come in the environment: `EWVM_PIPE_NAME`,
 * `EWVM_ALLOW` (`exe|owner SID|command-line needle;...`): Hyper-V's own servers, which no user can run as or steer:
 * `%SystemRoot%\System32\vmwp.exe` as the VM's own account (`hypervVmSid`, the VM Id in its command line), or
 * `%SystemRoot%\System32\vmcompute.exe` as SYSTEM (Windows 10 serves COM pipes from the Host Compute Service: seen
 * on EVERDESK4). A renamed or hollowed-out program can copy a name and a command line, not those accounts. Specs pass
 * their own server.
 */
export const HYPERV_SERIAL_RELAY = [
	"$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'",
	'$out = [Console]::OpenStandardOutput()',
	'function Say([string]$t) { $b = [Text.Encoding]::ASCII.GetBytes($t + [char]10); $out.Write($b, 0, $b.Length); $out.Flush() }',
	'try {',
	'  Add-Type -TypeDefinition \'using System; using System.Runtime.InteropServices; public static class EwvmPipe { [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid); }\'',
	"  $c = New-Object System.IO.Pipes.NamedPipeClientStream('.', $env:EWVM_PIPE_NAME, [System.IO.Pipes.PipeDirection]::InOut, [System.IO.Pipes.PipeOptions]::Asynchronous)",
	'  $c.Connect(10000)',
	'  [uint32]$spid = 0',
	"  if (-not [EwvmPipe]::GetNamedPipeServerProcessId($c.SafePipeHandle.DangerousGetHandle(), [ref]$spid)) { throw 'GetNamedPipeServerProcessId failed' }",
	"  $proc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $spid)",
	"  $owner = ''; if ($proc) { $owner = [string](Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid).Sid }",
	'  $ok = $false',
	"  if ($proc) { foreach ($a in ($env:EWVM_ALLOW -split ';')) { $x = $a -split '\\|'; if ($x.Count -eq 3 -and [string]$proc.ExecutablePath -eq $x[0] -and $owner -eq $x[1] -and ($x[2] -eq '' -or [string]$proc.CommandLine -like ('*' + $x[2] + '*'))) { $ok = $true } } }",
	"  if (-not $ok) { throw ('the serial pipe is served by ' + [string]$proc.ExecutablePath + ' as ' + $owner + ' (pid ' + $spid + '), not the worker process of this VM') }",
	"  Say 'EWVM-SERIAL-OK'",
	'  $in = [Console]::OpenStandardInput()',
	'  $t1 = $c.CopyToAsync($out); $t2 = $in.CopyToAsync($c)',
	'  [void][System.Threading.Tasks.Task]::WaitAny(@($t1, $t2))',
	'  $c.Dispose()',
	'} catch {',
	"  Say ('EWVM-SERIAL-ERROR ' + ($_.Exception.Message -replace '[\\r\\n]+', ' '))",
	'  exit 1',
	'}'
].join('\n');

export function hypervSerialRelayEncoded(): string {
	return Buffer.from(HYPERV_SERIAL_RELAY, 'utf16le').toString('base64');
}

/** NFR-5: a Windows PowerShell 5.1 script must be pure ASCII. */
export function isAscii(text: string): boolean {
	return /^[\x00-\x7f]*$/.test(text);
}
