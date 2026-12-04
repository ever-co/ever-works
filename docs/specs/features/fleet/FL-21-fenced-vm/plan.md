# FL-21 — Fenced VM · Implementation plan

> How [`spec.md`](./spec.md) gets built. Every path below was opened at `origin/develop` `fd42f7dad`.

**Epic ID:** `FL-21-fenced-vm`
**Spec:** [`./spec.md`](./spec.md) · **Tasks:** [`./tasks.md`](./tasks.md)
**Status:** `Draft`
**Created:** 2026-12-04
**Last updated:** 2026-12-04

---

## 1. Architecture summary

Node-only. No API, contracts, schema or web change in P1–P2.

```mermaid
flowchart LR
    CLI["ever-works-node vm …<br/>apps/node/src/cli/vm-command.ts"] --> CORE
    subgraph CORE ["apps/node/src/core/fenced-vm/"]
        POL[policy.ts<br/>deny lists, names, sizes, LLM exception]
        ST[state.ts<br/>per-VM state file, steps]
        IMG[image.ts<br/>download + SHA-512, qcow2 reader]
        SEED[seed-iso.ts<br/>ISO 9660 + Joliet writer]
        CI[cloud-init.ts<br/>user-data, meta-data, network-config]
        KIT[guest-kit.ts<br/>firstboot, fence test, guest nft, serial agent]
        SER[serial-channel.ts<br/>line protocol, host side]
        CAN[canary.ts<br/>host listener]
        FT[fence-test.ts<br/>targets + result parser]
        B{backend.ts<br/>FencedVmBackend}
        B --> HV[backends/hyperv.ts<br/>PowerShell 5.1 scripts]
        B --> KVM[backends/linux-kvm.ts<br/>QEMU + systemd + nftables]
        B --> MAC[backends/macos-qemu.ts<br/>QEMU+HVF + launchd + pf · P2]
    end
    HV -- "switch port ACLs" --> FENCE[(host-enforced fence)]
    KVM -- "nft meta skuid" --> FENCE
    MAC -- "pf user" --> FENCE
    SER <-- "COM1 / ttyS0" --> GUEST["guest: Debian 13 cloud image<br/>cloud-init → ever-works-vm-setup.service<br/>→ ever-works-node@ewnode"]
```

Flow of `vm create` (each numbered step is a resumable `state.step`):

1. `checked` — host checks (FR-1–5), name free, LLM exception valid (FR-8).
2. `fence` — backend installs the shared fence objects (Linux/macOS: user, firewall table/anchor,
   watchdog; Hyper-V: switch, NAT, host firewall rule). Fail closed: stop here on error.
3. `image` — base image in the cache, SHA-512 checked (and, for Hyper-V, converted to VHDX once).
4. `disk` — the VM's own disk (QEMU: qcow2 overlay on the cached base; Hyper-V: copy of the base VHDX),
   resized to the cap.
