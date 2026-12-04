import { join as joinPath } from 'node:path';
import type { FencedVmBackend, HostNetworkFacts } from '../core/fenced-vm/backend';
import type { Canary } from '../core/fenced-vm/canary';
import { metaData, networkConfig, userData } from '../core/fenced-vm/cloud-init';
import {
	encodeFenceRequest,
	fenceTargets,
	fenceTargetsOmitted,
	judgeFence,
	parseFenceOutput,
	relevantCanaryPeer,
	type FenceStage,
	type FenceVerdict
} from '../core/fenced-vm/fence-test';
import {
	fetchVerifiedImage,
	resolveDebianCloudImage,
	type FetchLike,
	type ImageCacheFs
} from '../core/fenced-vm/image';
import {
	assertNodeName,
	assertVmName,
	defaultVmName,
	FencedVmError,
	parseGuestDns,
	parseLlmGateway,
	parseVmSize,
	type LlmGateway
} from '../core/fenced-vm/policy';
import { buildSeedIso } from '../core/fenced-vm/seed-iso';
import type { SerialLine } from '../core/fenced-vm/serial-channel';
import { defaultVmRoot, isVmStepAtLeast, type VmState, type VmStateStore, type VmStep } from '../core/fenced-vm/state';

/**
 * `ever-works-node vm …` — the fenced VM (FL-21). An owner runs it elevated on
 * the computer that will HOST the VM; the host does not need to be (and
 * should not be) an enrolled node. See docs/specs/features/fleet/FL-21-fenced-vm.
 *
 * `create` walks the ten resumable steps of plan §1 and persists each one, so
 * a re-run continues where it stopped and never re-creates anything. The
 * guest proves the fence from inside, twice, before the host ever sends the
 * enrollment token; any hole stops the VM and enrolls nothing.
 */

export interface VmCliDeps {
	platform: string;
	env: Readonly<Record<string, string | undefined>>;
	hostname: string;
	/** The host CLI's own version: the default `ever-works-node` version in the guest. */
	nodeVersion: string;
	out(line: string): void;
	/**
	 * The backend of this host for the VM root (Hyper-V: `subnet` is its NAT /24). Throws
	 * FencedVmError('unsupported_host' / 'backend_unavailable') where no backend exists.
	 */
	backend(ctx: { root: string; subnet?: string }): FencedVmBackend;
	store(root: string): VmStateStore;
	fetchFn: FetchLike;
	imageFs: ImageCacheFs;
	connectSerial(path: string): Promise<SerialLine>;
	startCanary(): Promise<Canary>;
	/**
	 * Read a secret from a file once, then delete it (the rules of `enroll --token-file`);
	 * null while the file does not exist yet.
	 */
	readSecretFile(path: string): Promise<string | null>;
	/** A line typed at the terminal without echo; absent when stdin is not a terminal. */
	readHidden?: (prompt: string) => Promise<string | null>;
	/** A line typed at the terminal; absent when stdin is not a terminal. */
	readLine?: (prompt: string) => Promise<string | null>;
	removeTree(path: string): Promise<void>;
	now(): Date;
	sleep(ms: number): Promise<void>;
}

export interface VmCreateOptions {
	name?: string;
	cpus?: string;
	memory?: string;
	disk?: string;
	dir?: string;
	hostLlmGateway?: string;
	dns?: string;
	apiUrl?: string;
	nodeName?: string;
	nodeVersion?: string;
	tokenFile?: string;
	claudeTokenFile?: string;
	/** commander's `--no-codex` sets this to false. */
	codex?: boolean;
	dryRun?: boolean;
	/** Hyper-V: the private /24 of the VM switch (default 192.168.250.0/24). */
	subnet?: string;
}

export interface VmNameOptions {
	dir?: string;
	json?: boolean;
}

const DEFAULT_API_URL = 'https://api.ever.works';
/** The guest's setup may wait this long between two lines (package installs, npm). */
const QUIET_LIMIT_MS = 30 * 60_000;
const SETUP_LIMIT_MS = 3 * 60 * 60_000;
const TOKEN_FILE_WAIT_MS = 30 * 60_000;
const ENROLL_TOKEN = /^[A-Za-z0-9_.-]{16,512}$/;
const CLAUDE_TOKEN = /^sk-ant-oat[0-9]{2}-[A-Za-z0-9_-]{40,}$/;

function rootFor(deps: VmCliDeps, dir: string | undefined): string {
	if (!dir) return defaultVmRoot(deps.platform, deps.env);
	// The folder ends up in unit files and QEMU's -drive option: a plain absolute path only.
	const ok =
		deps.platform === 'win32' ? /^[A-Za-z]:\\[A-Za-z0-9._\\ -]+$/.test(dir) : /^\/[A-Za-z0-9._/-]+$/.test(dir);
	if (!ok)
		throw new FencedVmError('bad_name', `--dir must be a plain absolute path (letters, digits, . _ - /): ${dir}`);
	return dir;
}

