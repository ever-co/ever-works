# Ever Works Node (`apps/node`)

Headless execution node: a CLI and long-running service that registers **this machine** with an
Ever Works platform, keeps it visible in the Fleet settings page with a regular heartbeat, and —
with `--work` — **leases and executes platform work** on it.

This app also **owns the shared node core** (`src/core/`) — enrollment, heartbeat, capability
detection and config persistence are written once here and imported by `apps/desktop-node`, so the
headless and desktop shells can never drift apart (PRD §3.3).

## Install

The node ships on npm as the public package **`ever-works-node`** — one command per machine, no
monorepo checkout:

```bash
npm install -g ever-works-node     # Node.js >= 22
ever-works-node --version
ever-works-node capabilities       # what this machine would advertise, before enrolling
```

The published package is a single bundled `cli.js` (see `build.js`); its only runtime dependencies are
two optional native addons, so an install never fails on a machine one of them cannot run on:

- `@napi-rs/keyring` for the OS keychain — where its prebuilt binary is unavailable the install still
  works, with the credential in the owner-locked config file instead;
- `@homebridge/node-pty-prebuilt-multiarch` (`^0.15.0`), the terminal behind sessions and a live view's
  terminal channel. Without it the node runs, but without the `sessions` capability.

npm skips an optional dependency it cannot install without a word (0.2.10 pinned the terminal addon at
`^0.13.1`, whose engines stop below Node 25, so on Node 26 it was never installed). `ever-works-node
doctor` prints a `terminal` line either way; when the addon is missing it names the package, the Node
and the fix — `npm install -g "@homebridge/node-pty-prebuilt-multiarch@^0.15.0"` as the user who
installed `ever-works-node` — and the app shows the same reason on the computer's Sessions tab. No restart
is needed: the session daemon (which outlives node restarts) retries the load every 30 s, and a daemon
started by an older node, which does not retry, is let go by the node and replaced (about 5 minutes,
its idle window). npm 11 may print `npm warn install-scripts` for the terminal addon: harmless, its
prebuilt binaries ship inside the package and need no install script. On musl Linux (Alpine) the node
refuses the terminal addon (0.15 loads its glibc build there and crashes on spawn): run it on a glibc
distribution for sessions.

The unattended-run scripts ship inside the package. After a global install the Windows installer is
at:

```powershell
& "$(npm root -g)\ever-works-node\packaging\windows\install-service.ps1" -Work
```

