# FL-21 — Fenced VM: run the node in an isolated VM on any computer

> Behaviour-first spec per [Constitution Principle IX](https://github.com/ever-works/ever-works/blob/develop/.specify/memory/constitution.md#ix-specs-are-behaviour-first).
> Implementation lives in [plan.md](./plan.md); the ordered work is in [tasks.md](./tasks.md).

**Epic ID:** `FL-21-fenced-vm`
**Program:** [Fleet](../README.md) · Wave 3 (creating machines)
**Branch prefix:** `feat/fl-21-fenced-vm-*`
**Status:** `Draft`
**Created:** 2026-12-04
**Last updated:** 2026-12-04
**Size:** L · **Blocked by:** nothing (node-only, no API or schema change) · **Related:** FL-16 (virtual
computers made from the dashboard), FL-17 (cloud computers), FL-03 (health)
**Extends (existing Ever Works nouns):** Node · Enrolment token · Fleet

---

## 0. TL;DR

A fleet node runs the code that Agents write. That code is untrusted: it must not reach the owner's home
or office network, the computer it runs on, or the owner's private overlay network (Tailscale and the
like). Today the only safe way to run a node is a hand-built VM with a network fence the host enforces
(Ever's own fleet PCs use a Hyper-V script for this). This epic puts that VM into the product.

On Windows, Linux or macOS, the owner runs one command as administrator:

```text
$ sudo ever-works-node vm create --name office-vm
Checking this computer ........ Linux, KVM available, nftables, QEMU 10.1, 212 GB free
Network fence ................. installed: the VM reaches the internet only
Guest image ................... Debian 13 (amd64), SHA-512 verified
Creating office-vm ............ 2 CPUs, 4 GB memory, 20 GB disk (grows as used)
Guest setup ................... Node 26.4.0, ever-works-node 0.2.14, Claude Code, guest firewall
Fence test (host fence only) .. 23 private targets BLOCKED, host canary not reached, internet OK
Fence test (guest firewall on)  23 private targets BLOCKED, host canary not reached, internet OK

Enrollment token (app.ever.works → Fleet → Add computer → Headless node, name "office-vm"):
> ****************
Enrolled ...................... office-vm is online in your Fleet
Claude Code ................... off until you sign it in (ever-works-node vm claude-token office-vm)
Done. Agents now run inside office-vm, not on this computer.
```

and gets a VM that:

- reaches **the internet only**. Every private, carrier-grade NAT (Tailscale), link-local and loopback
  range, IPv4 and IPv6, and **every address of the host itself** is denied **by the host**, so nothing
  that runs inside the guest, root included, can undo it;
- optionally reaches **one** extra target: the host's own local LLM gateway (`--host-llm-gateway
<ip>:<port>`, one TCP port on one address that belongs to this computer);
- shares **no files, folders, clipboard or secrets** with the host. The only host↔guest channel is a
  narrow line-based console that carries progress out and the enrollment token in;
- installs itself unattended (cloud image + cloud-init), proves the fence from inside **before** it
  enrolls (a broken fence stops the setup), enrolls with the token the owner typed or passed, and starts
  the node;
- has a lifecycle: `vm list`, `vm status`, `vm start`, `vm stop`, `vm destroy` (only on an explicit,
  name-confirmed command), plus `vm fence-test` and `vm doctor` to prove the fence again at any time.

| Phase  | Ships                                                                                                                                                                                                     |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P1** | Windows (Hyper-V) and Linux (KVM/QEMU) backends, the fence, the unattended guest, the in-guest fence test with a host canary, enrollment, `create/list/status/start/stop/destroy`, `fence-test`, `doctor` |
| **P2** | macOS backend (QEMU with Apple's hypervisor, arm64 guests on Apple Silicon, `pf` fence); `vm claude-token`                                                                                                |
| **P3** | The host's node (if enrolled) reports its fenced VMs (`hostNodeId`, `virtualKind = vm`, FL-16 columns); Windows Home through the Windows Hypervisor Platform; `vm upgrade`                                |

---

## 1. Overview

### 1.1 Who runs it, where

The owner (or an admin acting for them) runs `ever-works-node vm …` **on the computer that will host the
VM**, in an elevated shell: `sudo` on Linux and macOS, "Run as administrator" on Windows. The host does
**not** need to be an enrolled node; it should not be one, because the point of the VM is that the
Agents' code never runs on the host. The npm package that provides the command is the same
`ever-works-node` package: `npx ever-works-node vm create` works on a host that has only Node.js.

### 1.2 What the owner gets

A VM named by the owner (default `<hostname>-vm`) that:

1. runs Debian 13 (the current stable cloud image; amd64, or arm64 on arm64 hosts) from the official
   cloud image, checked against the publisher's SHA-512 list before it is used;
2. has 2 vCPUs, 4 GB memory and a 20 GB disk cap by default (`--cpus`, `--memory`, `--disk`); the disk
   grows as it is used and can never take more of the host than its cap;
3. starts when the host starts and survives reboots;
4. runs `ever-works-node start --work` as the dedicated guest user `ewnode`, enrolled under the
   owner's account with the name the owner chose;
5. keeps Claude Code (and Codex) **switched off** until the owner signs them in, so the node advertises
   no CLI it cannot run and fails no job (owner can pass `--claude-token-file` at create time or run
   `vm claude-token` later, P2).

### 1.3 How it relates to FL-16

FL-16 lets the owner create Linux containers and Windows VMs **from the dashboard**, on an already
enrolled Linux host with Docker, through the management lane. It has no network fence: its children
reach whatever the host reaches. FL-21 is the opposite trade: a **local, elevated** command, any host OS,
**no** dashboard action, and a fence enforced by the host. The two do not conflict: an FL-21 VM is an
ordinary node; P3 lets an enrolled host report it with FL-16's `hostNodeId` / `virtualKind` columns.

---

## 2. Why now

> _"Why do our fleet nodes only run in Windows Hyper-V VMs?"_ (owner, 2026-12-04)

Ever's own fleet runs every node inside a hand-built Hyper-V VM (homelab `build-ewfleet-vm.ps1` and
`install-ewfleet-node.ps1`), because an agent's code once ran beside the owner's files on a flat LAN
(audit finding F1). The node itself is cross-platform and already runs on Linux inside those VMs; only
the VM builder is Windows-only. Every other owner who wants a safe node has to build their own VM and,
in practice, gets the fence wrong: NAT alone does **not** stop a guest from reaching the LAN or the host
(found on Ever's own PCs, 2026-11-07 and 2026-11-21). The owner asked for this as a product feature
(2026-12-04: _"yes, we need this !!!"_).

---

## 3. User stories

- **US-1 (P1).** As an owner on Windows Pro/Enterprise/Education, I run one elevated command and get a
  fenced Hyper-V VM with an enrolled node, without opening Hyper-V Manager.
- **US-2 (P1).** As an owner on a Linux server or workstation with KVM, I run one `sudo` command and get
  the same.
- **US-3 (P1).** As an owner with a local GPU model server, I let the VM reach exactly that one port on
  my computer so local agents use my GPU, and nothing else on my network.
- **US-4 (P1).** As an owner, I can prove at any time, from inside the VM, that it cannot reach my
  network or my computer (`vm fence-test`), and the setup refuses to enroll a VM whose fence fails.
- **US-5 (P1).** As an owner, I can list, start, stop and (only on purpose) destroy my fenced VMs.
- **US-6 (P1).** As an owner on Windows Home, I am told plainly that Hyper-V is not available on my
  edition and what my options are.
- **US-7 (P2).** As an owner on a Mac, I get the same with an arm64 guest on Apple Silicon.

---

## 4. Functional requirements

### 4.1 Host checks (`vm create`, `vm doctor`)

- **FR-1.** The command refuses to change anything unless it runs elevated (Windows: Administrator;
  Linux/macOS: root). It says exactly how to re-run it.
- **FR-2.** Windows: requires Hyper-V and its PowerShell module, the Virtual Machine Management service
  running, and a Windows edition that has Hyper-V. On Windows Home it stops with: _"Hyper-V is not
  available on Windows Home. Use Windows Pro, Enterprise or Education, or run the VM on a Linux or macOS
  computer."_ When Hyper-V is present but off, it prints the exact command to switch it on and says a
  restart is needed; it never switches Hyper-V on or restarts by itself.
- **FR-3.** Linux: requires `/dev/kvm` usable, `qemu-system-<arch>`, `qemu-img`, `nft` and systemd. A
  missing piece is named with the install command for the detected distribution family (Debian/Ubuntu,
  Fedora/RHEL, Arch). It never installs host packages by itself.
- **FR-4.** macOS (P2): requires Apple's hypervisor (Intel with VT-x or Apple Silicon), `qemu` (Homebrew)
  and `pf`.
- **FR-5.** Free space: the disk location needs at least the disk cap + 5 GB free; else it stops and names
  the free space and the `--dir` option.

### 4.2 The network fence (all backends)

- **FR-6.** The fence is enforced **outside the guest**, by the host: Hyper-V switch port ACLs on Windows;
  nftables rules that match the VM process's dedicated user on Linux; `pf` rules that match that user on
  macOS. Nothing inside the guest can change it.
- **FR-7.** The guest can open connections to public internet addresses only. Denied, IPv4: `0.0.0.0/8`,
  `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.0.0.0/24`,
  `192.168.0.0/16`, `198.18.0.0/15`, `224.0.0.0/3`; IPv6: `::/127`, `::ffff:0:0/96`, `64:ff9b::/96`,
  `64:ff9b:1::/48`, `2002::/16`, `fc00::/7`, `fe80::/10`, `ff00::/8`; `168.63.129.16/32` (the cloud
  host endpoint of Azure, where the host may itself be a cloud VM); **every address of the host itself**,
  public ones included; and the host's **public egress address** as the internet sees it (the home or
  office router's WAN address usually serves its admin page and port forwards into the LAN). The egress
  address is read at `create`, at every `start` and by `doctor`. Every P1/P2 backend carries IPv4 only
  and denies IPv6 entirely (Hyper-V: `::/0` in both directions; QEMU: IPv6 off plus a host rule).
- **FR-8.** The one exception, `--host-llm-gateway <IPv4>:<port>`: the guest may open TCP connections to
  that port on that address, and nothing else there (no other port, no UDP, no ICMP). The address must be
  one of this host's own addresses; any other is refused before anything is changed. Without the flag
  there is no exception.
- **FR-9.** The guest uses public DNS resolvers (1.1.1.1 and 9.9.9.9 by default, `--dns` to change, public
  addresses only); a private resolver would be denied by FR-7.
- **FR-10.** A fence that cannot be installed or verified stops `vm create` before the VM first boots (on
  Linux this includes a 45-second check, with no VM running, that the fence rules matched no traffic at all:
  a rule that matches the host's own traffic is removed at once and `create` stops), and
  `vm start` refuses to start a VM whose fence is missing (fail closed). On Linux the fence has two
  host layers so that one tool flushing the ruleset cannot open it: nftables rules **and** the VM
  service's own IP filter (systemd `IPAddressDeny=`, which a ruleset flush does not touch). The
  nftables fence is re-loaded whenever the system's nftables service restarts, and a watchdog checks
  the rules' content every 2 seconds; while they are missing or changed it freezes the VMs, re-applies
  the fence, thaws them, and logs it.
- **FR-11.** Inside the guest a second layer, the guest firewall, allows only DNS to the configured
  resolvers, TCP 80/443, NTP, ICMP echo, and the LLM exception if any, and denies every private range. It
  is defence in depth only; the fence test proves the host fence alone first.

### 4.3 No sharing

- **FR-12.** No shared folders, no clipboard, no host drives, no host credentials, no SSH keys, no host
  environment are given to the guest. Hyper-V: Guest Service Interface, Key-Value Pair Exchange and VSS
  integration off, checkpoints off. QEMU: no 9p/virtiofs/SMB, no port forwards, no guest agent.
- **FR-13.** The host↔guest channel is one serial line (Hyper-V named pipe / QEMU socket, readable only by
  an administrator). Guest → host: progress and fence lines. Host → guest: exactly `TOKEN <token>`,
  `CLAUDE <token>` / `CLAUDE SKIP`, `FENCE <ip:port …>`, `STATUS`, `POWEROFF`. The guest ignores anything
  else, validates each value strictly, and never echoes a secret. The host sends a secret **only in reply
  to the guest's `NEED-TOKEN` / `NEED-CLAUDE` line**, after the guest has masked the serial login prompt
  and switched the line to raw mode with echo off. The host strips control characters from everything it
  prints and acts only on lines that start with `EWF `.
- **FR-14.** The cloud-init seed disc carries **no secret** (no token, no key, no password); it is detached
  after the first boot and cloud-init is disabled in the guest when setup ends.

### 4.4 Unattended guest

- **FR-15.** The guest installs itself from the cloud image with cloud-init: hostname, the `ewnode` user,
  public DNS, the guest firewall, unattended security upgrades, Node.js (newest 26.x line from
  nodejs.org, SHA-256 checked), `ever-works-node` (the same version as the host's CLI unless
  `--node-version`), Claude Code and (unless `--no-codex`) Codex, and the node's systemd unit.
- **FR-16.** No login is configured: no password, no cloud default user (cloud-init `users: []`), the SSH
  server disabled, no login prompt on the serial line. The owner observes the guest through `vm status`
  and the serial channel.
- **FR-17.** Order: fence test with the guest firewall **off** (the host fence alone must hold) → guest
  firewall → packages and node → fence test with the guest firewall **on** → ask the host for the
  enrollment token → enroll → CLIs off until signed in → start the node → report `DONE`. Any `REACHABLE`
  stops the setup **before** enrollment and `vm create` exits non-zero with the failing lines.

### 4.5 Enrollment

- **FR-18.** The owner passes the one-time token by `--token-file <file>` (read once, then deleted like
  `enroll --token-file`) or types it when asked; it is never accepted as a plain argument (process lists
  and shell history), never written to the host's disk by the command, never logged, and sent to the
  guest only over the serial line. The command asks for it only when the guest is ready to enroll, so the
  15-minute validity is not spent on the install.
- **FR-19.** Up to three attempts; a rejected token asks again with the platform's reason.
- **FR-20.** `--api-url` defaults to `https://api.ever.works`.

### 4.6 Fence test

- **FR-21.** `vm fence-test <name>` (and both setup gates) runs from **inside** the guest: TCP connects to
  the host's own addresses, its default gateway, its DNS servers, well-known private targets
  (`10.0.0.1`, `172.16.0.1`, `192.168.0.1`, `192.168.1.1`, `100.100.100.100`, `100.64.0.1`,
  `169.254.169.254`), the host's public egress address (80, 443), the VM's own gateway, and one IPv6
  target, on common ports; none may connect. What counts as blocked depends on the backend: behind
  Hyper-V a port ACL drops silently, so only a **timeout** is blocked (a refusal means a packet got
  through and a host answered); with QEMU user-mode networking a host-side drop reaches the guest as a
  **refusal** that looks like a closed port, so a refusal or timeout counts as blocked **only if** the
  host's fence drop counters rose by at least the number of private probes during the test. The
  internet must answer (`https://<api host>/`, `https://registry.npmjs.org/`, `https://github.com/`).
- **FR-22.** **Host canary:** for the test the host opens a short-lived TCP listener on a random port on
  each of its own addresses, its loopback address and the VM's gateway address, and asks the guest to
  connect to all of them (with QEMU the guest's gateway `10.0.2.2` is the host's loopback). Any
  connection the host accepts is a fence failure, whatever the guest reports. The listener closes as soon
  as the test ends.
- **FR-23.** With `--host-llm-gateway`, the gateway port must connect, and every other probed port on that
  address must not.
- **FR-24.** Output: one line per target (`BLOCKED` / `REACHABLE`), the canary verdict, the internet
  checks, and `FENCE: <n> unexpected`; exit code 0 only when `n = 0`. `--json` prints one object.

### 4.7 Lifecycle

- **FR-25.** `vm list` shows each fenced VM on this host with backend, state, CPUs, memory, disk used/cap,
  node name and fence state.
- **FR-26.** `vm status <name>` adds the guest's own line (`ever-works-node status`) when it is running.
- **FR-27.** `vm start <name>` checks the fence first (FR-10). `vm stop <name>` asks the guest to shut
  down and waits up to 120 seconds before it powers the VM off (`--force` skips the wait). A VM keeps its
  start-with-host setting. When the host shuts down, the VM is shut down too, never saved: a saved VM
  writes its memory (the node credential, the Claude token) to the host's disk.
- **FR-28.** `vm destroy <name>` removes the VM, its disk and its state, and the per-VM fence objects. It
  requires the owner to type the name (or `--confirm <name>` for scripts). It never removes shared host
  objects (the Hyper-V switch and NAT, the Linux user and fence table, the image cache) while another
  fenced VM uses them; when the last VM goes, it removes them too, except the image cache
  (`vm destroy --purge-images` is separate and explicit). It does not unenroll the node from the
  platform; it prints how to remove the computer from the Fleet.
- **FR-29.** Nothing is ever deleted implicitly: `create` never overwrites an existing VM or disk (it
  stops and says so), and a failed `create` leaves what it built in place and prints `vm destroy <name>`
  as the way back.

### 4.8 Doctor

- **FR-30.** `vm doctor [name]` (read-only) checks: elevation, virtualization, tools, the fence objects of
  every VM against what they must be (deny list, exception, host self-deny, guards), the watchdog (Linux),
  free space, and, with `--fence-test`, runs FR-21 for each running VM. It exits non-zero on any finding.

---

## 5. Non-functional requirements

- **NFR-1.** No telemetry and no call to any Ever service from the host side: the host downloads only the
  cloud image and its checksum list; the guest downloads its own packages and talks to the platform.
- **NFR-2.** Idempotent and resumable: re-running `vm create` with the same name after an interruption
  continues from the last finished step (state file per VM), never re-creating what exists.
- **NFR-3.** Every host change is listed before it is made (`--dry-run` prints the plan and changes
  nothing).
- **NFR-4.** No secret in any log, state file, argv of a child process, or seed disc.
- **NFR-5.** Windows scripts are ASCII-only and parse on Windows PowerShell 5.1.
- **NFR-6.** Unit tests cover the fence policy, the generated host rules for every backend, the seed
  disc, the image conversion, the guest scripts' strict parsing, and the CLI; an end-to-end run on a
  real Windows and a real Linux host is recorded in the epic's lane notes.

---

## 6. Security model

- Threat: code running as root in the guest. It can change everything in the guest, the guest firewall
  included. It cannot change the host fence (FR-6), cannot see host files (FR-12), and can talk to the host
  only through the serial line, where the host accepts nothing but progress text (FR-13).
- Threat: a mistake in the fence. Countered by the two-stage in-guest test plus the host canary (FR-21,
  FR-22) before enrollment, `vm doctor`, and the watchdog.
- Threat: host services reachable without IP. Hyper-V sockets (`hv_sock`) bypass the port ACLs: a host
  service registered under the Hyper-V guest communication services that listens for every VM would be
  reachable. `vm doctor` lists those services, Enhanced Session is never used with these VMs, and QEMU
  VMs get no vsock or virtio-serial device.
- Residual (documented): on macOS, `pf` user matching covers TCP and UDP only, so ICMP echo from the VM
  process to a private address is not matched (no data channel to a service). The serial named pipe on
  Windows is readable by administrators only. The guest's own node credential lives inside the guest.
- Residual (documented): on macOS, pf evaluates our anchor where the main ruleset says (`anchor "com.apple/*"`):
  a `pass quick` rule placed before it by another tool, or in an anchor sorted before ours, gets past the fence.
  The watchdog and `vm doctor` check that the anchor is evaluated and no interface is skipped, not the rules of
  other tools. A `pfctl -d` leaves the VMs unfenced for up to 2 s, until the watchdog freezes them.

---

## 7. Data

Host-local state only, per VM: name, backend, sizes, addresses, fence parameters, step reached, disk
path, image checksum; no secret. Linux/macOS: `/var/lib/ever-works-vm/<name>/`; Windows:
`%ProgramData%\EverWorks\VMs\<name>\` (the disk may live on another drive, `--dir`). No platform API,
schema or web change in P1–P2.

---

## 8. Out of scope

- Creating fenced VMs from the dashboard (FL-16 owns dashboard-created machines).
- Windows guests.
- GPU passthrough into the VM (the LLM gateway exception is how a VM uses a host GPU).
- Inbound access to the VM (no port forwards; the node is pull-only).

---

## 9. Acceptance criteria

- [ ] `ACC-FL21-01` (FR-1–5) `vm create` refuses without elevation, on Windows Home, and with a missing
      tool, each with the exact message; `--dry-run` lists every change and makes none.
- [ ] `ACC-FL21-02` (FR-6–11, FR-21–24) On a real Windows Pro host (Hyper-V) and a real Linux host (KVM),
      `vm fence-test` reports every private target, the host's own LAN and public addresses and the VM
      gateway `BLOCKED`, the canary not reached and the internet reachable, both with the guest firewall
      on and with it flushed (`nft flush ruleset` as root inside the guest).
- [ ] `ACC-FL21-03` (FR-8, FR-23) With `--host-llm-gateway` on a host that serves one, that port answers
      and every other port of that address and every other host address stay `BLOCKED`.
- [ ] `ACC-FL21-04` (FR-15–20) The created VM's node shows **online** in the owner's Fleet with the chosen
      name; the token was typed (or passed by file) and appears in no log, state file or argv.
- [ ] `ACC-FL21-05` (FR-12–14) Hyper-V: integration services GSI/KVP/VSS off, no shared folder; QEMU: no
      share or forward in the command line; the seed disc holds no secret and is detached after setup.
- [ ] `ACC-FL21-06` (FR-25–29) `list`, `status`, `stop`, `start` work on both hosts; `destroy` asks for the
      name, removes only that VM, and keeps the shared objects while another VM uses them.
- [ ] `ACC-FL21-07` (FR-10) On Linux, deleting the fence table while the VM runs is undone by the watchdog
      within 30 seconds, and `vm start` refuses while the fence is missing.
- [ ] `ACC-FL21-08` (P2) The same on a Mac, or the lane notes say that no Mac was available.

---

## 10. References

- Plan: [`./plan.md`](./plan.md) · Tasks: [`./tasks.md`](./tasks.md)
- Program: [`../README.md`](../README.md) · Related: [FL-16](../FL-16-virtual-computers/spec.md)
- Prior art (Ever's own fleet, homelab repo): `scripts/owner/build-ewfleet-vm.ps1` (fence design, LLM
  gateway exception, rollback), `scripts/owner/install-ewfleet-node.ps1` (unattended install, serial
  channel), `scripts/owner/ewfleet-guest/` (`firstboot.sh`, `fence-test.generic.sh`, `nftables.conf`,
  `enable-local-llm.sh`).