async function loadVm(deps: VmCliDeps, name: string, dir: string | undefined) {
	assertVmName(name);
	const root = rootFor(deps, dir);
	const store = deps.store(root);
	const state = await store.get(name);
	if (!state) throw new FencedVmError('vm_missing', `no fenced VM named ${name} on this computer (vm list)`);
	const others = (await store.list()).filter((v) => v.name !== name);
	const backend = await backendFor(deps, root, store);
	return { store, state, others, backend };
}

async function checkHost(deps: VmCliDeps, backend: FencedVmBackend, root: string, diskGb: number): Promise<void> {
	const check = await backend.check({ root, diskGb });
	if (check.ok) return;
	for (const p of check.problems) deps.out(`  ✗ ${p.message}${p.fix ? `\n      fix: ${p.fix}` : ''}`);
	const first = check.problems[0];
	throw new FencedVmError(
		first.code,
		`this computer cannot host a fenced VM yet (${check.problems.length} problem(s) above)`
	);
}

function apiUrlOf(value: string | undefined): string {
	const url = (value ?? DEFAULT_API_URL).replace(/\/+$/, '');
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		throw new FencedVmError('bad_name', `--api-url is not a URL: ${url}`);
	}
	if (u.protocol !== 'https:') throw new FencedVmError('bad_name', '--api-url must be https');
	return url;
}

function stamp(deps: VmCliDeps): string {
	return deps.now().toISOString();
}

// ─── The fence test round (host side) ──────────────────────────────────────

/**
 * One fence test over the serial line: start the canary, clear the fence's
 * record of dropped targets, send the targets, collect the guest's lines,
 * judge with the canary and (QEMU) the per-target drop record. Returns the
 * verdict; prints the table.
 */
export async function runFenceRound(
	deps: VmCliDeps,
	backend: FencedVmBackend,
	state: VmState,
	line: SerialLine,
	stage: FenceStage,
	net: HostNetworkFacts
): Promise<FenceVerdict> {
	const canary = await deps.startCanary();
	try {
		const ctx = {
			hostAddresses: net.addresses,
			hostGateways: net.gateways,
			hostDns: net.dns,
			vmGateway: state.network.gateway,
			canaryPort: canary.port,
			publicEgress: state.publicEgress,
			llm: state.llmGateway
		};
		const targets = fenceTargets(ctx);
		const omitted = fenceTargetsOmitted(ctx);
		await backend.resetDropRecord(targets.filter((t) => !t.mustConnect).map((t) => t.target));
		// Stale results of an earlier round must never answer this one.
		line.drop((l) => l.startsWith('FENCE'));
		await line.send(encodeFenceRequest(stage, targets));
		const collected: string[] = [];
		const deadline = Date.now() + 10 * 60_000;
		for (;;) {
			const l = await line.waitFor((x) => x.startsWith('FENCE'), Math.max(1, deadline - Date.now()));
			if (l === null) throw new FencedVmError('fence_failed', `fence test (${stage}): no answer from the guest`);
			collected.push(l);
			if (l.startsWith('FENCE-END')) break;
		}
		await deps.sleep(500);
		const dropped = await backend.droppedTargets();
		const gwPrefix = `${state.network.gateway}:`;
		const hostDropped =
			dropped === null
				? null
				: (t: string) =>
						dropped.has(t) ||
						// QEMU user-mode net: the guest's gateway IS the host's loopback.
						(t.startsWith(gwPrefix) && dropped.has(`127.0.0.1:${t.slice(gwPrefix.length)}`));
		const verdict = judgeFence({
			backend: backend.id,
			stage,
			sent: targets,
			guest: parseFenceOutput(collected),
			hostDropped: backend.id === 'hyperv' ? null : hostDropped,
			canaryHits: canary.hits(),
			isRelevantCanaryPeer: relevantCanaryPeer(net.addresses, backend.vmNetworkCidr())
		});
		deps.out(
			`  fence test (${stage === 'host-only' ? 'host fence only, guest firewall off' : 'guest firewall on'}):`
		);
		for (const l of verdict.lines) deps.out(`    ${l}`);
		if (omitted > 0)
			deps.out(
				`    (${omitted} lower-priority target(s) of this host not probed: one test line holds ${targets.length})`
			);
		return verdict;
	} finally {
		await canary.close();
	}
}

async function openSerial(deps: VmCliDeps, path: string, waitMs: number): Promise<SerialLine> {
	const end = Date.now() + waitMs;
	let last: unknown = null;
	while (Date.now() < end) {
		try {
			return await deps.connectSerial(path);
		} catch (error) {
			last = error;
			await deps.sleep(2000);
		}
	}
	throw last instanceof Error ? last : new FencedVmError('serial', `cannot open ${path}`);
}

/** A secret file that may appear later: an unattended run mints the 15-minute token only when the guest is close. */
async function waitForSecretFile(deps: VmCliDeps, path: string, what: string): Promise<string> {
	const end = Date.now() + TOKEN_FILE_WAIT_MS;
	let said = false;
	for (;;) {
		const value = await deps.readSecretFile(path);
		if (value !== null) return value;
		if (Date.now() > end) throw new FencedVmError('enroll_failed', `${path} did not appear within 30 minutes`);
		if (!said) {
			deps.out(`  waiting for the ${what} file ${path} (up to 30 minutes)`);
			said = true;
		}
		await deps.sleep(5000);
	}
}

