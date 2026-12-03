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
2. `fence` — backend installs the host fence for this VM (fail closed: stop here on error).
3. `image` — base image in the cache, SHA-512 checked (and, for Hyper-V, converted to VHDX once).
4. `disk` — the VM's own disk (QEMU: qcow2 overlay on the cached base; Hyper-V: copy of the base VHDX),
   resized to the cap.
5. `seed` — seed ISO (`CIDATA`, Joliet names `user-data`, `meta-data`, `network-config`), no secret.
6. `defined` — VM defined (Hyper-V VM / systemd unit / launchd job), start-with-host on, serial path set.
7. `booted` — VM started; the host attaches to the serial line and prints `EWF` progress.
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

| Concern             | Choice                                                                                                                                                                                             | Why                                                                                                                                                                      |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Guest OS            | Debian 13 `genericcloud` image (amd64, arm64), `cloud.debian.org/images/cloud/trixie/latest/`                                                                                                      | Small (~330 MB qcow2), cloud-init with NoCloud, cloud kernel with virtio **and** Hyper-V drivers, UEFI + Secure Boot shim. Same distribution as Ever's own fleet guests. |
| Image trust         | `SHA512SUMS` from the same HTTPS origin; refuse on mismatch; cache by checksum                                                                                                                     | Debian publishes no detached signature for cloud images; HTTPS + checksum is what is available. Pinned in state so a VM can be rebuilt from the same image.              |
| Hyper-V disk        | Our own qcow2 → fixed VHD writer (`image.ts`: zlib-compressed and plain clusters, v2/v3, no backing file, no encryption, refuse anything else), then `Convert-VHD -VHDType Dynamic` + `Resize-VHD` | Avoids a 3 GiB raw download and any host tool. Header of the current image: v3, 64 KiB clusters, compression type 0 (zlib).                                              |
| Seed                | Our own ISO 9660 writer with a Joliet supplementary volume (`seed-iso.ts`), volume id `CIDATA`                                                                                                     | No host tool (`genisoimage`, `xorriso`, `hdiutil`) on any OS; Hyper-V attaches ISOs natively.                                                                            |
| Linux hypervisor    | `qemu-system-<arch>` with KVM, run by systemd as user `ever-works-vm`                                                                                                                              | The fence matches that user (§5.2); systemd gives start-with-host, restart and hardening.                                                                                |
| Linux/macOS network | QEMU user-mode networking (`-netdev user`), IPv6 off, no forwards                                                                                                                                  | Every guest connection becomes a socket of the QEMU process, so the host firewall can match it by user. No bridge, no TAP, no host routing change.                       |
| Host↔guest channel  | One serial line: Hyper-V COM1 named pipe; QEMU `-chardev socket` (unix, root/vm-user only)                                                                                                         | Same channel as Ever's own fleet installer; text only.                                                                                                                   |
| Shutdown            | Serial `POWEROFF`, then QMP `system_powerdown` (QEMU) / `Stop-VM` (Hyper-V), forced after 120 s                                                                                                    | Graceful by default (FR-27).                                                                                                                                             |
| Windows scripting   | Generated PowerShell 5.1 script files, ASCII only, run with `-NoProfile -ExecutionPolicy Bypass -File`; parameters as a JSON file beside it                                                        | Mirrors the proven `build-ewfleet-vm.ps1`; testable as text.                                                                                                             |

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
export async function qcow2ToFixedVhd(src: string, dest: string, fs): Promise<void>; // FR: refuses backing file, encryption, non-zlib compression, version ≠ 2/3
export function vhdFooter(sizeBytes: bigint, uuid: Buffer, now: Date): Buffer; // 512-byte fixed-disk footer, checksum per VHD spec
```

### 4.4 `seed-iso.ts` (pure)

```ts
export function buildSeedIso(files: { name: string; data: Buffer }[], volumeId = 'CIDATA'): Buffer;
```

ISO 9660 level 1 primary volume (names `USERDATA.;1` …) plus a Joliet SVD (UCS-2 names `user-data`,
`meta-data`, `network-config`), one root directory, 2048-byte sectors, both path tables. Test: parse the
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
export function userData(cfg: GuestConfig): string; // #cloud-config; write_files (guest kit, base64), no users, no ssh, runcmd enables ever-works-vm-setup.service
export function metaData(cfg): string; // instance-id: ewvm-<name>-<random>, local-hostname
export function networkConfig(cfg): string; // v2, match name "e*", static address, default route, DNS
```

