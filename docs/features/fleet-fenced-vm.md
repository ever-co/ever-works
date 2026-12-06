---
id: fleet-fenced-vm
title: Fenced VM — run the node in an isolated VM
sidebar_label: Fenced VM
description: One elevated command creates a VM on your own computer, installs the Ever Works node inside it, proves that the VM can reach the internet only, and enrolls it. Agents then work inside the VM, never on your computer or your network.
---

# Fenced VM

A fleet node runs the code that Agents write. That code should never reach your home or office network, the computer
it runs on, or your private overlay network (Tailscale and the like). A **fenced VM** keeps it away from all of them:

```bash
sudo npx ever-works-node vm create          # Linux (KVM)
```

The command creates a VM on this computer, installs the Ever Works node inside it, proves the fence from inside the
VM, and then enrolls the node with the one-time token you paste. Agents run in the VM from then on.

:::info Status

Linux hosts with KVM and Windows Pro with Hyper-V: available. macOS (QEMU with Apple's hypervisor): built, not yet tested on a Mac. Spec:
[FL-21](https://github.com/ever-co/ever-works/tree/develop/docs/specs/features/fleet/FL-21-fenced-vm).

:::

## What the fence allows

The VM reaches **the public internet only**. **This computer** enforces the fence, outside the VM, so nothing that
runs inside it can turn the fence off, not even root:

- denied: every private address (`10/8`, `172.16/12`, `192.168/16`), carrier-grade NAT and Tailscale (`100.64/10`),
  link-local and cloud metadata (`169.254/16`), loopback, multicast, all IPv6, **every address of this computer**
  (its public ones too) and its **public internet address** (your router's admin page and port forwards);
- the VM uses public DNS resolvers (1.1.1.1 and 9.9.9.9 by default, `--dns` to change them);
- one optional exception, `--host-llm-gateway <ip>:<port>`: one TCP port of a model server that runs **on this
  computer** (a local GPU gateway). Any other address is refused.

Nothing is shared with the VM: no folders, no clipboard, no credentials. The only link between this computer and the
VM is a serial line, which carries the setup progress out and the enrollment token in.

## Before it enrolls, the VM proves the fence

The VM tests the fence from inside twice: once with its own firewall off, so only the host fence counts, and once
with its firewall on. Each time it tries the addresses of this computer, its router and its DNS servers, well-known
private, Tailscale and cloud-metadata addresses, and IPv6. While it does, this computer runs a short-lived
**canary**, a listener on all its addresses. Every attempt must fail. On Linux, the host fence must also have
recorded dropping each attempt. The canary must stay silent, and the internet must answer. If anything else
happens, the VM is stopped and nothing is enrolled.

Run the same test at any time:

```bash
sudo ever-works-node vm fence-test <name>
sudo ever-works-node vm doctor --fence-test
```

## Commands

| Command                                                                                                                               | What it does                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `vm create [--name] [--cpus 2] [--memory 4096] [--disk 20] [--host-llm-gateway ip:port] [--token-file f] [--subnet cidr] [--dry-run]` | Create, install, prove the fence, enroll. `--dry-run` lists every change and makes none.                                                |
| `vm list`                                                                                                                             | The fenced VMs on this computer.                                                                                                        |
| `vm status <name>`                                                                                                                    | Its state, the fence, and the node's own status.                                                                                        |
| `vm start <name>` / `vm stop <name> [--force]`                                                                                        | Start (refused while the fence is not intact); shut down (the guest gets 2 minutes).                                                    |
| `vm destroy <name>`                                                                                                                   | Delete the VM, its disk and its state. Asks you to type the name; cannot be undone.                                                     |
| `vm fence-test <name>` / `vm doctor [name]`                                                                                           | Prove the fence now; check the host and every fence.                                                                                    |
| `vm claude-token <name> [--token-file f]`                                                                                             | Sign Claude Code in inside a running VM. The setup-token comes from `claude setup-token`; it is never printed or kept on this computer. |

The enrollment token comes from **Fleet → Add computer → Headless node**. It is valid for 15 minutes, so
`vm create` asks for it only when the VM is ready to enroll. You can paste it (it is not shown), or pass it as a
file with `--token-file` (mode 0600; the command waits for the file to appear and deletes it after reading).
Claude Code stays off in the VM until you sign it in: at create time with `--claude-token-file`, or later with
`vm claude-token <name>` (the VM must be running and its fence intact).

## Linux details

Requirements: root, `/dev/kvm`, QEMU, `qemu-img`, UEFI firmware (OVMF) and nftables. On Debian or Ubuntu, install
them with `apt-get install qemu-system-x86 qemu-utils ovmf nftables`; `vm create` tells you what is missing.

How it works: QEMU runs as the dedicated user `ever-works-vm` with user-mode networking. Every connection the VM makes
is a connection of that process, so two host layers can match it:

1. nftables rules that apply **only** to that user's sockets;
2. systemd's IP filter on the VM's service, which stays in place even if another tool flushes the firewall.

A watchdog puts the nftables rules back within 2 seconds and freezes the VM while they are missing. Before the first
boot, `vm create` checks for 45 seconds that the new rules match **no** traffic of this computer.

## Windows details

Requirements: Windows 10/11 **Pro, Enterprise or Education** (or Windows Server) with Hyper-V turned on, and an
**elevated** terminal (Run as administrator). Windows Home has no Hyper-V: `vm create` says so and stops. To turn
Hyper-V on, run `Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V -All` as administrator and
restart; `vm create` prints that command but never runs it.

How it works: the VM is a Generation 2 Hyper-V VM (Secure Boot with the Microsoft UEFI CA template) on an internal
switch, `EverWorks-VM`, with a NAT for `192.168.250.0/24`. `--subnet` picks another private /24 when that one is
taken (by this computer's own network, or by another NAT); every fenced VM on a computer shares the switch, so they
all use the first VM's subnet and the same `--dir`. The fence lives in the VM's **switch port**, outside the VM:

1. port ACLs deny every private, carrier-grade NAT, link-local and IPv6 range, every address of this computer and its
   public internet address, in both directions;
2. the gateway address is allowed (the VM needs it to find the NAT), and an extended port ACL drops every IP packet
   to it, so the VM cannot reach this computer through it;
3. with `--host-llm-gateway`, one TCP port of that address is allowed above an extended deny of everything else there.

A host firewall rule that blocks inbound traffic from the VM subnet stays as a second layer. Nothing is shared with
the VM: no folders, and the Guest Service Interface (file copy), Key-Value Pair Exchange and VSS integration services
are off. The VM has exactly one network adapter. Checkpoints are off, and when Windows shuts down it shuts the VM down
(it never saves the VM's memory to disk). `vm start` and `vm status` check all of this; `vm start` puts back a rule
that is missing (a new address of this computer, say), checks again, and starts the VM only when nothing is missing.

The serial line is the VM's COM1, a named pipe that gets a new random name on every start. Before anything is sent
on it (the enrollment token above all), `vm` asks Windows which process serves the pipe and goes on only when it is
this VM's own Hyper-V worker process: a program that created the pipe first to pose as the VM is refused.

Files: `C:\ProgramData\EverWorks\VMs`: the Debian image, converted once to VHDX, and one folder per VM with its state,
its seed and a dynamic VHDX disk that grows as it is used. `vm` creates the folder with its permissions already set:
it belongs to Administrators, and only Administrators and SYSTEM may use it. Every `vm` command checks that this is
still so, for the folder, everything in it and the folders above it, before it reads a state file. Any user can create
folders under `C:\ProgramData`, so a folder that someone else made or changed is refused, not repaired: check what is
in it, remove it if it is not yours, and run the command again (or use `--dir`). The PowerShell that `vm` runs never
touches the disk: it goes to PowerShell on its standard input.

Not yet: a VM set to start with Windows starts through Hyper-V, without the checks `vm start` runs (a changed public
address of this computer is denied only after the next `vm start`).

## macOS details

Built, not yet tested on a Mac: treat it as a preview until its end-to-end test has run.

Requirements: root (`sudo`), Apple's hypervisor (`sysctl kern.hv_support` is 1: every Apple Silicon Mac and most
recent Intel Macs), and QEMU from Homebrew (`brew install qemu`, which also brings the UEFI firmware). Apple Silicon
runs an arm64 Debian guest, an Intel Mac an x86_64 one.

How it works: QEMU runs as the hidden user `_everworksvm`, started by launchd, with user-mode networking. Every
connection the VM makes is a connection of that process, so a `pf` anchor, `com.apple/250.EverWorksVM`, decides
what it reaches. The stock `/etc/pf.conf` evaluates it, and `vm` switches pf on. The anchor drops that user's TCP
and UDP to every private, carrier-grade NAT, link-local and IPv6 address, to every address of this Mac (`self`)
and to its public addresses; `--host-llm-gateway` opens one TCP port.

A root watchdog keeps pf on and checks, every 2 seconds, that pf still evaluates the anchor (a VPN or firewall tool
that replaces the main pf rules can drop it), that no network interface is skipped, and that the anchor is exactly
the fence `vm` applied. It reloads the anchor when the Mac's IPv4 addresses change, because `self` only covers the
addresses that exist when the rules load. While anything is off, it freezes the VMs. A VM starts only while the
watchdog confirms the fence. pf matches users for TCP and UDP only, so ICMP (ping) is not
fenced.

Files: everything lives under `/Library/Application Support/EverWorks` (root's, on every Mac): `VMs` (the image
cache and one folder per VM), `fence` and `libexec` (the fence and its scripts), plus `works.ever.vm.*` jobs in
`/Library/LaunchDaemons`. `vm` refuses folders that anyone but root can change.