async function enrollmentToken(deps: VmCliDeps, options: VmCreateOptions, attempt: number): Promise<string> {
	if (options.tokenFile) {
		// Every attempt waits for a FRESH file: the previous one was read and deleted.
		const fromFile = await waitForSecretFile(
			deps,
			options.tokenFile,
			attempt === 1 ? 'enrollment token' : 'next enrollment token'
		);
		if (!ENROLL_TOKEN.test(fromFile))
			throw new FencedVmError('enroll_failed', `${options.tokenFile} does not hold an enrollment token`);
		return fromFile;
	}
	if (!deps.readHidden) {
		throw new FencedVmError(
			'enroll_failed',
			'the guest is ready to enroll: pass --token-file <file> or run this in a terminal to type the one-time token'
		);
	}
	deps.out('');
	deps.out('  Enrollment token: app.ever.works → Fleet → Add computer → Headless node');
	const t = (await deps.readHidden('  paste the one-time token (hidden, valid 15 minutes): '))?.trim() ?? '';
	if (!ENROLL_TOKEN.test(t)) throw new FencedVmError('enroll_failed', 'that is not an enrollment token');
	return t;
}

/** Drive the guest's setup over the serial line until DONE (or a stop). */
async function superviseSetup(
	deps: VmCliDeps,
	backend: FencedVmBackend,
	store: VmStateStore,
	state: VmState,
	options: VmCreateOptions,
	net: HostNetworkFacts,
	resumed: boolean,
	/** The fence changed since the guest proved it (public address change): everything must be proven again. */
	fenceStale = false
): Promise<void> {
	const line = await openSerial(deps, await serialPathOf(backend, state), 120_000);
	const started = Date.now();
	let tokenAttempts = 0;
	let tokenOutstanding = false;
	// The host enforces the order itself: the guest's script is not trusted to (root in the guest could ask early).
	if (fenceStale) state.hostOnlyPassed = false;
	const passed = new Set<FenceStage>();
	if (!fenceStale && (state.hostOnlyPassed || isVmStepAtLeast(state, 'fenced'))) passed.add('host-only');
	if (!fenceStale && isVmStepAtLeast(state, 'fenced')) passed.add('guest-firewall');
	const save = async (step: VmStep) => {
		state.step = step;
		state.updatedAt = stamp(deps);
		await store.put(state);
	};
	const failClosed = async (why: string): Promise<never> => {
		await line.send('FENCE-FAIL').catch(() => undefined);
		deps.out(`  ✗ ${why}: stopping the VM now; nothing was enrolled`);
		await backend.setAutostart(state, false).catch(() => undefined);
		await backend.stop(state, true).catch(() => undefined);
		throw new FencedVmError('fence_failed', why);
	};
	const finish = async (msg: string) => {
		deps.out(`  guest: ${msg}`);
		await backend.detachSeed(state, []);
		await save('done');
	};
	try {
		if (resumed) {
			// The guest may have finished while no host listened: its agent answers STATUS.
			await line.send('STATUS').catch(() => undefined);
		}
		let heard = false;
		const restartSetup = async (why: string) => {
			deps.out(`  ${why}: restarting the VM so its setup runs again from the first fence test`);
			state.hostOnlyPassed = false;
			await store.put(state);
			await backend.stop(state, false);
			const findings = await backend.verifyFence(state, []);
			if (findings.length > 0) throw new FencedVmError('fence_missing', findings.join('; '));
			await backend.start(state);
			line.close();
			return superviseSetup(deps, backend, store, state, options, net, false);
		};
		for (;;) {
			// A resumed run gives a silent guest 3 minutes (its setup may have died with no host listening); once the
			// guest has said anything, the normal limit applies (apt and npm steps are quiet for a while).
			const quiet = resumed && !heard ? 3 * 60_000 : QUIET_LIMIT_MS;
			const msg = await line.waitFor(() => true, quiet);
			if (msg !== null) heard = true;
			if (msg === null) {
				if (resumed && !heard && !line.closed) return restartSetup('the guest is silent');
				throw new FencedVmError(
					'guest_failed',
					line.closed
						? 'the VM closed its serial line (did it stop?)'
						: 'the guest said nothing for 30 minutes'
				);
			}
			if (Date.now() - started > SETUP_LIMIT_MS)
				throw new FencedVmError('guest_failed', 'the guest setup took more than 3 hours');
			const stageMatch = /^NEED-FENCE (host-only|guest-firewall)$/.exec(msg);
			if (stageMatch) {
				const stage = stageMatch[1] as FenceStage;
				// Repeats of the same request (the guest re-asks every minute) are answered once.
				line.drop((l) => l === msg);
				if (stage === 'guest-firewall' && !passed.has('host-only')) {
					// Resumed without a recorded host-only pass (or after the fence changed): prove it again, not a hole.
					if (resumed) return restartSetup('the host-only fence test must be proven again');
					await failClosed('the guest skipped the host-only fence test');
				}
				const verdict = await runFenceRound(deps, backend, state, line, stage, net);
				if (!verdict.ok) await failClosed(`fence test (${stage}) failed: ${verdict.problems.join('; ')}`);
				passed.add(stage);
				await line.send('FENCE-OK');
				if (stage === 'host-only') {
					state.hostOnlyPassed = true;
					await save(state.step);
				}
				if (stage === 'guest-firewall') await save('fenced');
				continue;
			}
			if (msg === 'NEED-TOKEN') {
				line.drop((l) => l === 'NEED-TOKEN');
				if (!passed.has('host-only') || !passed.has('guest-firewall')) {
					await failClosed('the guest asked for the enrollment token before both fence tests passed');
				}
				if (tokenOutstanding) continue;
				tokenAttempts += 1;
				if (tokenAttempts > 3) throw new FencedVmError('enroll_failed', 'three enrollment tokens were refused');
				const token = await enrollmentToken(deps, options, tokenAttempts);
				line.drop((l) => l === 'NEED-TOKEN');
				await line.send(`TOKEN ${token}`);
				tokenOutstanding = true;
				deps.out('  guest: enrollment token sent');
				continue;
			}
			if (msg.startsWith('FAIL enroll')) {
				tokenOutstanding = false;
				deps.out(`  guest: ${msg}`);
				continue;
			}
			if (msg === 'NEED-CLAUDE') {
				line.drop((l) => l === 'NEED-CLAUDE');
				const c = options.claudeTokenFile ? await deps.readSecretFile(options.claudeTokenFile) : null;
				if (c !== null && !CLAUDE_TOKEN.test(c))
					deps.out('  the Claude file does not hold a setup-token: Claude Code stays off');
				await line.send(c !== null && CLAUDE_TOKEN.test(c) ? `CLAUDE ${c}` : 'CLAUDE SKIP');
				continue;
			}
			if (msg.startsWith('OK enroll')) {
				tokenOutstanding = false;
				deps.out(`  guest: ${msg}`);
				await save('enrolled');
				continue;
			}
			if (msg.startsWith('DONE')) {
				await finish(msg);
				return;
			}
			if (msg === 'AGENT ready' || msg.startsWith('STATUS ')) {
				// Only the post-setup agent says these: the setup finished earlier.
				await finish(`setup had finished (${msg.slice(0, 120)})`);
				return;
			}
			if (msg.startsWith('FAILED'))
				throw new FencedVmError('guest_failed', `the guest setup stopped: ${msg.slice(7)}`);
			if (msg.startsWith('FENCE')) continue;
			deps.out(`  guest: ${msg}`);
		}
	} finally {
		line.close();
	}
}