### 4.6 `guest-kit.ts` (pure; strings, tested with `sh -n` / `bash -n` where available)

- `firstboot.sh` — FR-17 order; talks only over the serial device; strict regexes for `TOKEN`
  (`^[A-Za-z0-9_.-]{16,512}$`), `CLAUDE` (`^sk-ant-oat[0-9]{2}-[A-Za-z0-9_-]{40,}$` or `SKIP`).
  Installs Node from `https://nodejs.org/dist/latest-v26.x/` (SHA256SUMS checked), `ever-works-node@<v>`,
  `@anthropic-ai/claude-code`, optional `@openai/codex`, runs the package's `packaging/systemd/install.sh
ewnode`, writes `/etc/default/ever-works-node` (`EVER_WORKS_NODE_DISABLE_KEYCHAIN=1`,
  `CLAUDE_CONFIG_DIR`, CLI paths off until signed in), `usermod -d /var/lib/ever-works-node ewnode`,
  enrolls with `--token-file` (0600 in a tmpfs dir, removed after), starts `ever-works-node@ewnode`,
  `touch /etc/cloud/cloud-init.disabled`, hands the line to the agent. Mirrors homelab `firstboot.sh`.
- `fence-test.sh <targets>` — FR-21/23/24; `BLOCKED` = curl rc 7 or 28; internet lines; `FENCE: n unexpected`.
- `nftables.conf` — the guest firewall (FR-11), from homelab `ewfleet-guest/nftables.conf` with the
  `llm_gateway` set filled at generation time.
- `ever-works-vm-agent` — after setup, the serial listener: `STATUS`, `FENCE <base64 json>`, `CLAUDE …`,
  `POWEROFF`; nothing else.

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
	vmGateway: string;
	canaryPort: number;
	llm: LlmGateway | null;
}): FenceTarget[];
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

- Edition check first: `(Get-CimInstance Win32_OperatingSystem).OperatingSystemSKU` / `Caption` contains
  `Home` → FR-2 message. `Get-Command Get-VM` missing → print
  `Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V -All` and the restart note.
- Shared objects (named `EverWorks-VM`): Internal vSwitch, host IP `<subnet>.1/24` on its vEthernet,
  `New-NetNat` for the subnet (default `192.168.250.0/24`, `--subnet` to change; refuse when another
  NetNat overlaps, and say which), IPv6 unbound from the vEthernet, host firewall rule blocking inbound
  from the subnet (second layer only).
- Per VM: Gen2, Secure Boot template `MicrosoftUEFICertificateAuthority`, static memory = `--memory`,
  `--cpus`, checkpoints off, automatic start, integration services GSI/KVP/VSS off (matched by GUID),
  COM1 → `\\.\pipe\everworks-vm-<name>`, DVD = seed ISO, guest IP `<subnet>.<10 + n>`.
- Port ACLs (basic, both directions): deny every FR-7 IPv4 range, `fe80::/10`, `fc00::/7`, every public
  IPv4 of the host (`/32`); allow the gateway `/32` (ARP needs it). Extended ACL weight 10: deny every IP
  packet to the gateway (the host). LLM exception: extended weight 11 deny IP to the address, weight 20
  allow TCP `<port>`, then basic allow `/32` — in that order. DHCP guard and router guard on, MAC
  spoofing off.
- Disk: base VHDX cached once per image checksum (`qcow2ToFixedVhd` → `Convert-VHD -VHDType Dynamic`),
  then `Copy-Item` per VM and `Resize-VHD`.
- `verifyFence` reads the ACLs back and compares with `planFence`.
- Serial: `connectSerial('\\\\.\\pipe\\everworks-vm-<name>')` from the elevated CLI.

### 5.2 Linux — KVM/QEMU (`backends/linux-kvm.ts`)

- User `ever-works-vm` (system, no shell, no home), member of group `kvm`. Created by `useradd --system`.
- Fence: `/etc/ever-works-vm/fence.nft`, one table replaced atomically:

    ```text
    table inet ever_works_vm
    delete table inet ever_works_vm
    table inet ever_works_vm {
      set deny4 { type ipv4_addr; flags interval; elements = { <FR-7 IPv4> } }
      set deny6 { type ipv6_addr; flags interval; elements = { <FR-7 IPv6> } }
      set llm   { type ipv4_addr . inet_service; elements = { <ip> . <port> } }   # only with the exception
      chain output {
        type filter hook output priority filter - 5; policy accept;
        meta skuid != "ever-works-vm" accept
        meta l4proto tcp ip daddr . tcp dport @llm accept
        fib daddr type local drop        # every address of this host, public ones too
        ip daddr @deny4 drop
        ip6 daddr @deny6 drop
        meta nfproto ipv6 drop           # QEMU runs with ipv6=off; belt and braces
      }
    }
    ```

    `fib daddr type local` must be verified on the e2e host; if the kernel refuses it in the output hook,
    the fallback is an `addr_self` set filled from `ip -j addr` and refreshed by the watchdog.

- Units: `ever-works-vm-fence.service` (oneshot, `RemainAfterExit`, `nft -f`), `ever-works-vm-fence.timer`
  (every 30 s: table present, else re-apply and log — FR-10), `ever-works-vm@.service`:
  `User=ever-works-vm`, `SupplementaryGroups=kvm`, `Requires=`/`After=ever-works-vm-fence.service`,
  `ExecStartPre=+/usr/sbin/nft list table inet ever_works_vm` (fail closed),
  `EnvironmentFile=/etc/ever-works-vm/%i.env`, `ExecStart=/usr/bin/qemu-system-<arch> $QEMU_ARGS`,
  `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp`,
  `ReadWritePaths=/var/lib/ever-works-vm/%i`, `DevicePolicy=closed`, `DeviceAllow=/dev/kvm rw`.
- QEMU argv (amd64): `-name ewvm-<name> -machine q35,accel=kvm -cpu host -smp <n> -m <mb>
-nodefaults -display none -device virtio-rng-pci
-drive file=<dir>/disk.qcow2,if=virtio,format=qcow2,discard=unmap
-drive file=<dir>/seed.iso,media=cdrom,readonly=on` (removed from the env file by `detachSeed`)
  `-netdev user,id=n0,ipv6=off -device virtio-net-pci,netdev=n0