(Windows: [NSSM](https://nssm.cc) is optional — with it the script registers a real Windows service,
without it a boot-time Scheduled Task. Either way it registers `node.exe` running the package's
`cli.js` directly — never npm's `.ps1`/`.cmd` shims, which service managers cannot launch — and
re-running it re-applies the current flags. From a source checkout pass
`-CliPath <checkout>\apps\node\dist\cli.js`. The systemd unit for Linux is under `packaging/systemd/`.)

**From source** instead — in the monorepo, `pnpm build:node` builds the node and its workspace
dependencies into `apps/node/dist/`, and `cd apps/node && npm link` puts `ever-works-node` on `PATH`
pointing at that checkout.

## Commands

```bash
ever-works-node enroll --api-url <url> --token <one-time-token> [--name <label>] [-i <seconds>] [--min-free-disk <mib>] [--workspace-max-age <days>]
ever-works-node start [-i <seconds>] [--work] [--concurrency <count>] [--claude-path <file>] [--codex-path <file>] [--workspace-root <dir>] [--min-free-disk <mib> | --no-disk-floor] [--workspace-max-age <days>] [--workspace-max-count <n>]
ever-works-node pause [--local-only]
ever-works-node resume [--local-only]
ever-works-node unenroll [--local-only]
ever-works-node status
ever-works-node capabilities
ever-works-node doctor [--workspace-root <dir>] [--max-age <days>] [--max-count <n>] [--offline] [--json]
ever-works-node gc [--workspace-root <dir>] [--max-age <days>] [--max-count <n>] [--dry-run] [--offline]
ever-works-node policy [--allow-skip-permissions on|off] [--allow-shell-commands on|off] [--restricted-mode on|off] [--allow-mcp-bridge on|off]
ever-works-node local-ai list [--json]
ever-works-node local-ai probe [--json]
ever-works-node local-ai test [--provider <id>] [--model <id>] [--api <api>] [--timeout <seconds>] [--json]
```

- **`enroll`** consumes a one-time token from the platform's Fleet page (`POST /api/fleet/enroll`)
  and writes `{apiUrl, nodeId, capabilities, …}` to the OS config directory, with the credential
  itself going to the OS keychain where one exists.
- **`start`** runs the heartbeat loop (`POST /api/fleet/heartbeat`, default every 60s) with
  exponential backoff on failure, refreshing capability tags on every beat, until SIGINT/SIGTERM.
  With **`--work`** it also runs the worker host: lease → execute → report against
  `POST /api/fleet/jobs/*`. This is opt-in on purpose — enrolling a machine and letting it run the
  owner's commands are two different consents. `--claude-path` / `--codex-path` pin the model CLIs
  for this process and `--workspace-root <dir>` sets the **absolute** directory the per-Task
  worktrees of agent tasks live under (default `EVER_WORKS_NODE_WORKSPACE_ROOT`, then
  `~/.ever-works/fleet-workspaces`); a relative path is a usage error.
- **`pause` / `resume`** drain and undrain this machine. Pausing stops leasing **immediately** and
  lets in-flight jobs finish and report — it is not a kill. It tells the platform
  (`POST /api/fleet/pause`, so the scheduler stops offering work) _and_ records the intent locally,
  so a service restart comes back paused. A paused node keeps heartbeating: a drained machine that
  vanishes from Fleet is indistinguishable from a dead one.
- **`policy`** shows or changes this machine's **local execution policy** — what a platform job may
  make the PC do, decided here and never by the platform. Both switches are **off** by default:
  `--allow-skip-permissions` (run the model CLI with its permission checks off) and
  `--allow-shell-commands` (run a job's setup, command steps and acceptance checks, and lease
  `acceptance-checks` jobs — repository code, after a model step possibly code the model wrote).
  `--restricted-mode` (default **on**) adds Claude Code's `--restricted` when supported.
  `--allow-mcp-bridge` (default **on**, since 0.2.7) decides whether a job may start the platform MCP
  bridge — platform tools for the model under a run-scoped credential; with it off, a job whose
  Agent has external tools enabled is refused instead of running with them. A job that
  needs a switch that is off is refused before anything is provisioned, naming the switch. Restart the service after a change. See the fleet session trust model, controls 18 and 22.
- **`unenroll`** retires the machine — `POST /api/fleet/unenroll` deletes the registration, then the
  local credential is erased. The local erase happens **even if the API call fails**: a
  decommissioned laptop holding a live fleet secret is the worse outcome.
- **`status`** prints the local enrollment with the credential reported but never shown, including
  where it is stored and whether the node is paused.
- **`capabilities`** prints the tags this machine would report, without enrolling (local-AI tags
  included: it probes the configured providers once).
- **`local-ai list | probe | test`** — see "Local AI providers" below. `list` prints the resolved
  configuration without touching the network; `probe` asks every provider for its health and models
  and says whether each bound agent CLI could take a Task (exit `1` if not); `test` sends one tiny
  real request per wire API to one provider (exit `1` if any fails). None of them writes the config,
  and none prints a key — only where it is read from.
- **`doctor`** is read-only: free space on the workspace volume against the disk floor, the workspace
  root, how many Task worktrees and repository pools it holds, and — per worktree — what `gc` would do
  and why. `--json` emits one object for scripts. Works whether or not the machine is enrolled.
  Both `doctor` and `gc` inspect the root the node's last `start --workspace-root` recorded in the
  config, and the header says where the root came from — `--workspace-root`, the config, or the
  process default. That matters when the service runs as its own account: the default resolves under
  the account running the CLI, so a bare `doctor` there would answer about an empty directory that is
  not the node's tree at all. Pass `--workspace-root` when the header says the root is only a default.
- **`gc`** runs the workspace reaper (see "Disk floor and workspace GC" below). `--dry-run` prints the
  plan and removes nothing; `--max-age` / `--max-count` override the stored policy for that run only.
  Exit `1` when a planned removal failed — nothing is ever force-deleted.

`--local-only` skips the API call, for a machine being drained or decommissioned offline.

Exit codes: `0` ok, `1` failure, `3` not enrolled (so provisioning scripts can branch on it).

## Fenced VM (`vm`)

Run the node inside an isolated VM on this computer instead of on the computer itself (FL-21). As root:

```bash
sudo ever-works-node vm create --name office-vm      # creates, installs, proves the fence, enrolls
sudo ever-works-node vm list | status <name> | start <name> | stop <name> | destroy <name>
sudo ever-works-node vm fence-test <name>             # prove the fence from inside, now
sudo ever-works-node vm doctor --fence-test
sudo ever-works-node vm claude-token <name>           # sign Claude Code in inside the VM (setup-token, hidden)
```

On Windows (Pro, Enterprise or Education, with Hyper-V on), run the same commands without `sudo` in a terminal
opened with **Run as administrator**: `ever-works-node vm create --name office-vm`.

The VM reaches the public internet only. The host enforces this: Linux uses nftables rules for the VM process's own
user plus systemd's IP filter. Every private, Tailscale/CGNAT, link-local and loopback address, all IPv6, and every
address of the host are denied. One optional exception is `--host-llm-gateway <ip>:<port>`, a model server on this
computer. On Windows (Pro or above, elevated), Hyper-V switch port ACLs do the same on an internal switch with a NAT.
The guest proves the fence twice, with a host canary, before it gets the one-time enrollment token. Linux (KVM) and
Windows (Hyper-V) are supported; macOS (QEMU with Apple's hypervisor, a `pf` fence) is built but not yet tested on
a Mac. Details:
[`docs/features/fleet-fenced-vm.md`](../../docs/features/fleet-fenced-vm.md).

## Config file

| Platform | Location                                                             |
| -------- | -------------------------------------------------------------------- |
| Windows  | `%APPDATA%\ever-works-node\node-config.json`                         |
| macOS    | `~/Library/Application Support/ever-works-node/node-config.json`     |
| Linux    | `$XDG_CONFIG_HOME/ever-works-node/node-config.json` (or `~/.config`) |

`EVER_WORKS_NODE_CONFIG` overrides the path entirely.

`EVER_WORKS_NODE_API_URL` overrides the **API origin** the node talks to, for every call after
enrollment (heartbeat, lease, job heartbeat, complete, pause, unenroll). It exists so a bad build on
the origin a fleet was enrolled against cannot orphan the machines: pin them at a stable origin,
restart, and they keep working while the fix ships.

```
EVER_WORKS_NODE_API_URL=https://apistage.ever.works   # stage
EVER_WORKS_NODE_API_URL=https://api.ever.works        # prod
```

Four rules, all deliberate:

- **It does not affect `enroll`.** Enrollment mints a credential against the origin given with
  `--api-url`, and that is the origin stored in the config. A pin that silently redirected it would
  store a secret as belonging to a platform that never issued it.
- **It is never written back to this file.** Unsetting the variable is a complete undo.
- **Empty means unset.** `EVER_WORKS_NODE_API_URL=` in a unit file turns the override off; it never
  means "no API".
- **A malformed value stops the node at startup** with a URL error, rather than becoming a
  mystifying 403/404 at the first request.

A pin pointing at a platform this node did **not** enrol against will be refused with 401 on every
call — the node has no credential there. `status` and `doctor` both print the effective origin, name
where it came from, and warn explicitly about that mismatch. The full procedure is
`docs/runbooks/FLEET_BREAK_GLASS.md`.

**The credential does not live in this file when it does not have to.** With an OS keychain
available (macOS Keychain, Windows Credential Manager, Linux Secret Service — all reached through
the `@napi-rs/keyring` SDK) the secret is stored there and the file records only
`"secretStorage": "keychain"`. Where no keychain exists — headless servers, containers — it falls
back into the file and **says so loudly**, on every load and every save.

Either way the file is locked to its owner: mode **0600** at creation and re-chmod'ed after write on
POSIX, and on Windows an inheritance-stripped owner-only ACL applied with `icacls`. Windows is no
longer skipped.

`EVER_WORKS_NODE_DISABLE_KEYCHAIN=1` forces the file fallback (the container image sets it, because
a container never has a keychain and a surprise warning is worse than a declared choice).

## Capability tags

Detected at enroll and re-detected on **every heartbeat**, so installing Docker or Git on a running
node shows up in Fleet without a restart:

`os:<platform>` · `arch:<arch>` · `node:<major>` · `terminal` · `workspace` · plus `docker`, `git`,
`display`, `browser`, `gpu` and `gpu:<vendor>` when present, and the local-AI family (`local-ai`,
`local-ai:<kind>`, `local-model:<id>`, `local-agent:<cli>`, see "Local AI providers"). Tags are
normalized with the same rules the server applies (trim → 32 chars → dedupe → max 32 by default), so
what the node reports is exactly what Fleet stores.

**Extra tags.** What detection cannot see — a VM whose model server runs on the GPU host shows no GPU —
the operator declares: `"extraCapabilities": ["gpu", "gpu:nvidia"]` in the config file, or
`EVER_WORKS_NODE_EXTRA_CAPABILITIES=gpu,gpu:nvidia` in the node's environment (the two are merged).
They are ADDED after the capability selection, at most 8, in the tag grammar (lower-case letters,
digits, `.`, `_`, `-`, `family:value`). Tags the node decides itself are refused with a startup
warning: machine identity (`os:`, `arch:`, `node:`), the local-AI family (`local-ai…`, `local-model:…`,
`local-agent:…` — only the probe may claim those), and every tag whose presence
is a containment or consent promise (`git-push`, `claude-code`, `codex`, `browser`, `attended`,
`screen…`, `input`, `managed`, `sessions`, `usage-scan`, `helper:…`).

Two rules govern what may appear:

1. **A tag is a promise the node can keep.** `browser` is emitted only when a browser executable was
   actually resolved — the same path `browser-check` will spawn — and the `browser-check` executor is
   registered by that same fact. A tag with nothing behind it routes real work to a machine that
   cannot do it.
2. **Detection never fails the beat.** Every probe swallows its own errors: a missing tool is a
   missing tag, not a missing heartbeat.

`EVER_WORKS_NODE_BROWSER` pins the browser executable explicitly. A pinned path that does not exist
disables the tag rather than falling through to some other browser — silently launching a different
engine than the one an operator chose is how a check passes for the wrong reason.

## Layout

- `src/core/` — the shared core, pure logic over injected IO:
    - `fleet-client.ts` enroll/heartbeat HTTP over an injected `fetch`
    - `heartbeat.ts` the loop + backoff state machine over an injected scheduler
    - `capabilities.ts` detection over an injected command runner
    - `config-store.ts` persistence over an injected filesystem
    - `logger.ts` redacting logger — credentials are `protect()`ed once and scrubbed everywhere
    - `job-client.ts` lease/heartbeat/complete HTTP over the same injected `fetch`
    - `worker-loop.ts` the lease → execute → report loop (backoff, keep-alive, draining shutdown
      **and draining pause**)
    - `browser-probe.ts` / `gpu-probe.ts` the `browser` and `gpu` capability probes
    - `secret-store.ts` OS keychain over an injected SDK loader, with a loud file fallback
    - `executors/acceptance-checks.ts` the v1 job kind, with its own scrubbed subprocess env
    - `executors/browser-check.ts` the v2 job kind — a real browser in a throwaway profile
    - `runtime.ts` composition root (`enrollNode`, `createNodeRuntime`, shutdown handlers)
    - `types.ts` wire types + the server's limits, mirrored (the job protocol instead comes from
      `@ever-works/contracts`, which is where drift would actually hurt: it carries executable work)
- `src/node-io.ts` — the one place that binds those interfaces to Node built-ins
- `src/cli/program.ts` — argument parsing and command bodies (commander), fully injectable
- `src/cli.ts` — the `bin` entry point; IO binding only

## Security notes

- The heartbeat secret is **never logged**: the enrollment token and the minted secret are
  registered with the redacting logger the moment they exist, and every sink is scrubbed.
- Server bodies are never echoed into client errors — the API answers every invalid credential path
  with one undifferentiated 401, and this client keeps that posture.
- Transport is **outbound-only**; the node never listens on a port. That includes job leasing —
  the node polls for work, nothing ever connects in.
- Check subprocesses get an env built **from scratch**, never the inherited one. A check command is
  user-authored input running on somebody's real machine, so the allowlist covers toolchain
  discovery and locale only, secret-shaped names are dropped, and the node's OWN credential
  namespace (`FLEET_*`) can never be granted even by an explicit `envPassthrough`.
- A lease is a **deadline, not a lock**: if this process dies mid-job, the platform reclaims the
  claim and re-offers the work. Shutdown drains in-flight jobs so their verdicts are reported
  rather than abandoned.
- A real `User-Agent` is always sent — the production API edge answers default/absent agents with 403.
- **0.2.7 (works-security):** fleet commit messages never carry a CI-skip directive (`[skip ci]`,
  `[ci skip]`, `[no ci]`, `[skip actions]`, `[actions skip]`, `skip-checks: true` — a Task title is
  the commit subject, and those would switch the PR's GitHub Actions off); every checkout-type Git
  command the node runs (provision `fetch` / `worktree add`, read-only mount `reset --hard` /
  `clean`) runs no repository hook, fsmonitor or filter driver — **LFS files therefore arrive as
  pointer files** in a fleet worktree — and the finalize commit only runs filter drivers the
  operator defined; the node proves a worktree's `.git` still points at its own gitdir before its own
  Git touches it; the MCP bridge has a local switch (`policy --allow-mcp-bridge`); and the Windows
  health / capability probes start `powershell`, `where`, `icacls` and `nvidia-smi` from absolute
  paths without `cmd.exe`, never searching the current directory. A Codex run also reports, in
  its containment block, a repository-local `.codex/config.toml` / `.codex/hooks.json` in the
  checkout (`codex-repository-config`) and native Windows without your `[windows] sandbox` setting
  (`codex-windows-sandbox`) — disclosures only, no run is refused. Trust model controls 20–24.

## Commands (development)

```bash
pnpm --filter ever-works-node build         # tsc type-check + CommonJS emit to dist/
pnpm --filter ever-works-node test          # vitest unit tests (no network, no disk, no real timers)
pnpm --filter ever-works-node build:bundle  # stage the publishable npm package under dist-bundle/
```

`build:bundle` (`build.js`) inlines the `workspace:*` packages with esbuild into one `cli.js`,
writes the public manifest beside it and copies `packaging/`. The workspace package itself stays
`private`; `.github/workflows/publish-node.yml` publishes `dist-bundle/` on a `node-v<version>` tag, with an
npm provenance attestation. Release flow: bump `package.json` and `src/version.ts` together in a PR
(`src/version.spec.ts` pins them to each other), merge, then tag the merge commit `node-v<version>` —
the tag must equal the package version, so every published version maps to one commit. Running the
workflow by hand is a dry run only (build, smoke test, `npm publish --dry-run`).

## Notes

- **Excluded from the default root build**: like `apps/docs` and `apps/desktop`, this app is
  filtered out of root `pnpm build` / `pnpm build:apps`; build it explicitly with
  `pnpm build:node` (root `pnpm build:all` includes it).
- **Running it unattended** — systemd unit, Windows service / scheduled task, container image — is
  documented in [`packaging/README.md`](packaging/README.md).

## What a node can and cannot run

The worker host resolves an executor by `job.kind`:

| Kind                | Status                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `acceptance-checks` | **Working end to end.** Runs a Task's dispatch-frozen acceptance checks in a workspace directory on this machine and reports each exit code, with verdict rules identical to the platform's `TaskGateRunnerService`.                                                                                                                                                                         |
| `agent-task`        | **Working end to end.** The general kind. In the platform's `command` mode it runs the operator's command template; in `model-cli` mode it provisions an isolated worktree of the Task's repository, runs a **local Claude Code / Codex** on the instructions the platform assembled, grades the acceptance checks, then commits and pushes the task branch. See "Agent execution v2" below. |
| `browser-check`     | **Working end to end, on a node that resolved a browser.** Drives the machine's real browser against a URL in a throwaway profile and reports what it rendered (DOM bytes, `<title>`, an optional `expectText`). Registered only when the `browser` tag is advertised.                                                                                                                       |

## Agent execution v2 — model CLIs on this machine

A node advertises `claude-code` and/or `codex` when it resolved the executable at startup:

1. `EVER_WORKS_NODE_CLAUDE_PATH` / `EVER_WORKS_NODE_CODEX_PATH` (or `start --claude-path` /
   `--codex-path`) pin an executable. A pin that does not resolve **disables** that CLI rather than
   falling back to PATH — a run must never succeed on a binary the operator did not choose.
2. Otherwise the first `claude` / `codex` on PATH (on Windows, the `.cmd` / `.exe` form).

**A busy machine is not a missing CLI.** The PATH lookup is retried while it times out (4
attempts, deadlines 5 / 10 / 20 / 30 s, pauses 1 / 2 / 4 s, at most 72 s, both CLIs at once). A
lookup that times out on every attempt is logged as `claude-code: probe timed out: …`, never as
`not found on PATH`, and the heartbeat lists it as `claude-code probe-timed-out` in `cliVersions`
(a CLI that is genuinely absent is not listed). The CLI is not advertised by that process; restart
the node once the machine is less busy. The same rule covers a pinned binary whose `--version` is
killed at its deadline (`probe-timed-out` rather than `unknown`).

The worker-safety marker's owner-only ACL (`icacls`) gets the same treatment: retried while it
times out (deadlines 10 / 20 / 30 / 40 s, pauses 1 / 2 / 4 s, at most 107 s) before the worker
quarantines. An `icacls` that **answers** with a failure still quarantines at once, exactly as
before. A quarantine caused by timeouts says `probe timed out` in the reason Fleet shows.

A `model-cli` job is only offered to nodes advertising the CLI it needs. On such a job the node:

- provisions the Task worktree (bare cache + `git worktree`, per-Task binding, root-confined). It first
  asks the platform for a repository-scoped **read** credential for this job (a GitHub App installation
  token, one per repository, `contents: read` only). A repository the Ever Works app covers is fetched
  with it — in the `git fetch` child's environment only, never on disk, in argv or in a remote URL, and
  revoked before the model starts — so a node with no Git credential of its own can clone a private
  repository. A repository it does not cover, or a platform that predates the call, is fetched with the
  machine's own Git configuration exactly as before;
- writes the platform's instructions to a scratch file and runs the CLI **through the same command
  runner every check uses** — env scrub, timeout, cancellation, whole-tree kill — with the
  instructions on stdin (`claude -p --output-format json …` / `codex exec --json … -`) and the CLI's
  structured output captured to a scratch file. Nothing free-form ever reaches argv;
- runs the acceptance checks in the worktree;
- `git add -A && git commit && git push HEAD:refs/heads/<task-branch>` with a repository-scoped push
  credential the platform mints for this job. Unlike the fetch, the push has no fallback: without that
  credential nothing is published, and the machine's own Git credential helper is never used;
- reports one `FleetAgentTaskResult`: model summary / cost / turns / session id, check verdicts,
  gate status, branch + head SHA + changed-file count, and a one-sentence `failureReason` when any
  required part did not pass.

The CLI runs with the machine's own login (`~/.claude`, `~/.codex`) or the credential names the
platform granted (`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `CODEX_ACCESS_TOKEN`,
`OPENAI_API_KEY` — one per family, subscription-backed first). Scratch files live under the OS temp
dir (`ever-works-node/agent-tasks/<job id>`) and are removed after every run.

`browser-check` runs headless by default (`--headless=new --dump-dom`), which is what makes its
verdict a real observation rather than "the process did not crash". `headed: true` opens a visible
window on a node that also advertises `display`; because Chrome exposes no DOM outside headless, a
headed job that asks for `expectText` is **refused** rather than quietly downgraded.

A leased job of any other kind is completed as a **failure naming the kind** — never silently
dropped, which would leave it to expire and retry forever on the same incapable node.

### Multi-repo Task workspaces

A job's workspace spec may carry `mounts`: additional repositories checked out on the same Task branch.
Each mount is its own binding under the workspace root (same pool, reuse and ownership proof as the
primary) and is linked into the primary worktree at `.mounts/<dir>` — a directory junction on Windows,
a symlink elsewhere — with `/.mounts/` written to the repository's shared `info/exclude`, so the
primary's Git never sees it. After the model step the node commits and pushes every writable mount
(one verdict each, reported as `mountGit`) and then the primary. A mount that cannot be provisioned
fails the job naming it; a mount whose push fails is reported on its own entry while the others still
complete.

### Disk floor and workspace GC

Two node-side guards keep a machine from filling its disk with Task worktrees (self-build program note
§6, findings OPS-12 and R8).

**Disk floor.** A node refuses to lease work while the volume that holds its workspace root has fewer
free bytes than the floor — **2 GiB by default**, set with `--min-free-disk <mib>` in **mebibytes** (persisted by
`enroll`, process-only on `start`, like `--max-cpu`), switched off with `--no-disk-floor`. The floor is
measured on the **workspace root's volume** (the nearest existing ancestor of it), never on the system
drive, and it is checked twice: at the lease, and again by the provisioner right before it writes
anything — once before the primary worktree and once before every mount, because disk can drop between
the two. A refused lease shows the node as `throttled` with the reason in the status window and one
warning in the log (one more line when it clears); a provision refused for disk (`disk-low`) is not a
verdict about the work — the node hands the job back **unsettled**, its claim lapses and the platform
re-offers it to a node with room, and the very next poll throttles this one.

Both checks treat an **unreadable** volume the same way: they refuse. The floor fails closed, because
the provision-time check is the last one before a clone, a fetch and a model's whole budget land on a
volume nobody can size — and the lease check has to be at least as strict, or the node takes every job
it is offered and then defers it here, spending one of the job's attempts per lapsed lease until the
platform fails it with a message that never mentions disk. The node therefore goes `throttled` with a
reason instead, in the log, in the drawer and in `doctor`; `--no-disk-floor` is the explicit way to
switch the control off on a host whose `statfs` cannot answer. The heartbeat's `diskFreeBytes` is taken
with the same measurement as the gates (the nearest existing ancestor of the root), so a node that has
never provisioned still reports a figure to compare the floor against.

The same two gates also check **inodes** on the workspace volume (`statfs` `ffree`): a volume with a few
hundred checkouts of 10–17k files each can be out of inodes with gigabytes free, and `git worktree add`
then fails with "No space left on device". Below the smaller of 200 000 free inodes and 5% of the volume's
inodes the node refuses with "workspace filesystem is out of inodes (N free …)" and `doctor` prints an
`inodes` line. A volume that reports no inode limit, or a reading that cannot be taken, admits (only the
byte reading fails closed); `--no-disk-floor` switches this check off with the byte floor.

**Reaping under pressure.** A volume below either floor does not wait for the max age. When a lease poll
is refused for disk (the first one after start included) the node starts a reap in the background, and a
provision refused for disk waits for one. The reap removes the **least recently used** worktrees that pass
the same proof as the reaper below (no unpushed commit — re-read live right before removal — no lease, no
pending intent, no link out of the root), never the ones a provision under way is about to use, one at a
time, and stops as soon as both floors hold again. Worktrees of a repository the node no longer provisions
go first. It logs what it removed and why; if nothing is eligible it leaves the refusal standing and does
not rescan for ten minutes. `doctor --json` reports `inodesBelowFloor` beside `belowFloor`.

**Repositories that are no longer provisioned.** The node keeps `.provisioned-repositories.json` in the
workspace root: the repository URLs its provisions asked for, with the time of the last one (no
credentials). A pool whose remote no provision has asked for in 7 days, or in the max age when that is
longer — the old pool of a renamed repository — stops waiting for the max age: its worktrees are reaped as
soon as they pass the safety proof, and the emptied pool with them. Nothing is orphaned until the node has
been recording for that long, or while nothing at all was provisioned in that time.

**A full disk names what is full.** When `git` fails with ENOSPC / EDQUOT, the run error says
`workspace filesystem full (bytes)` or `workspace filesystem full (inodes)`, decided by a `statfs` read
after the failure; the words come from a fixed vocabulary, never from `git`'s output.

**What the platform sees (EW-803).** The heartbeat also reports the floor in force
(`minFreeDiskBytes`; `null` when `--no-disk-floor` is set), what the last sweep retained
(`workspaceCount`, `workspaceBytes`) and when it ran and what it took (`lastReclaimAt`,
`lastReclaimFreedBytes`). These travel **upward only** — the platform never sets them and never routes
on them; the limit stays enforced here. The CPU and memory ceilings are not reported at all: there is no
CPU or memory reading beside them to make a ceiling meaningful. A node without `--work` enforces no
floor and runs no reaper, so it reports none of this and Fleet shows "not reported" rather than zeros.

**Workspace reaper.** With `--work`, the node runs a reaper over its workspace root a minute after start
and then every six hours (skipped, and retried in half an hour, while a job is running); `ever-works-node
gc` runs the same reaper by hand. It removes a Task worktree only when it can **prove** all of this, and
`doctor` prints the first rule each worktree fails:

1. it is the node's own — the provider's binding stamp _and_ an exact `git worktree list` registration;
2. no provisioning intent is pending for it;
3. no live process holds its lease (see below), and this process is not using it;
4. `git status --porcelain --untracked-files=all` is empty and no `index.lock` / `HEAD.lock` exists;
   plus the two things that command structurally cannot see, because the node excludes them itself:
   `.mounts` is a plain directory (not a junction someone put there), and `.ever-works/` — the
   owner-question channel — is empty or absent;
5. no commit on `HEAD` is missing from every remote-tracking ref;
6. the remote was reachable. A branch still on the remote does **not** keep a worktree once it is older than
   the max age: rule 5 already proved every commit is on the remote, and a re-run re-provisions from that
   branch. (Task branches are never deleted, so keeping them would never reap anything.) An open branch
   only sorts last when `--workspace-max-count` has to trim younger worktrees;
7. it was last provisioned longer ago than `--workspace-max-age` (default **14 days**, persisted by
   `enroll` and by `start`, which differs from the process-only ceilings on purpose:
   `install-service.ps1` re-applies `start` flags on every re-install). An optional
   `--workspace-max-count <n>` additionally trims the least recently used worktrees that already pass
   rules 1–6.

Unknown always means keep, so an `--offline` scan can inform but never removes. Rules 5 and 6 need the
remote because the node **pushes to a URL**, which never updates `refs/remotes/origin/<branch>`: the
scan does one `ls-remote` and one batched `fetch` per repository pool through the node's own Git
credential helper (token-free, `GIT_TERMINAL_PROMPT=0`, 30 s bound per call) before judging, and a
branch the remote no longer has gets its stale tracking ref deleted. A merged branch that still exists
on the remote is judged by `merge-base --is-ancestor` against the refreshed default branch; when the
merge predates the pool's shallow boundary that answers "no" and the worktree is kept. The scan does
**not** use the scoped read credential a job fetches with — that one is issued per job, and the reaper
runs outside any job — so on a machine with no Git credential of its own the remote of a **private**
repository is unreachable here, rule 6 answers "unknown", and those worktrees are kept until an operator
removes them.

Removal never calls a recursive filesystem delete on a checkout. Every `.mounts/*` link is unlinked
first — a junction there points at **another** Task's worktree — then the provider's own `teardown`
re-proves ownership and runs `git worktree remove --force` (which also deletes ignored files such as
`node_modules`; that is intended, the worktree was proven clean, pushed and closed) and `git worktree
prune`. A bare repository pool is deleted only once Git lists no worktree for it, no intent is pending,
its remote was refreshed by this scan, **and** nothing it can still reach — branches, tags, the stash,
the **reflog** — carries a commit missing from every remote-tracking ref (`rev-list --count --all
--reflog --not --remotes`). `git worktree remove` leaves the branch behind and the provider's `worktree
add -B` force-resets one into its reflog, so an emptied pool can still hold the only copy of unpushed
work, and that keeps it. A
pool is dated by its `worktrees/` and intents directories, never by `FETCH_HEAD`, which the scan itself
rewrites. Anything the reaper does not recognise under the root is reported and left alone.

Two files in each worktree's **private gitdir** (`<pool>/worktrees/<id>/`, never in the working tree,
gone with the worktree) carry the evidence: `ew-workspace-lease.json` (`{purpose: job|gc, pid, taskId}`,
created atomically and exclusively; a lease held by a dead pid is reclaimable; one this build cannot
PARSE — a future `version`, an unknown `purpose`, a torn write — is treated as HELD, never reclaimed;
one held by a live foreign job is a
`path-collision` that preserves the worktree and fails the job naming the holder; one held by the reaper
mid-removal is a transient `workspace-busy` that hands the job back unsettled, and the retry lands on a
fresh checkout) and
`ew-workspace-usage.json` (`lastUsedAt`, refreshed on every provision and release). A worktree from
before this build has neither; it is dated by its Git mtimes, and while a `.worker-session` marker
exists for the config — a worker that may predate leases could be using it — `gc` keeps it until its
first run under this build stamps it.

## Local AI providers

A node can run its agent CLI on a **local model server** instead of the CLI's cloud seat: llama-swap,
Ollama, LM Studio, vLLM, or any OpenAI-compatible server on the machine or the LAN. The node probes
each configured provider (health and models, time-bounded, cached for the probe interval, re-probed
on the heartbeat), advertises what it found as capability tags, and — when the operator binds an
agent CLI to a provider — runs that CLI's Tasks on it.

### Provider kinds

| Kind                | Probe (never generates)                            | Default address          | Wire APIs by default                                                      |
| ------------------- | -------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------- |
| `openai-compatible` | `GET /v1/models`                                   | — (required)             | `openai-chat`                                                             |
| `llama-swap`        | `GET /v1/models`, `GET /running` (loaded model)    | — (required)             | `openai-chat`, `openai-responses`, `anthropic-messages`                   |
| `ollama`            | `GET /api/tags`, `/api/ps`, `/api/version`         | `http://127.0.0.1:11434` | `openai-chat`, `openai-responses`, `anthropic-messages` (Ollama ≥ 0.14)   |
| `lm-studio`         | `GET /api/v0/models` (falls back to `/v1/models`)  | `http://127.0.0.1:1234`  | `openai-chat`, `openai-responses`, `anthropic-messages` (LM Studio ≥ 0.4) |
| `vllm`              | `GET /v1/models` (`max_model_len`), `GET /version` | `http://127.0.0.1:8000`  | `openai-chat`, `openai-responses`                                         |

`ollama`, `lm-studio` and `vllm` match the platform's AI-provider plugin ids. A provider's `apis`
replaces its kind's defaults whenever it is given — declare it for an older server or one whose
upstream speaks less (or more); `ever-works-node local-ai test` shows which APIs really answer.
An unknown kind is refused at startup with the list of kinds this build knows.

Claude Code is pointed at a provider that speaks **`anthropic-messages`**, Codex at one that speaks
**`openai-responses`**; which product serves the API does not matter.

### Configure it

In the node config file (`node-config.json`, see "Config file"), a `localAi` section:

```json
"localAi": {
	"providers": [
		{
			"id": "gpu",
			"kind": "llama-swap",
			"baseUrl": "http://192.168.1.69:8000",
			"apiKeyFile": "/etc/ever-works-node/local-llm.key",
			"defaultModel": "flashnext",
			"apis": ["openai-chat", "openai-responses", "anthropic-messages"]
		}
	],
	"agentRuntime": { "cli": "claude-code", "provider": "gpu", "model": "flashnext" },
	"probeIntervalSec": 60,
	"probeTimeoutSec": 5
},
"extraCapabilities": ["gpu", "gpu:nvidia"]
```

| Provider field | Meaning                                                                                            |
| -------------- | -------------------------------------------------------------------------------------------------- |
| `id`           | Your name for it (`[a-z0-9][a-z0-9_-]{0,31}`); defaults to the kind.                               |
| `kind`         | One of the kinds above.                                                                            |
| `baseUrl`      | The server root; a trailing `/v1` is accepted and dropped. http(s), no user/password, no query.    |
| `apiKeyFile`   | Absolute path of a file holding ONLY the key (read at use time — rotate it without a restart).     |
| `apiKeyEnv`    | Or: the NAME of an environment variable of the node process holding the key. Never the key itself. |
| `defaultModel` | The model a bound CLI uses when its `agentRuntime` names none.                                     |
| `models`       | Optional: the models that matter (they lead the `local-model:` tags).                              |
| `apis`         | Optional: the wire APIs the server speaks (see above).                                             |

`agentRuntime` is one `{ cli, provider, model?, smallModel? }` or a list with one entry per CLI
(`claude-code`, `codex`). `model` defaults to the provider's `defaultModel`, then to its only model;
`smallModel` is Claude Code's fast model (defaults to `model`).

**Or in the environment** — one provider and its binding, for a node run as a service with an env
file (`/etc/default/ever-works-node`, the Windows service's environment):

```bash
EVER_WORKS_NODE_LOCAL_AI_KIND=llama-swap
EVER_WORKS_NODE_LOCAL_AI_ID=gpu                                       # optional; defaults to the kind
EVER_WORKS_NODE_LOCAL_AI_BASE_URL=http://192.168.1.69:8000
EVER_WORKS_NODE_LOCAL_AI_API_KEY_FILE=/etc/ever-works-node/local-llm.key   # or _API_KEY_ENV=<VAR NAME>
EVER_WORKS_NODE_LOCAL_AI_MODEL=flashnext
EVER_WORKS_NODE_LOCAL_AI_APIS=openai-chat,openai-responses,anthropic-messages   # optional
EVER_WORKS_NODE_LOCAL_AI_AGENT_CLI=claude-code                        # or codex; none/unset = probe + tags only
EVER_WORKS_NODE_EXTRA_CAPABILITIES=gpu,gpu:nvidia
```

The env provider replaces a config-file provider with the same id, and its binding replaces the
file's binding for the same CLI. Then check it and restart the node when it is idle:

```bash
ever-works-node local-ai list     # what the node resolved (and every entry it refused, with why)
ever-works-node local-ai probe    # is it up, which models, is claude-code READY on it, which tags
ever-works-node local-ai test     # one tiny request per API (anthropic-messages is what Claude Code needs)
```

Every entry the node cannot use is dropped with a warning at startup (and listed by `local-ai list`);
nothing about local AI can stop the node from starting or beating.

### What a bound run does

When `agentRuntime` binds a CLI, **every** Task of that CLI this node takes runs on the local
provider:

- **Claude Code** gets `ANTHROPIC_BASE_URL` (the provider), `ANTHROPIC_AUTH_TOKEN` (the key, or a
  fixed placeholder for a keyless server — never empty, or Claude Code would fall back to the
  machine's own login and send THAT to the local server), `ANTHROPIC_MODEL`,
  `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL`, `ANTHROPIC_SMALL_FAST_MODEL` and
  `CLAUDE_CODE_SUBAGENT_MODEL` set to the local model, and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`,
  `DISABLE_TELEMETRY`, `DISABLE_ERROR_REPORTING`, `DISABLE_AUTOUPDATER`. `--model` is the local model,
  whatever cloud model the platform planned.
- **Codex** gets `-c model_provider=<id>` and the `model_providers.<id>` table (`name`, `base_url` =
  `<root>/v1`, `wire_api = "responses"`, `env_key = LOCAL_AI_API_KEY` when keyed), the key in
  `LOCAL_AI_API_KEY`, and `-m <local model>`. The URL is validated by its own pattern and
  double-quoted — it is the one value on that command line that needs `:` and `/`.
- The cloud credential NAMES a job grants (`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`,
  `CODEX_ACCESS_TOKEN`, `OPENAI_API_KEY`, the Bedrock/Vertex switches) are stripped from the run, so
  the CLI cannot pick one ahead of the local endpoint.
- No `--max-budget-usd`: the CLI prices an unknown model at cloud list rates (Claude Code reported
  `$0.12` for a free `flashnext` run), so a dollar cap would abort a free run. The wall-clock timeout
  still bounds it.
- The result reports **`costUsd: 0` with `costBasis: 'local'`** (and the local model as `modelId`), so
  the platform records 0 cents and a daily cost ceiling has nothing to count. A local run is not
  reported to agent readiness (that is about the cloud seat) and is never read as a usage limit.
- The command line is checked before the spawn to actually carry the local model (and, for Codex, the
  provider override); a refactor that loses either fails the job instead of billing the seat.

**A bound CLI whose provider cannot serve it never falls back to the cloud seat.** Down, not probed,
missing the wire API the CLI needs, no model, or the named model not served: the CLI's own tag
(`claude-code` / `codex`) is withheld from the next heartbeat — exactly as if the CLI were not
installed — so the platform stops offering this node that work, and a job leased in between is
**declined before anything is provisioned** and handed back unsettled for the platform to re-offer,
with the reason in the node's log. An interactive Agent session of a bound CLI is refused (not yet
supported on a local provider).

Without `agentRuntime`, a configured provider is probed and advertised only; every run uses the CLIs'
own sign-in as before. This replaces the `claude-local` wrapper some fleet VMs pinned as their Claude
binary: unpin it (`EVER_WORKS_NODE_CLAUDE_PATH` back to the real `claude`) when you switch.

### Serving the platform's model requests (`ai-completion`)

Started with `--work`, a node with a provider configured also **serves the platform's own model
requests** — a Work generation (or any AI call) whose AI provider is **Local AI on your computers**
(the `fleet-local-ai` plugin) runs on this machine's local model, for free. Each request is one
`ai-completion` fleet job: ONE request body (an OpenAI Chat Completions, OpenAI Responses or
Anthropic Messages body), offered only to the owner's nodes that advertise the model, sent by the node
to a **healthy** provider that serves the model and speaks that API, and answered with the provider's
own response.

It runs in its own **local-AI lane** — a lease loop beside the work lane, with its own concurrency, so
a GPU node answers completions without taking an Agent's `--concurrency` slot (and an Agent's run never
waits behind a completion). The work lane never leases `ai-completion`. Nothing to set for the default:

```json
"localAi": {
	"providers": [{ "id": "gpu", "kind": "llama-swap", "baseUrl": "http://192.168.1.69:8000", "apiKeyFile": "/etc/ever-works-node/local-llm.key", "defaultModel": "flashnext" }],
	"completions": { "enabled": true, "concurrency": 1, "maxTimeoutSec": 1800, "idlePollSec": 5 }
}
```

| `completions` field | Meaning                                                                                              |
| ------------------- | ---------------------------------------------------------------------------------------------------- |
| `enabled`           | Default `true`. `false`: this node never serves the platform's model requests.                       |
| `concurrency`       | Completions in flight at once (default 1, 1–8): the GPU's share of this node.                        |
| `maxTimeoutSec`     | The longest this node waits on its provider for one answer (default and max 1800, min 10).           |
| `idlePollSec`       | How often an idle lane asks for a request (default 5, 1–60); it asks every second while one is busy. |

Or `EVER_WORKS_NODE_LOCAL_AI_COMPLETIONS=off` and `EVER_WORKS_NODE_LOCAL_AI_COMPLETIONS_CONCURRENCY=2`.
`ever-works-node local-ai list` shows the setting; the start-up log says whether this node serves
completions and, when it does not, why (`--work` missing, completions off, no provider).

What the relay guarantees:

- **Only to this node's own provider.** The URL is the provider's endpoint for the API
  (`<root>/v1/chat/completions`, `<root>/v1/responses`, `<root>/v1/messages`, or what the kind's
  `endpoint()` says — on the provider's own origin, or refused), never anything from the job; the key is
  read at use time and sent in that one request.
- **Only what the node advertises.** The model is matched on the provider's served list — the exact id,
  Ollama's implicit `:latest`, or the `local-model:` tag value the platform knows (`qwen3-8b` →
  `qwen3:8b`) — within the operator's `models` when declared; a provider that has the model loaded right
  now (llama-swap's `/running`) wins over one that would have to swap.
- **Never streams, never logs content.** `stream` is forced off (the platform rebuilds a stream from the
  answer); the log line per request is job id, API, model, provider id, status, latency and token counts.
- **Bounded.** Request and answer travel gzip + base64, bounded encoded (200 KiB) and decoded (4 MiB);
  the provider gets the request's budget clamped to `maxTimeoutSec`; a cancel or a lost lease aborts it.
- **Hands back what it cannot serve.** A provider that went down since the heartbeat, or that is
  unreachable at the transport: the job is handed back unsettled (re-offered within a minute, to this
  node or another), the provider re-probed. A provider that ANSWERS with an error (a context that is too
  long) is an answer: it goes back with its status.
- **Free.** The result says `costUsd: 0`, `costBasis: 'local'`.

The lane asks for nothing while no provider is up, and the node advertises **`local-ai-completions`**
only while the lane runs beside a healthy provider — every `ai-completion` requires it, with `local-ai`
and the model's `local-model:` tag.

### Tags

| Tag                    | When                                                                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `local-ai`             | at least one provider answered its probe                                                                                                   |
| `local-ai-completions` | this node serves `ai-completion` jobs (`--work`, completions on) and a provider is up                                                      |
| `local-agent:<cli>`    | that CLI is bound and its provider can serve it now                                                                                        |
| `local-ai:<kind>`      | a healthy provider of that kind                                                                                                            |
| `local-model:<model>`  | a model a healthy provider serves — the bound one first, at most 4; ids slugged into the tag grammar (`qwen3:8b` → `local-model:qwen3-8b`) |

At most 8 local-AI tags in all, appended after every older tag. All of them count toward the ONE
per-node cap (32 by default, the server's `FLEET_MAX_CAPABILITY_TAGS`), in this order: detected tags, link
module tags, local-AI tags, then extra tags — so if a node ever exceeds the cap, the extra tags are
trimmed first and the detected ones never. They are always advertised
(configuring a provider is the opt-in), whatever an older capability selection says. A tag pin on the
platform side (**Settings → Fleet → Capability tags**) freezes the whole list, local-AI tags included.

### Adding a provider kind

One file under `src/core/local-ai/providers/` exporting a `LocalAiProviderDefinition`
(`src/core/local-ai/types.ts`), and one line in `providers/index.ts`:

```ts
export const myServerProvider: LocalAiProviderDefinition = {
	kind: 'my-server', // [a-z0-9][a-z0-9-]{0,23}
	displayName: 'My Server',
	description: 'What it is; what its probe reads.',
	defaultBaseUrl: 'http://127.0.0.1:9000', // optional
	defaultApis: ['openai-chat', 'anthropic-messages'],
	probe: async (context) => ({ models: await probeOpenAiModels(context) }), // GETs only; throw = down
	endpoint: (provider, api) => `${provider.baseUrl}/v1` // optional
};
```

The probe gets its HTTP only through `context.getJson(path)` — authenticated, time-bounded,
size-bounded, against the provider's own address, and a path with anything but plain segments (`@`, `?`,
`%`, `//`) is refused — so a definition never handles the key and cannot send it anywhere else. An
`endpoint()` override may change the PATH a CLI is pointed at, never the server: one that leaves the
provider's origin fails the binding (and `local-ai test` does not send that request). Config validation, tags, the CLI commands and the agent binding pick a new kind
up with no other change. An embedder can also pass its own `LocalAiProviderRegistry`.

### Security notes

- The config holds **no secret**: a key file path or an env var NAME. The key is read at use time,
  registered with the redacting logger the moment it is read, sent only as the `Authorization: Bearer`
  header of the provider's own requests (and to the bound CLI's environment), and scrubbed out of
  every probe error and everything a run reports (summary, output tail, step records, transcript).
  Status lines, `local-ai list` and `status` print where it is read from, never what it is.
- Keep the key file owner-only (`0600`, or `root:<node user> 0640` on a service install). A file that
  is not a regular file, is larger than 4 KiB, or holds more than one word is refused.
- A base URL with a user name, password, query string or fragment is refused, and nothing a shell or
  `cmd.exe` could interpret can pass its pattern.
- The bound CLI's model can read its own environment, so it can read the local key — exactly like any
  credential a run is given. The key only opens the local gateway; scope it there.
- Nothing local-AI-related is sent to the platform beyond the tags above: no URL, no key, no model
  list beyond the bounded `local-model:` tags.
- No probe ever asks a model to generate (a completion would make llama-swap load a model); only
  `local-ai test`, run by a person, does.

## Follow-ups

- **Local AI completions:** a heartbeat hint for pending completions (so an idle lane can poll slower),
  models whose `local-model:` tag would not fit (a name longer than 20 characters is never advertised —
  serve it under a shorter alias meanwhile), streaming synthesis for the Responses and Messages APIs,
  embeddings.
- **Local AI:** per-Agent routing ("run this Agent on local AI" → require `local-agent:claude-code`),
  a Fleet badge and the provider health on the node page (needs an additive heartbeat field and a
  `fleet_nodes` column — tags only for now), agent readiness that reads a locally bound CLI as ready
  without a cloud sign-in, Agent sessions on a local provider, and dropping the session-home mirror
  for local runs (they need no cloud login).
- Further job kinds behind the same executor seam: full agent execution, `pty-local`
  (`terminal-stream`) sessions and `local-workspace` provisioning. Each is one `register(kind, …)`
  call — no protocol change, no new endpoint, no new credential.
- Workspace **provisioning** on the node: today `acceptance-checks` requires the workspace to
  already exist on this machine (it refuses a path it cannot resolve), so the end-to-end cloud
  path still wants a checkout step.
- **Auto-update.** The npm package carries an npm provenance attestation, but a node does not
  update itself — `npm install -g ever-works-node@latest` plus a service restart
  is the upgrade path.