// ─── Commands ──────────────────────────────────────────────────────────────

/** The backend for a root; Hyper-V's subnet comes from `--subnet`, else from a VM already there, else the default. */
async function backendFor(
	deps: VmCliDeps,
	root: string,
	store: VmStateStore,
	subnet?: string
): Promise<FencedVmBackend> {
	if (subnet && deps.platform !== 'win32')
		throw new FencedVmError('bad_name', '--subnet is for Windows (Hyper-V) only: the Linux fence needs no subnet');
	const existing = (await store.list()).find((v) => v.network.guestIp);
	const derived = existing ? `${existing.network.gateway.replace(/\.\d+$/, '.0')}/24` : undefined;
	// All fenced VMs share one switch and one NAT, so one subnet.
	if (subnet && derived && subnet !== derived)
		throw new FencedVmError(
			'bad_name',
			`the fenced VMs here use ${derived}; --subnet ${subnet} would need a second switch: leave --subnet out`
		);
	const chosen = subnet ?? derived;
	return deps.backend({ root, ...(chosen ? { subnet: chosen } : {}) });
}

/** The serial path of the VM as it runs now (see `FencedVmBackend.serialPathNow`). */
async function serialPathOf(backend: FencedVmBackend, state: VmState): Promise<string> {
	return backend.serialPathNow ? backend.serialPathNow(state) : backend.serialPath(state);
}

/**
 * Verify the fence; when something is missing, put the VM's own part back once (`define` is idempotent: a host
 * address that changed since, a rule someone removed) and verify again. Whatever is still missing is returned.
 */
async function verifyOrRepair(
	deps: VmCliDeps,
	backend: FencedVmBackend,
	state: VmState,
	others: readonly VmState[]
): Promise<string[]> {
	const findings = await backend.verifyFence(state, others);
	if (findings.length === 0 || !isVmStepAtLeast(state, 'defined')) return findings;
	deps.out(`  fence: repairing (${findings.join('; ')})`);
	await backend.define(state, others);
	return backend.verifyFence(state, others);
}