-chardev socket,id=s0,path=<dir>/serial.sock,server=on,wait=off -serial chardev:s0
-qmp unix:<dir>/qmp.sock,server=on,wait=off
-sandbox on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny`.
  No `hostfwd`, `guestfwd`, `smb`, 9p or virtiofs — a unit test asserts their absence.
- Guest network: `10.0.2.15/24` via `10.0.2.2`, DNS from FR-9 (QEMU's own `10.0.2.3` resolver is not used
  and, forwarding to the host's resolver, would be fenced anyway).
- Disk: `qemu-img create -f qcow2 -F qcow2 -b <cache>/<sha>.qcow2 <dir>/disk.qcow2 <cap>G`; the cache file
  is read-only to the vm user.
- Coordinate with homelab `scripts/owner/build-ewfleet-vm-linux.sh` (same design, owner-run on Ever's
  Linux hosts); whichever lands second aligns its rules with the first.

### 5.3 macOS — QEMU + HVF (`backends/macos-qemu.ts`, P2)

Same QEMU shape (`-accel hvf`; arm64: `qemu-system-aarch64 -M virt -cpu host` + Homebrew's
`edk2-aarch64-code.fd`), user `_everworksvm` (`dscl`/`sysadminctl`), launchd daemon
`/Library/LaunchDaemons/works.ever.vm.<name>.plist` with `UserName`, fence as a `pf` anchor loaded under
`com.apple/250.EverWorksVM` (evaluated by the stock `/etc/pf.conf`) plus a boot daemon that enables pf
and loads it: `pass out quick proto tcp to <llm> port <p> user _everworksvm`,
`block drop out quick proto { tcp udp } to { <deny>, self } user _everworksvm`. Residual: ICMP (spec §6).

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
