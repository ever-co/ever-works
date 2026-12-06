# FL-21 — Fenced VM · Task breakdown

> Ordered, executable tasks derived from [`plan.md`](./plan.md). Each carries explicit file paths and its
> tests (Constitution VI). Tasks in the same wave touch different files and may run in parallel.

**Feature ID**: `FL-21-fenced-vm`
**Spec**: [`./spec.md`](./spec.md) · **Plan**: [`./plan.md`](./plan.md)
**Status**: `P1 Linux shipped in #3504 (T-01–T-04, T-06; T-07 Linux e2e on EVERTECH3); T-05 Hyper-V + T-07 Windows e2e (EVERDESK4) in #3505; T-08 macOS code + specs and T-09 `vm claude-token` built (macOS e2e waits for a Mac)`
**Last updated**: 2026-12-04

---

## How to use

- All code is in `apps/node` (Vitest). Run `pnpm --filter ever-works-node test` and
  `pnpm --filter ever-works-node type-check` from the root.
- New modules go under `apps/node/src/core/fenced-vm/` and are exported from its `index.ts`; the CLI file
  is `apps/node/src/cli/vm-command.ts`. Interfaces are fixed in plan §4: implement them as written, and
  change the plan in the same PR if one must change.
- No shell on the host side: argv arrays through an injected runner. No secret in any log, state file,
  argv, seed or test fixture (use obviously fake values).
- Windows scripts: ASCII only, PowerShell 5.1.
- Commit style: `feat(node-vm): …`, `test(node-vm): …`, `docs(node-vm): …`.
- Each task ends as one PR into `develop`. Fleet agents cannot run commands, so every PR is tested by the
  lead before merge (specs, type-check, Prettier) and the backends again on real hosts (wave 4).

---

## Wave 1 — pure building blocks (parallel)

- [x] **T-01** Policy + state. `fenced-vm/policy.ts`, `fenced-vm/state.ts`, `fenced-vm/index.ts`, specs
      `policy.spec.ts`, `state.spec.ts`. Plan §4.1–4.2. Tests: every FR-7 range denied and a public
      address allowed (`isPublicIpv4`), `parseLlmGateway` refuses non-own / private-but-not-own / bad port,
      name and size bounds, state round trip and atomic write, `defaultVmRoot` per platform.
- [x] **T-02** Seed ISO + image. `fenced-vm/seed-iso.ts`, `fenced-vm/image.ts`, specs `seed-iso.spec.ts`,
      `image.spec.ts`. Plan §4.3–4.4. Tests: ISO round trip through a minimal reader in the spec (PVD,
      Joliet SVD, both directory trees, names `user-data` / `meta-data` / `network-config`, volume id
      `CIDATA`); qcow2 reader on a qcow2 built in the test (one plain cluster, one zlib-compressed
      cluster, one unallocated, one with the "reads as zero" flag) gives the right bytes; refusals
      (backing file, encryption, unknown compression type, external data file, extended L2, bad magic); VHD footer checksum and geometry; `fetchVerifiedImage` keeps nothing
      on a checksum mismatch (injected fetch).

## Wave 2 — the guest (after T-01)

- [x] **T-03** Cloud-init + guest kit + channel. `fenced-vm/cloud-init.ts`, `fenced-vm/guest-kit.ts`,
      `fenced-vm/serial-channel.ts`, `fenced-vm/canary.ts`, `fenced-vm/fence-test.ts` + specs. Plan
      §4.5–4.7, spec FR-11–24 (`users: []`, getty masked and echo off before any `NEED-…`, the
      token file owned by `ewnode` in a 0700 `/run` directory, `FENCE` as `ip:port` items). Port the homelab guest scripts named in plan §10 (read them in the
      spec's references; behaviour must match: order of the gates, strict token regexes, CLIs off until
      signed in, `touch /etc/cloud/cloud-init.disabled`). Tests: YAML of all three documents parses,
      `users` is an empty list, no `ssh_authorized_keys`/password, the getty mask is in `bootcmd`, every generated file has LF only, `networkConfig` matches the VM's
      MAC and sets `eth0`; the LLM set appears only with an exception;
      `sanitizeGuestLine` strips controls; `parseFenceOutput` counts unexpected lines; `fenceTargets`
      includes every host address, loopback, the VM gateway, the public egress address and the canary
      port; the canary reports a real connection (loopback test); `judgeFence` fails Hyper-V on any
      refusal, fails QEMU when the drop counters rose less than the private probes, and fails both on any
      canary hit.