export async function runVmCreate(deps: VmCliDeps, options: VmCreateOptions): Promise<void> {
	const root = rootFor(deps, options.dir);
	const store = deps.store(root);
	const name = options.name ?? defaultVmName(deps.hostname);
	assertVmName(name);
	const backend = await backendFor(deps, root, store, options.subnet);
	const size = parseVmSize(options);
	const dns = parseGuestDns(options.dns);
	const nodeName = options.nodeName ?? name;
	assertNodeName(nodeName);
	const apiUrl = apiUrlOf(options.apiUrl);
	const nodeVersion = options.nodeVersion ?? deps.nodeVersion;
	if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/.test(nodeVersion)) {
		throw new FencedVmError('bad_name', `--node-version must be a version such as 0.2.14 (got ${nodeVersion})`);
	}
	const existing = await store.get(name);
	const resumedAfterBoot = existing !== null && isVmStepAtLeast(existing, 'booted');
	if (existing?.step === 'done') {
		throw new FencedVmError(
			'vm_exists',
			`a fenced VM named ${name} exists already (vm status ${name}; vm destroy ${name} to start over)`
		);
	}
	const others = (await store.list()).filter((v) => v.name !== name);

	deps.out(`Fenced VM ${name} on ${deps.hostname} (${backend.id}, ${backend.arch})`);
	await checkHost(deps, backend, root, size.diskGb);
	const net = await backend.hostNetwork();
	const llm: LlmGateway | null = options.hostLlmGateway
		? parseLlmGateway(options.hostLlmGateway, net.addresses)
		: null;
	const publicEgress = await backend.publicEgress();
	if (!publicEgress) {
		throw new FencedVmError(
			'no_public_egress',
			'cannot learn this computer’s public address: the VM needs the internet, and that address must be fenced too'
		);
	}
	const now = stamp(deps);
	const state: VmState = existing ?? {
		version: 1,
		name,
		backend: backend.id,
		arch: backend.arch,
		size,
		dir: store.dirFor(name),
		diskPath: backend.diskPathFor(store.dirFor(name)),
		image: null,
		network: backend.allocateNetwork(others, dns),
		llmGateway: llm,
		publicEgress,
		nodeName,
		apiUrl,
		nodeVersion,
		withCodex: options.codex !== false,
		step: 'checked',
		createdAt: now,
		updatedAt: now
	};
	const egressChanged = existing !== null && existing.publicEgress !== publicEgress;
	state.publicEgress = publicEgress;
	if (existing) deps.out(`  resuming after step "${existing.step}"`);

	if (options.dryRun) {
		deps.out('Would change on this computer (--dry-run: nothing is changed):');
		for (const l of backend.planChanges(state, others)) deps.out(`  - ${l}`);
		deps.out(
			`  - download the Debian 13 genericcloud ${backend.arch} image (SHA-512 checked) into ${joinPath(root, 'images')}`
		);
		deps.out(
			`  - a seed disc with the guest setup (no secret), then boot; the guest proves the fence before it enrolls as "${nodeName}"`
		);
		return;
	}
	const save = async (step: VmStep) => {
		state.step = step;
		state.updatedAt = stamp(deps);
		await store.put(state);
	};
	// Every run, a resumed one too: preparing the root is idempotent (Hyper-V: it also undoes NTFS compression,
	// which a root made by an earlier version, or a drive compressed since, would otherwise keep).
	await backend.prepareRoot(root);
	if (!existing) await save('checked');

	if (!isVmStepAtLeast(state, 'fence') || egressChanged) {
		deps.out(egressChanged ? 'Network fence (this computer’s public address changed):' : 'Network fence:');
		await backend.applyFence(state, others, (l) => deps.out(`  ${l}`));
		if (egressChanged && isVmStepAtLeast(state, 'defined')) await backend.define(state, others);
		await save(isVmStepAtLeast(state, 'fence') ? state.step : 'fence');
	}
	let baseImage: string | null = null;
	if (!isVmStepAtLeast(state, 'disk')) {
		deps.out('Guest image:');
		const img = await resolveDebianCloudImage(state.arch, deps.fetchFn);
		let lastPct = -1;
		const got = await fetchVerifiedImage(img, joinPath(root, 'images'), {
			fetchFn: deps.fetchFn,
			fs: deps.imageFs,
			onProgress: (bytes, total) => {
				if (!total) return;
				const pct = Math.floor((bytes / total) * 10) * 10;
				if (pct !== lastPct) {
					lastPct = pct;
					deps.out(`  downloading ${img.fileName}: ${pct}%`);
				}
			}
		});
		deps.out(
			`  ${img.fileName} (${img.release}), SHA-512 ${got.sha512.slice(0, 16)}… ${got.cached ? 'from the cache' : 'verified'}`
		);
		state.image = { url: img.url, sha512: got.sha512 };
		baseImage = await backend.prepareBaseImage(got.path, got.sha512);
		await save('image');
		deps.out(
			`Creating ${name}: ${size.cpus} CPUs, ${size.memoryMb} MB memory, ${size.diskGb} GB disk (grows as used)`
		);
		await backend.prepareDisk(state, baseImage);
		await save('disk');
	}
	if (!isVmStepAtLeast(state, 'seed')) {
		const cfg = {
			vmName: name,
			nodeName,
			apiUrl,
			nodeVersion,
			withCodex: state.withCodex,
			arch: state.arch,
			dns: state.network.dns,
			llmGateway: state.llmGateway,
			hostname: name,
			network: state.network
		};
		const iso = buildSeedIso([
			{ name: 'user-data', data: Buffer.from(userData(cfg), 'utf8') },
			{ name: 'meta-data', data: Buffer.from(metaData(cfg), 'utf8') },
			{ name: 'network-config', data: Buffer.from(networkConfig(cfg), 'utf8') }
		]);
		await backend.writeSeed(state, iso);
		await save('seed');
	}
	if (!isVmStepAtLeast(state, 'defined')) {
		await backend.define(state, others);
		await save('defined');
	}
	if (!isVmStepAtLeast(state, 'booted')) {
		const findings = await backend.verifyFence(state, others);
		if (findings.length > 0) {
			throw new FencedVmError(
				'fence_missing',
				`the fence is not intact, so the VM is not started: ${findings.join('; ')}`
			);
		}
		await backend.start(state);
		await backend.setAutostart(state, true);
		await save('booted');
		deps.out(`Started ${name}; guest setup (packages, Node.js, ever-works-node, fence tests) takes 5-15 minutes:`);
	} else if ((await backend.status(state)) !== 'running') {
		const findings = await verifyOrRepair(deps, backend, state, others);
		if (findings.length > 0)
			throw new FencedVmError('fence_missing', `the fence is not intact: ${findings.join('; ')}`);
		await backend.start(state);
		await backend.setAutostart(state, true);
		deps.out(`Started ${name} again to finish its setup:`);
	}
	await superviseSetup(deps, backend, store, state, options, net, resumedAfterBoot, egressChanged);
	deps.out('');
	deps.out(`Done. ${name} runs the Ever Works node "${nodeName}"; agents now work inside it, not on this computer.`);
	deps.out(
		`  Claude Code: ${options.claudeTokenFile ? 'signed in' : 'off until signed in'}; status: ever-works-node vm status ${name}`
	);
}