5. `seed` — seed ISO (`CIDATA`, Joliet names `user-data`, `meta-data`, `network-config`), no secret.
6. `defined` — VM defined (Hyper-V VM / systemd unit / launchd job) with start-with-host **off**, serial
   path set; the per-VM fence objects that need the VM (Hyper-V port ACLs, the unit's IP filter) applied.
7. `booted` — `verifyFence` passes first (else stop), then the VM starts, start-with-host is switched on,
   and the host attaches to the serial line and prints `EWF` progress.
8. `fenced` — the guest reported both fence gates passed; the host canary saw nothing (FR-17, FR-22).
9. `enrolled` — the host sent `TOKEN`, the guest reported `OK enroll`.
10. `done` — `DONE` received; the seed ISO detached.

## 2. Current state in the codebase

- CLI: `apps/node/src/cli/program.ts` (commander, 2.7k lines). Command groups that live in their own file
  and are registered from `program.ts`: `local-ai` (`apps/node/src/cli/local-ai-command.ts`), `helper`.
  `vm` follows the `local-ai` pattern: `vm-command.ts` exports `run*` functions with an injected deps
  object; `program.ts` only registers the commands.
- Enrollment by file already exists: `enroll --token-file` (`program.ts` ~L2385, spec
  `program.token-file.spec.ts`), the pattern for FR-18.
- Linux service packaging: `apps/node/packaging/systemd/ever-works-node@.service` and `install.sh <user>`;
  the guest runs `install.sh ewnode` from the globally installed package.
- FL-16's `apps/node/src/core/link/modules/virtual/` builds Docker containers / Windows-in-Docker on a
  managed host. Nothing there is reused except the habits: injected `CommandRunner`, no shell, scrubbed
  child environment (`machineChildEnv`), argv arrays.
- Test runner: Vitest (`apps/node/vitest.config.ts`); specs sit beside the source as `*.spec.ts`.

## 3. Tech choices

| Concern             | Choice                                                                                                                                                                                                                   | Why                                                                                                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Guest OS            | Debian 13 `genericcloud` image (amd64, arm64), `cloud.debian.org/images/cloud/trixie/latest/`                                                                                                                            | Small (~330 MB qcow2), cloud-init with NoCloud, cloud kernel with virtio **and** Hyper-V drivers, UEFI + Secure Boot shim. Same distribution as Ever's own fleet guests. |
| Image trust         | `SHA512SUMS` and the image from the same **dated** folder (the newest `YYYYMMDD-NNNN/` listed under `…/cloud/trixie/`, never `latest/`, which can move between the two downloads); refuse on mismatch; cache by checksum | Debian publishes no detached signature for cloud images; HTTPS + checksum is what is available. Pinned in state so a VM can be rebuilt from the same image.              |
| Hyper-V disk        | Our own qcow2 → fixed VHD writer (`image.ts`: zlib-compressed and plain clusters, v2/v3, no backing file, no encryption, refuse anything else), then `Convert-VHD -VHDType Dynamic` + `Resize-VHD`                       | Avoids a 3 GiB raw download and any host tool. Header of the current image: v3, 64 KiB clusters, compression type 0 (zlib).                                              |
| Seed                | Our own ISO 9660 writer with a Joliet supplementary volume (`seed-iso.ts`), volume id `CIDATA`                                                                                                                           | No host tool (`genisoimage`, `xorriso`, `hdiutil`) on any OS; Hyper-V attaches ISOs natively.                                                                            |
| Linux hypervisor    | `qemu-system-<arch>` with KVM, run by systemd as user `ever-works-vm`                                                                                                                                                    | The fence matches that user (§5.2); systemd gives start-with-host, restart and hardening.                                                                                |
| Linux/macOS network | QEMU user-mode networking (`-netdev user`), IPv6 off, no forwards                                                                                                                                                        | Every guest connection becomes a socket of the QEMU process, so the host firewall can match it by user. No bridge, no TAP, no host routing change.                       |
| Host↔guest channel  | One serial line: Hyper-V COM1 named pipe; QEMU `-chardev socket` (unix, root/vm-user only)                                                                                                                               | Same channel as Ever's own fleet installer; text only.                                                                                                                   |
| Shutdown            | Serial `POWEROFF`, then QMP `system_powerdown` (QEMU, also the unit's `ExecStop` through a tiny dependency-free helper the CLI installs) / `Stop-VM` (Hyper-V), forced after 120 s                                       | Graceful by default (FR-27).                                                                                                                                             |
| Windows scripting   | Generated PowerShell 5.1 script files, ASCII only, run with `-NoProfile -ExecutionPolicy Bypass -File`; parameters as a JSON file beside it                                                                              | Mirrors the proven `build-ewfleet-vm.ps1`; testable as text.                                                                                                             |

## 4. Module layout and interfaces

All new code under `apps/node/src/core/fenced-vm/` (exported from `apps/node/src/core/fenced-vm/index.ts`)
and `apps/node/src/cli/vm-command.ts`. Every module takes its IO by injection; nothing spawns a shell.

### 4.1 `policy.ts` (pure)

```ts
export const FENCED_VM_DENY_V4: readonly string[]; // FR-7, IPv4
export const FENCED_VM_DENY_V6: readonly string[]; // FR-7, IPv6
export const DEFAULT_GUEST_DNS = ['1.1.1.1', '9.9.9.9'] as const;
export interface LlmGateway {
	ip: string;
	port: number;
}
export function parseLlmGateway(value: string, hostAddresses: readonly string[]): LlmGateway; // throws FencedVmError
export function isPublicIpv4(ip: string): boolean; // true only outside every FR-7 range
export function assertVmName(name: string): void; // ^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$
export interface VmSize {
	cpus: number;
	memoryMb: number;
	diskGb: number;
}
export function parseVmSize(opts: { cpus?: string; memory?: string; disk?: string }): VmSize; // defaults 2 / 4096 / 20; bounds 1–64, 1024–262144, 10–2048
export class FencedVmError extends Error {
	constructor(code: FencedVmErrorCode, message: string);
}
```

### 4.2 `state.ts`

```ts
export type VmStep = 'checked' | 'fence' | 'image' | 'disk' | 'seed' | 'defined' | 'booted' | 'fenced' | 'enrolled' | 'done';
export interface VmState {
	version: 1; name: string; backend: 'hyperv' | 'linux-kvm' | 'macos-qemu';
	arch: 'amd64' | 'arm64'; size: VmSize; dir: string; diskPath: string;
	image: { url: string; sha512: string };
	network: { guestIp: string; prefix: number; gateway: string; dns: string[] };
	llmGateway: LlmGateway | null; nodeName: string; apiUrl: string; nodeVersion: string;
	step: VmStep; createdAt: string; updatedAt: string;
}
export interface VmStateStore { list(): Promise<VmState[]>; get(name: string): Promise<VmState | null>; put(s: VmState): Promise<void>; remove(name: string): Promise<void> }
export function fileVmStateStore(root: string, fs: …): VmStateStore;   // <root>/<name>/state.json, atomic write (core/atomic-state-file.ts), 0600 / owner-only ACL
export function defaultVmRoot(platform: NodeJS.Platform, env): string; // linux/darwin /var/lib/ever-works-vm ; win32 %ProgramData%\EverWorks\VMs
```

### 4.3 `image.ts`

```ts
export interface GuestImage {
	name: string;
	url: string;
	sumsUrl: string;
	arch: 'amd64' | 'arm64';
}
export function debianCloudImage(arch): GuestImage; // debian-13-genericcloud-<arch>.qcow2
export async function fetchVerifiedImage(
	img,
	cacheDir,
	deps: { fetchFn; fs; logger }
): Promise<{ path: string; sha512: string }>; // streams to .part, SHA-512 while streaming, rename on match only
export async function qcow2ToFixedVhd(src: string, dest: string, fs): Promise<void>; // refuses backing file, encryption, non-zlib compression, external data file, extended L2, version ≠ 2/3; honours the per-cluster "reads as zero" flag
export function vhdFooter(sizeBytes: bigint, uuid: Buffer, now: Date): Buffer; // 512-byte fixed-disk footer, checksum per VHD spec
```

### 4.4 `seed-iso.ts` (pure)

```ts
export function buildSeedIso(files: { name: string; data: Buffer }[], volumeId = 'CIDATA'): Buffer;
```

ISO 9660 level 1 primary volume (names `USERDATA.;1` …) plus a Joliet SVD (UCS-2 names `user-data`,
`meta-data`, `network-config`), one root directory, 2048-byte sectors, both path tables. The volume id
`CIDATA` is written in both descriptors (UCS-2 in the Joliet one): the label the guest's disk scanner
reports may come from either. Test: parse the
output back with a tiny reader in the spec and, where `isoinfo`/`7z` exists in CI, list it.

### 4.5 `cloud-init.ts` (pure)

```ts
export interface GuestConfig {
	hostname: string;
	nodeName: string;
	apiUrl: string;
	nodeVersion: string;
	network: VmState['network'];
	llmGateway: LlmGateway | null;
	withCodex: boolean;
	serialDevice: 'ttyS0' | 'ttyAMA0';
	internetChecks: string[];
}
export function userData(cfg: GuestConfig): string; // #cloud-config; see the list below
export function metaData(cfg): string; // instance-id: ewvm-<name>-<random>, local-hostname
export function networkConfig(cfg): string; // v2, match macaddress + set-name eth0, address (static on Hyper-V, DHCP on QEMU), DNS
```

Every file the guest gets is written with **LF** line endings (generated in code, never read from a
checkout: `nft` rejects a CRLF `nftables.conf`, and Windows checkouts have CRLF). `networkConfig` pins the NIC
name: `match: { macaddress: <the VM's fixed MAC> }` + `set-name: eth0` (the backend chooses a fixed,
locally administered MAC per VM, `52:54:00:xx:xx:xx` for QEMU, `00:15:5d:…` from Hyper-V's pool set statically),
because the guest firewall's Docker rules name `eth0` and the default name is `enp0s1`.

`userData` must contain: `users: []` (without it cloud-init creates the default `debian` user with
passwordless sudo), `disable_root: true`, `ssh_pwauth: false`; `bootcmd` that masks and stops
`serial-getty@<serialDevice>.service` and disables `ssh.service` / `ssh.socket`; `write_files` for the guest
kit (base64, root-only modes); `runcmd` that removes `console=<serialDevice>…` from the kernel command line
(`/etc/default/grub.d/*`, `update-grub`) and starts `ever-works-vm-setup.service` with `--no-block`.

### 4.6 `guest-kit.ts` (pure; strings, tested with `sh -n` / `bash -n` where available)

- `firstboot.sh` — FR-17 order; talks only over the serial device, which it first switches to raw mode
  with echo off (`stty raw -echo -ixon`); asks with `NEED-TOKEN` / `NEED-CLAUDE`; strict regexes for `TOKEN`
  (`^[A-Za-z0-9_.-]{16,512}$`), `CLAUDE` (`^sk-ant-oat[0-9]{2}-[A-Za-z0-9_-]{40,}$` or `SKIP`).
  Installs Node from `https://nodejs.org/dist/latest-v26.x/` (SHA256SUMS checked), `ever-works-node@<v>`,
  `@anthropic-ai/claude-code`, optional `@openai/codex`, runs the package's `packaging/systemd/install.sh
ewnode`, writes `/etc/default/ever-works-node` (`EVER_WORKS_NODE_DISABLE_KEYCHAIN=1`,
  `CLAUDE_CONFIG_DIR`, CLI paths off until signed in), `usermod -d /var/lib/ever-works-node ewnode`,
  enrolls with `--token-file` (the file created with `install -o ewnode -m 0600` inside a 0700 directory
  under `/run` that `ewnode` owns: `enroll --token-file` refuses a file owned by another user and must be
  able to delete it), starts `ever-works-node@ewnode`, installs the homelab
  `clear-quarantine-after-reboot.sh` behaviour (a host reboot otherwise leaves the node quarantined),
  `touch /etc/cloud/cloud-init.disabled`, hands the line to the agent. Mirrors homelab `firstboot.sh`.
- `fence-test.sh <ip:port …>` — FR-21/23/24; the blocked exit codes come from the host (`BLOCKED_RC="28"`
  for Hyper-V, `"7 28"` for QEMU, which the host then confirms with its drop counters); internet lines;
  `FENCE: n unexpected`.
- `nftables.conf` — the guest firewall (FR-11), from homelab `ewfleet-guest/nftables.conf` with the
  `llm_gateway` set filled at generation time.
- `ever-works-vm-agent` — after setup, the serial listener: `STATUS`, `FENCE <ip:port …>` (each item
  checked against `^[0-9a-fA-F:.\[\]]+:[0-9]{1,5}$`, at most 64), `CLAUDE …`, `POWEROFF`; nothing else.

### 4.7 `serial-channel.ts`, `canary.ts`, `fence-test.ts`

```ts
export interface SerialLine {
	send(line: string): Promise<void>;
	lines(): AsyncIterable<string>;
	close(): void;
}
export function connectSerial(path: string, platform): Promise<SerialLine>; // net.connect: unix socket or \\.\pipe\…
export function sanitizeGuestLine(line: string): string; // strip C0/C1 controls and ANSI, cap 500 chars
export async function startCanary(
	addresses: string[],
	deps
): Promise<{ port: number; hits(): string[]; close(): Promise<void> }>;
export function fenceTargets(ctx: {
	hostAddresses: string[];
	hostGateway?: string;
	hostDns: string[];
	vmGateway: string; // the canary also listens here and on loopback (QEMU: 10.0.2.2 = host loopback)
	canaryPort: number;
	publicEgress: string | null; // the host's public egress IPv4 (router WAN), probed on 80 and 443
	llm: LlmGateway | null;
}): FenceTarget[];
export function judgeFence(
	backend: VmState['backend'],
	guest: FenceResult,
	dropCounterDelta: number | null,
	canaryHits: string[]
): FenceVerdict;
// Hyper-V: a probe is blocked only on a timeout. QEMU backends: refusal or timeout, and dropCounterDelta >= private probes.
export function parseFenceOutput(lines: string[]): FenceResult; // per-target verdicts + unexpected count
```

### 4.8 `backend.ts`

```ts
export interface FencedVmBackend {
	readonly id: VmState['backend'];
	check(): Promise<HostCheck>; // FR-1–5: { ok, problems: { code, message, fix? }[], facts }
	hostAddresses(): Promise<string[]>; // every address of this host (for the fence, FR-8, the canary)
	planFence(s: VmState): HostChange[]; // for --dry-run and doctor
	applyFence(s: VmState): Promise<void>; // idempotent; FR-10 fail closed
	verifyFence(s: VmState): Promise<FenceFinding[]>; // doctor; empty = intact
	dropCounters(): Promise<number | null>; // QEMU backends: sum of the fence's drop counters; Hyper-V: null
	publicEgress(): Promise<string | null>; // https://1.1.1.1/cdn-cgi/trace "ip=" (IPv4 only), fed into the deny list
	prepareDisk(s: VmState, baseImage: string): Promise<void>;
	define(s: VmState, seedIso: string): Promise<void>;
	start(s: VmState): Promise<void>;
	stop(s: VmState, force: boolean): Promise<void>;
	status(s: VmState): Promise<'running' | 'stopped' | 'missing' | 'unknown'>;
	serialPath(s: VmState): string;
	detachSeed(s: VmState): Promise<void>;
	destroy(s: VmState, others: VmState[]): Promise<void>; // FR-28: shared objects only when others is empty
}
export function backendFor(platform: NodeJS.Platform, deps): FencedVmBackend; // win32 → hyperv, linux → linux-kvm, darwin → macos-qemu (P2: refuses with "not yet" until it lands)
```

## 5. Backends

### 5.1 Windows — Hyper-V (`backends/hyperv.ts`)

Port of homelab `build-ewfleet-vm.ps1` (2026-11-21 version), everything it learned included:

- Edition check first: `EditionID` (`HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion`) starting with
  `Core` (Home, in every language) or the `Microsoft-Hyper-V` optional feature absent → FR-2 message;
  never match the localized `Caption`. `Get-Command Get-VM` missing → print
  `Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V -All` and the restart note.
- Shared objects (named `EverWorks-VM`): Internal vSwitch, host IP `<subnet>.1/24` on its vEthernet,
  `New-NetNat` for the subnet (default `192.168.250.0/24`, `--subnet` to change, must be inside
  RFC 1918; refuse when another NetNat overlaps, and say which), IPv6 unbound from the vEthernet, host
  firewall rule blocking inbound from the subnet (second layer only).
- Per VM: Gen2, Secure Boot template `MicrosoftUEFICertificateAuthority`, static memory = `--memory`,
  `--cpus`, checkpoints off, automatic start (switched on only after `verifyFence`, step 7),
  `-AutomaticStopAction ShutDown` (the default, Save, writes guest memory with the node credential to the
  host disk), integration services GSI/KVP/VSS off (matched by GUID),
  COM1 → `\\.\pipe\everworks-vm-<name>`, DVD = seed ISO, guest IP `<subnet>.<10 + n>`.
- Port ACLs (basic, both directions): deny every FR-7 IPv4 range, all IPv6 (`::/0`; verify on the e2e
  host that a basic ACL accepts `/0`, else an extended ACL), every public IPv4 of the host and the public
  egress address (`/32`, refreshed at every `start` and by `doctor`); allow the gateway `/32` (ARP needs
  it). Extended ACL weight 10: deny every IP
  packet to the gateway (the host). LLM exception: extended weight 11 deny IP to the address, weight 20
  allow TCP `<port>`, then basic allow `/32` — in that order. DHCP guard and router guard on, MAC
  spoofing off.
- Disk: base VHDX cached once per image checksum (`qcow2ToFixedVhd` → `Convert-VHD -VHDType Dynamic`),
  then `Copy-Item` per VM and `Resize-VHD`.
- `verifyFence` reads the ACLs back and compares with `planFence`. `doctor` also lists the Hyper-V guest
  communication services registered on the host (`HKLM:\…\Virtualization\GuestCommunicationServices`):
  `hv_sock` traffic bypasses port ACLs.
- Serial: `connectSerial('\\\\.\\pipe\\everworks-vm-<name>')` from the elevated CLI.

### 5.2 Linux — KVM/QEMU (`backends/linux-kvm.ts`)

- User `ever-works-vm` (system, no shell, no home), member of group `kvm`. Created by `useradd --system`.
- Fence layer 1, nftables: `/etc/ever-works-vm/fence.nft`, one table replaced atomically:

    ```text
    table inet ever_works_vm
    delete table inet ever_works_vm
    table inet ever_works_vm {
      set deny4 { type ipv4_addr; flags interval; elements = { <FR-7 IPv4>, <public egress>/32 } }
      set llm   { type ipv4_addr . inet_service; elements = { <ip> . <port> } }   # only with the exception
      chain output {
        type filter hook output priority filter - 5; policy accept;
        meta skuid "ever-works-vm" jump vm_egress   # POSITIVE match only (see below)
      }
      chain vm_egress {
        ct state established,related accept
        ip daddr . tcp dport @llm counter accept
        meta nfproto ipv6 counter drop          # no IPv6 at all (QEMU also runs with ipv6=off)
        fib daddr type local counter drop       # every address of this host, public ones too; 10.0.2.2
        ip daddr @deny4 counter drop
        counter accept                          # the internet
      }
    }
    ```

    **Never** write the selector as `meta skuid != "ever-works-vm" accept` followed by drops: packets the
    kernel sends without a socket (in-kernel WireGuard, tunnels, ICMP errors, resets) have no `skuid`, so the
    negative match does not fire, they fall through to the drops, and the host loses its own private
    traffic. This happened on Ever's evertech3 on 2026-12-04 (Cilium WireGuard to its peers dropped for
    4.5 minutes). The positive match + `jump` touches only the VM process's sockets; unit tests assert that
    no `skuid !=` appears and that no rule outside `vm_egress` drops anything. The drop counters are what
    `dropCounters()` sums for the fence test (FR-21). `fib daddr type local` in the output hook must be
    verified on the e2e host (homelab `build-ewfleet-vm-linux.sh` uses it); the fallback is an `addr_self`
    set filled from `ip -j addr` and refreshed by the watchdog.

- Fence layer 2, systemd IP filtering on the VM unit (cgroup BPF; a `nft flush ruleset` does not touch it):
  `IPAddressDeny=` every FR-7 IPv4 range, `localhost link-local multicast ::/0`, each host address and the
  public egress `/32`; `IPAddressAllow=<llm ip>/32` only with the exception (port-level limiting stays with
  layer 1).
- Re-load and watchdog: a drop-in `/etc/systemd/system/nftables.service.d/ever-works-vm.conf` with
  `ExecStartPost=/usr/sbin/nft -f /etc/ever-works-vm/fence.nft` (Debian's own `/etc/nftables.conf` starts
  with `flush ruleset`); `ever-works-vm-fence.service` (oneshot, `RemainAfterExit`, `nft -f`); and
  `ever-works-vm-fence-watch.service` (long-running, `Restart=always`): every 2 s it compares
  `nft -j list table inet ever_works_vm` (jump rule, chain, set contents) with the expected file; on a
  difference it freezes every `ever-works-vm@*` unit (`systemctl freeze`), re-applies, thaws, and logs.
- Per-VM unit: template `ever-works-vm@.service` plus a per-VM drop-in
  `/etc/systemd/system/ever-works-vm@<name>.service.d/vm.conf` written by the CLI:
  `User=ever-works-vm`, `SupplementaryGroups=kvm`, `BindsTo=`/`After=ever-works-vm-fence.service`,
  `ExecStartPre=+/usr/sbin/nft list chain inet ever_works_vm vm_egress` (fail closed), a fully quoted
  `ExecStart=` (no `$VAR` word splitting, so paths with spaces work), `ExecStop=` the QMP power-down
  helper (installed by the CLI as a dependency-free script run by the host's `node`; if it is missing,
  systemd's kill after the timeout is the fallback), `TimeoutStopSec=130`, `KillMode=mixed`,
  `CPUQuota=<cpus × 100>%`, `MemoryMax=<memory + 512 MiB>`, `Nice=10`, `NoNewPrivileges=yes`,
  `ProtectSystem=strict`, `ProtectHome=yes` (or `read-only` plus `ReadWritePaths=<dir>` when `--dir` is
  under `/home`), `PrivateTmp=yes`, `ReadWritePaths=<dir>`, `DevicePolicy=closed`, `DeviceAllow=/dev/kvm rw`,
  and the layer-2 `IPAddressDeny=`/`IPAddressAllow=` lines.
- QEMU argv (amd64): `-name ewvm-<name> -no-user-config -nodefaults -display none
-machine q35,accel=kvm -cpu host -smp <n> -m <mb> -device virtio-rng-pci
-drive if=pflash,format=raw,readonly=on,file=<OVMF_CODE_4M.fd>
-drive if=pflash,format=raw,file=<dir>/efivars.fd
-drive file=<dir>/disk.qcow2,if=virtio,format=qcow2,discard=unmap
-drive file=<dir>/seed.iso,if=virtio,format=raw,readonly=on` (removed by `detachSeed`; `if=virtio`
  also works on the arm64 `virt` machine, which has no IDE bus for `media=cdrom`)
  `-netdev user,id=n0,ipv6=off -device virtio-net-pci,netdev=n0
-chardev socket,id=s0,path=<dir>/serial.sock,server=on,wait=off -serial chardev:s0
-qmp unix:<dir>/qmp.sock,server=on,wait=off
-sandbox on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny`.
  A unit test asserts the absence of `hostfwd`, `guestfwd`, `smb`, `9p`, `virtfs`, `virtiofs`,
  `vhost-vsock`, `vsock` and `virtio-serial`.
- **Firmware: UEFI, never SeaBIOS.** On EVERTECH3 (Ubuntu 26.04, kernel 7.0, QEMU 10.2.1, SeaBIOS 1.17) the
  Debian 13 genericcloud GRUB reset the guest about twice a second, forever, before the kernel printed
  anything; the same kernel booted with `-kernel`, and booted normally under UEFI (Ever's WSL prototype saw
  the same hang). So: `OVMF_CODE_4M.fd` (package `ovmf`; Fedora `edk2-ovmf`; Arch `edk2-ovmf`) read-only,
  plus a per-VM copy of `OVMF_VARS_4M.fd` as `<dir>/efivars.fd` owned by the vm user; arm64 uses
  `AAVMF_CODE.fd` / `AAVMF_VARS.fd`. `check()` names the firmware package when the files are missing.
- Guest network: slirp DHCP (`10.0.2.15`, gateway `10.0.2.2`) with `use-dns: false` and the FR-9 resolvers.
  QEMU's own `10.0.2.3` resolver is not used; it forwards to the host's resolver, which the fence blocks
  when that resolver is local or private. `10.0.2.2` answers ping itself (QEMU's virtual gateway, not the
  host), so the fence test never counts an answered ping to the VM gateway as a hole; only TCP to it does.
- **Selector self-check (before the first boot):** after loading the table, and with no VM running, wait
  45 s and read every counter in `vm_egress`: all must be 0. Any non-zero counter means the selector
  matches traffic that is not the VM's: delete the table at once and stop (`create` fails closed). This is
  how EVERTECH3's lesson is enforced in the product rather than in a runbook.
- Disk: `qemu-img create -f qcow2 -F qcow2 -b <cache>/<sha>.qcow2 <dir>/disk.qcow2 <cap>G`; the cache file
  is read-only to the vm user.
- Homelab `scripts/owner/build-ewfleet-vm-linux.sh` (owner-run on Ever's Linux hosts, 2026-12-04) uses the
  same design; keep the two rule sets aligned.

### 5.3 macOS — QEMU + HVF (`backends/macos-qemu.ts`, P2)

QEMU shape as above without `-sandbox` (Linux-only) (`-accel hvf`; arm64: `qemu-system-aarch64 -M virt
-cpu host` + Homebrew's `edk2-aarch64-code.fd`), user `_everworksvm` (`dscl`/`sysadminctl`), launchd daemon
`/Library/LaunchDaemons/works.ever.vm.<name>.plist` with `UserName`, fence as a `pf` anchor loaded under
`com.apple/250.EverWorksVM` (evaluated by the stock `/etc/pf.conf`):
`pass out quick proto tcp to <llm> port <p> user _everworksvm`,
`block drop out quick proto { tcp udp } to { <deny>, self } user _everworksvm`. pf's `self` covers the
addresses present when the rules load, so a watchdog daemon reloads the anchor on network changes, checks
that pf is enabled (another tool's `pfctl -d` switches it off) and stops the VMs while it is not; the VM job
starts QEMU only after it has checked the anchor. Residual: ICMP (spec §6).

## 6. CLI surface (`apps/node/src/cli/vm-command.ts`)

```text
ever-works-node vm create [--name <n>] [--cpus 2] [--memory 4096] [--disk 20] [--dir <path>]
                          [--host-llm-gateway <ip:port>] [--dns <ip,ip>] [--api-url <url>]
                          [--node-name <n>] [--node-version <v>] [--token-file <f>]
                          [--claude-token-file <f>] [--no-codex] [--subnet <cidr>] [--dry-run] [--json]
ever-works-node vm list [--json]
ever-works-node vm status <name> [--json]
ever-works-node vm start <name>
ever-works-node vm stop <name> [--force]
ever-works-node vm destroy <name> [--confirm <name>] [--purge-images]
ever-works-node vm fence-test <name> [--json]
ever-works-node vm doctor [name] [--fence-test] [--json]
```

Exit codes: 0 ok · 1 failed check/fence · 2 usage · 3 not elevated / unsupported host.

## 7. Security & permissions

- Elevation is required for every changing command and for `fence-test`/`status` (serial line).
- Secrets: the enrollment token and the Claude token are read from a file (then deleted) or a no-echo
  prompt, kept in memory only, written only to the serial line, and redacted from every error.
- Child processes get argv arrays and a scrubbed environment; no shell anywhere on the host side.
- State and seed files: owner-only (0600 / administrators-only ACL).

## 8. Test plan

- Unit (Vitest, beside each module): policy ranges and parsing; seed ISO round trip; qcow2 reader on a
  generated qcow2 (plain + zlib clusters) and refusals; VHD footer checksum; cloud-init documents
  (YAML parse); guest-kit scripts parse (`sh -n`/`bash -n` when present) and contain no secret
  placeholder; Hyper-V script text (every ACL, order of the LLM exception, ASCII-only); nft ruleset text;
  QEMU argv (no share/forward); fence target list; fence output parser; serial sanitizer; CLI option
  parsing, confirmations, exit codes (injected backend).
- End to end (lead, real hosts; lane notes `docs/internal/fleet/lanes/FL-21.md`): Windows Pro + Hyper-V,
  Linux + KVM — ACC-FL21-02…07.

## 9. Risks

| Risk                                                                  | Mitigation                                                      |
| --------------------------------------------------------------------- | --------------------------------------------------------------- |
| `fib daddr type local` not allowed in the output hook on some kernels | e2e check; `addr_self` set fallback (§5.2)                      |
| Only one WinNAT per host on older Windows builds                      | Detect an overlapping/existing NetNat and say which; `--subnet` |
| Another tool flushes the nftables ruleset                             | Fail-closed start + 30 s watchdog (FR-10)                       |
| Debian image layout changes                                           | Checksum-pinned in state; image URL in one place                |
| Node 26 line moves                                                    | Guest picks `latest-v26.x` with its checksum list at setup time |

## 10. References

- Homelab (`ever-co/homelab`): `scripts/owner/build-ewfleet-vm.ps1`, `scripts/owner/install-ewfleet-node.ps1`,
  `scripts/owner/ewfleet-guest/{firstboot.sh,fence-test.generic.sh,nftables.conf,enable-local-llm.sh,serial-cmd.sh}`.
- `apps/node/src/cli/local-ai-command.ts` (command-group pattern), `apps/node/packaging/systemd/`.
