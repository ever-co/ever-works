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

Linux hosts with KVM: available. Windows (Hyper-V): next. macOS: planned. Spec:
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

| Command                                                                                                               | What it does                                                                             |
| --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `vm create [--name] [--cpus 2] [--memory 4096] [--disk 20] [--host-llm-gateway ip:port] [--token-file f] [--dry-run]` | Create, install, prove the fence, enroll. `--dry-run` lists every change and makes none. |
| `vm list`                                                                                                             | The fenced VMs on this computer.                                                         |
| `vm status <name>`                                                                                                    | Its state, the fence, and the node's own status.                                         |
| `vm start <name>` / `vm stop <name> [--force]`                                                                        | Start (refused while the fence is not intact); shut down (the guest gets 2 minutes).     |
| `vm destroy <name>`                                                                                                   | Delete the VM, its disk and its state. Asks you to type the name; cannot be undone.      |
| `vm fence-test <name>` / `vm doctor [name]`                                                                           | Prove the fence now; check the host and every fence.                                     |

The enrollment token comes from **Fleet → Add computer → Headless node**. It is valid for 15 minutes, so
`vm create` asks for it only when the VM is ready to enroll. You can paste it (it is not shown), or pass it as a
file with `--token-file` (mode 0600; the command waits for the file to appear and deletes it after reading).
Claude Code stays off in the VM until you sign it in.

## Linux details

Requirements: root, `/dev/kvm`, QEMU, `qemu-img`, UEFI firmware (OVMF) and nftables. On Debian or Ubuntu, install
them with `apt-get install qemu-system-x86 qemu-utils ovmf nftables`; `vm create` tells you what is missing.

How it works: QEMU runs as the dedicated user `ever-works-vm` with user-mode networking. Every connection the VM makes
is a connection of that process, so two host layers can match it:

1. nftables rules that apply **only** to that user's sockets;
2. systemd's IP filter on the VM's service, which stays in place even if another tool flushes the firewall.

A watchdog puts the nftables rules back within 2 seconds and freezes the VM while they are missing. Before the first
boot, `vm create` checks for 45 seconds that the new rules match **no** traffic of this computer.