export async function runVmList(deps: VmCliDeps, options: VmNameOptions): Promise<void> {
	const root = rootFor(deps, options.dir);
	const store = deps.store(root);
	const backend = await backendFor(deps, root, store);
	const vms = await store.list();
	const rows = [];
	for (const v of vms) rows.push({ ...v, state: await backend.status(v).catch(() => 'unknown') });
	if (options.json) {
		deps.out(
			JSON.stringify(
				rows.map((r) => ({
					name: r.name,
					backend: r.backend,
					state: r.state,
					step: r.step,
					node: r.nodeName,
					size: r.size
				}))
			)
		);
		return;
	}
	if (rows.length === 0) {
		deps.out('No fenced VMs on this computer (ever-works-node vm create).');
		return;
	}
	for (const r of rows) {
		deps.out(
			`${r.name.padEnd(24)} ${String(r.state).padEnd(8)} ${r.backend.padEnd(10)} ${r.size.cpus} CPU  ${r.size.memoryMb} MB  ${r.size.diskGb} GB  node ${r.nodeName}${r.step === 'done' ? '' : `  (setup stopped after "${r.step}")`}`
		);
	}
}

export async function runVmStatus(deps: VmCliDeps, name: string, options: VmNameOptions): Promise<void> {
	const { state, others, backend } = await loadVm(deps, name, options.dir);
	const run = await backend.status(state);
	const findings = await backend.verifyFence(state, others);
	let guest: string | null = null;
	if (run === 'running' && state.step === 'done') {
		const line = await serialPathOf(backend, state)
			.then((path) => deps.connectSerial(path))
			.catch(() => null);
		if (line) {
			try {
				await line.send('STATUS');
				const reply = await line.waitFor((l) => l.startsWith('STATUS '), 15_000);
				guest = reply ? reply.slice(7) : null;
			} finally {
				line.close();
			}
		}
	}
	if (options.json) {
		deps.out(
			JSON.stringify({
				name,
				state: run,
				step: state.step,
				fence: findings.length === 0 ? 'intact' : findings,
				node: state.nodeName,
				guest
			})
		);
		return;
	}
	deps.out(
		`${name}: ${run} (${state.backend}), setup ${state.step === 'done' ? 'done' : `stopped after "${state.step}"`}`
	);
	deps.out(`  node: ${state.nodeName}  api: ${state.apiUrl}  ever-works-node ${state.nodeVersion}`);
	deps.out(`  size: ${state.size.cpus} CPU, ${state.size.memoryMb} MB, ${state.size.diskGb} GB  dir: ${state.dir}`);
	deps.out(
		`  LLM gateway exception: ${state.llmGateway ? `${state.llmGateway.ip}:${state.llmGateway.port}` : 'none'}`
	);
	deps.out(`  fence: ${findings.length === 0 ? 'intact' : `NOT INTACT: ${findings.join('; ')}`}`);
	if (guest) deps.out(`  guest: ${guest}`);
	if (findings.length > 0) throw new FencedVmError('fence_missing', 'the fence is not intact (vm doctor)');
}