## Wave 3 — backends and CLI (after T-02, T-03; parallel)

- [x] **T-04** Linux KVM backend. `fenced-vm/backend.ts` (interface + `backendFor`),
      `fenced-vm/backends/linux-kvm.ts` + spec. Plan §4.8, §5.2. Tests (injected runner/fs): `check`
      names each missing tool with the distro's install command; the nft file text (positive `skuid`
      match + jump, no `skuid !=` anywhere, no drop outside `vm_egress`, counters, LLM rule before the
      drops, `fib daddr type local`); unit files (fail-closed `ExecStartPre`, `BindsTo=` fence,
      `IPAddressDeny=` layer, quoted `ExecStart`, `ExecStop` + `TimeoutStopSec`, caps, hardening), the
      nftables drop-in and the watchdog; QEMU argv has none of the forbidden options listed in plan §5.2
      and has `ipv6=off`, `-no-user-config` and the two UEFI pflash drives (never SeaBIOS); the 45 s
      zero-counter selector check runs before the first boot and deletes the table on any non-zero counter;
      `destroy` keeps shared objects while another VM exists.
- [x] **T-05** Windows Hyper-V backend. `fenced-vm/backends/hyperv.ts` (+ generated script templates) +
      spec. Plan §5.1. Tests: Home edition detected by `EditionID` (not the localized caption);
      `::/0` denied; `-AutomaticStopAction ShutDown`; automatic start only after `verifyFence`; script text is ASCII; every deny ACL; gateway allow;
      extended weight 10 deny to the host; LLM exception order (11 deny, 20 allow TCP port, then basic
      `/32` allow); GSI/KVP/VSS off by GUID; COM1 pipe path; overlapping NetNat refused with its name;
      `verifyFence` reports a missing ACL.
- [x] **T-06** CLI. `apps/node/src/cli/vm-command.ts` + `vm-command.spec.ts`, registration in
      `apps/node/src/cli/program.ts`, `apps/node/README.md` section "Fenced VM", user doc
      `docs/features/fenced-vm.md` (+ `apps/docs/sidebarsPlatform.ts` entry). Plan §1 flow, §6. Tests
      with a fake backend: resumable steps, `--dry-run` changes nothing, token only by file or prompt
      (no `--token`), the token file is deleted after reading and never logged, three enroll attempts,
      `destroy` needs the typed name, exit codes.

## Wave 4 — prove it (lead, real hosts; not a fleet task)

- [x] **T-07** (Linux: done on EVERTECH3; Windows: done on EVERDESK4; see `docs/internal/fleet/lanes/FL-21.md`) End to end on Windows Pro + Hyper-V and on Linux + KVM: ACC-FL21-02…07, recorded in
      `docs/internal/fleet/lanes/FL-21.md` (commands, fence output, node online in Fleet, rollback).
      Fixes found here go in as follow-up PRs.

## Wave 5 — macOS (P2)

- [x] **T-08** (code + unit specs; e2e waits for a Mac) macOS backend. `fenced-vm/backends/macos-qemu.ts` + spec. Plan §5.3. Tests on generated
      text (pf anchor, launchd plist, QEMU argv for arm64 and x86_64). E2E only when a Mac is available.
- [x] **T-09** `vm claude-token <name>` (serial `CLAUDE`), spec FR (P2).