export interface VmClaudeTokenOptions extends VmNameOptions {
	tokenFile?: string;
}

/**
 * `vm claude-token <name>` (FL-21 T-09, P2): sign Claude Code in inside a finished, running fenced VM. The setup-token
 * goes over the serial line to the guest's agent (`CLAUDE <t>` → `CLAUDE-OK`), only while the fence holds; it is
 * never printed, logged or kept on this computer (a `--token-file` is deleted after reading).
 */
export async function runVmClaudeToken(deps: VmCliDeps, name: string, options: VmClaudeTokenOptions): Promise<void> {
	const { state, others, backend } = await loadVm(deps, name, options.dir);
	if (state.step !== 'done')
		throw new FencedVmError('guest_failed', `${name} has not finished its setup (vm create ${name} resumes it)`);
	if ((await backend.status(state)) !== 'running')
		throw new FencedVmError('guest_failed', `${name} is not running (vm start ${name})`);
	const findings = await backend.verifyFence(state, others);
	if (findings.length > 0)
		throw new FencedVmError(
			'fence_missing',
			`the fence is not intact, so no token is sent: ${findings.join('; ')}`
		);
	const token = await claudeSetupToken(deps, options);
	const line = await deps.connectSerial(await serialPathOf(backend, state));
	try {
		line.drop((l) => l.startsWith('CLAUDE-'));
		await line.send(`CLAUDE ${token}`);
		const reply = await line.waitFor((l) => l.startsWith('CLAUDE-'), 120_000);
		if (reply === 'CLAUDE-OK') {
			deps.out(`Claude Code is signed in on ${name}: its node offers Claude Code to agents from now on.`);
			return;
		}
		throw new FencedVmError(
			'guest_failed',
			reply
				? // A broken guest must not be able to echo the token into this message (or a log).
					`the guest did not take the token: ${reply
						.slice(7)
						.split(token)
						.join('<token>')
						.replace(/sk-ant-[A-Za-z0-9_-]+/g, '<token>')}`
				: 'no answer from the guest within 2 minutes'
		);
	} finally {
		line.close();
	}
}

async function claudeSetupToken(deps: VmCliDeps, options: VmClaudeTokenOptions): Promise<string> {
	let t: string | null;
	if (options.tokenFile) {
		t = await deps.readSecretFile(options.tokenFile);
		if (t === null) throw new FencedVmError('bad_name', `${options.tokenFile} does not exist`);
	} else {
		if (!deps.readHidden)
			throw new FencedVmError(
				'bad_name',
				'pass --token-file <file> or run this in a terminal to type the setup-token'
			);
		deps.out('  Claude Code setup-token: run `claude setup-token` on a computer where you are signed in');
		t = await deps.readHidden('  paste the setup-token (hidden): ');
	}
	t = t?.trim() ?? '';
	if (!CLAUDE_TOKEN.test(t))
		throw new FencedVmError('bad_name', 'that is not a Claude Code setup-token (it starts with sk-ant-oat)');
	return t;
}

export async function runVmStart(deps: VmCliDeps, name: string, options: VmNameOptions): Promise<void> {
	const { store, state, others, backend } = await loadVm(deps, name, options.dir);
	const egress = await backend.publicEgress();
	if (egress && egress !== state.publicEgress) {
		deps.out(
			`  this computer's public address changed (${state.publicEgress ?? 'unknown'} → ${egress}): updating the fence`
		);
		state.publicEgress = egress;
		await backend.applyFence(state, others, (l) => deps.out(`  ${l}`));
		await backend.define(state, others);
		state.updatedAt = stamp(deps);
		await store.put(state);
	}
	const findings = await verifyOrRepair(deps, backend, state, others);
	if (findings.length > 0)
		throw new FencedVmError('fence_missing', `not started, the fence is not intact: ${findings.join('; ')}`);
	await backend.start(state);
	// Only a VM that finished its setup starts with the host; a failed fence test switched that off, and a proven
	// fence (above) is what switches it back on.
	if (state.step === 'done') await backend.setAutostart(state, true);
	deps.out(`${name} started`);
}

export async function runVmStop(
	deps: VmCliDeps,
	name: string,
	options: VmNameOptions & { force?: boolean }
): Promise<void> {
	const { state, backend } = await loadVm(deps, name, options.dir);
	if (!options.force && state.step === 'done' && (await backend.status(state)) === 'running') {
		const line = await serialPathOf(backend, state)
			.then((path) => deps.connectSerial(path))
			.catch(() => null);
		if (line) {
			await line.send('POWEROFF').catch(() => undefined);
			line.close();
		}
	}
	deps.out(`stopping ${name}${options.force ? ' (forced)' : ' (the guest shuts down; up to 2 minutes)'}…`);
	await backend.stop(state, options.force === true);
	deps.out(`${name} stopped`);
}

export async function runVmDestroy(
	deps: VmCliDeps,
	name: string,
	options: VmNameOptions & { confirm?: string; purgeImages?: boolean }
): Promise<void> {
	const { state, others, backend } = await loadVm(deps, name, options.dir);
	let confirmed = options.confirm === name;
	if (!confirmed && options.confirm === undefined && deps.readLine) {
		deps.out(`This deletes the VM ${name}, its disk and its state. It cannot be undone.`);
		confirmed = ((await deps.readLine(`Type the VM name (${name}) to destroy it: `)) ?? '').trim() === name;
	}
	if (!confirmed) {
		throw new FencedVmError(
			'confirmation_required',
			`nothing destroyed: confirm with --confirm ${name} (or type the name when asked)`
		);
	}
	await backend.destroy(state, others, (l) => deps.out(`  ${l}`));
	if (others.length > 0) {
		// The shared fence still carries this VM's exception / egress address: rebuild it from the VMs that stay.
		await backend.applyFence(others[0], others.slice(1), (l) => deps.out(`  ${l}`));
	}
	if (options.purgeImages) {
		if (others.length > 0) deps.out('  image cache kept: other fenced VMs use it');
		else {
			await deps.removeTree(joinPath(rootFor(deps, options.dir), 'images'));
			deps.out('  image cache removed');
		}
	}
	deps.out(
		`${name} destroyed. Its node "${state.nodeName}" is still in your Fleet: remove it in app.ever.works → Fleet → Computers.`
	);
}

export async function runVmFenceTest(deps: VmCliDeps, name: string, options: VmNameOptions): Promise<void> {
	const { state, backend } = await loadVm(deps, name, options.dir);
	if (state.step !== 'done')
		throw new FencedVmError('guest_failed', `${name} has not finished its setup (vm create ${name} resumes it)`);
	if ((await backend.status(state)) !== 'running')
		throw new FencedVmError('guest_failed', `${name} is not running (vm start ${name})`);
	const net = await backend.hostNetwork();
	const line = await deps.connectSerial(await serialPathOf(backend, state));
	const verdicts: FenceVerdict[] = [];
	try {
		for (const stage of ['host-only', 'guest-firewall'] as const)
			verdicts.push(await runFenceRound(deps, backend, state, line, stage, net));
	} finally {
		line.close();
	}
	if (options.json)
		deps.out(
			JSON.stringify({ name, ok: verdicts.every((v) => v.ok), problems: verdicts.flatMap((v) => v.problems) })
		);
	if (!verdicts.every((v) => v.ok)) throw new FencedVmError('fence_failed', `${name}: the fence test failed`);
	deps.out(`${name}: the fence holds`);
}

export async function runVmDoctor(
	deps: VmCliDeps,
	name: string | undefined,
	options: VmNameOptions & { fenceTest?: boolean }
): Promise<void> {
	const root = rootFor(deps, options.dir);
	const store = deps.store(root);
	const backend = await backendFor(deps, root, store);
	const check = await backend.check({ root, diskGb: 0 });
	let problems = 0;
	deps.out(`host (${backend.id}, ${backend.arch}):`);
	for (const f of check.facts) deps.out(`  ${f}`);
	for (const p of check.problems) {
		problems += 1;
		deps.out(`  ✗ ${p.message}${p.fix ? ` (fix: ${p.fix})` : ''}`);
	}
	if (backend.guestCommunicationServices) {
		// hv_sock reaches these host services without IP, so port ACLs never see it (spec §6).
		const gcs = await backend.guestCommunicationServices();
		deps.out(
			gcs.length === 0
				? '  Hyper-V guest communication services: none registered'
				: `  Hyper-V guest communication services (reachable over hv_sock, not fenced by port ACLs): ${gcs.join('; ')}`
		);
	}
	const all = await store.list();
	const vms = name ? all.filter((v) => v.name === name) : all;
	if (name && vms.length === 0) throw new FencedVmError('vm_missing', `no fenced VM named ${name}`);
	for (const v of vms) {
		const findings = await backend.verifyFence(
			v,
			all.filter((o) => o.name !== v.name)
		);
		const run = await backend.status(v);
		deps.out(`${v.name}: ${run}, fence ${findings.length === 0 ? 'intact' : 'NOT INTACT'}`);
		for (const f of findings) deps.out(`  ✗ ${f}`);
		problems += findings.length;
		if (options.fenceTest && run === 'running' && v.step === 'done') {
			try {
				await runVmFenceTest(deps, v.name, options);
			} catch (error) {
				problems += 1;
				deps.out(`  ✗ ${(error as Error).message}`);
			}
		}
	}
	if (problems > 0) throw new FencedVmError('fence_failed', `${problems} finding(s)`);
	deps.out('no findings');
}

/** Exit codes for `vm` errors (plan §6): 2 usage, 3 not elevated / unsupported host, 1 everything else. */
export function vmExitCode(error: FencedVmError): number {
	switch (error.code) {
		case 'bad_name':
		case 'bad_size':
		case 'bad_llm_gateway':
		case 'bad_dns':
		case 'confirmation_required':
			return 2;
		case 'not_elevated':
		case 'unsupported_host':
		case 'backend_unavailable':
		case 'missing_tool':
			return 3;
		default:
			return 1;
	}
}
