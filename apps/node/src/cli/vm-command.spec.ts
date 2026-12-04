import { describe, expect, it } from 'vitest';
import type { FencedVmBackend } from '../core/fenced-vm/backend';
import { FencedVmError } from '../core/fenced-vm/policy';
import type { SerialLine } from '../core/fenced-vm/serial-channel';
import type { VmState, VmStateStore } from '../core/fenced-vm/state';
import {
	runVmClaudeToken,
	runVmCreate,
	runVmDestroy,
	runVmList,
	runVmStart,
	vmExitCode,
	type VmCliDeps
} from './vm-command';
import { buildProgram, type CliDeps } from './program';

type GuestMode = 'ok' | 'hole' | 'refuse-token' | 'early-token' | 'chatty' | 'agent' | 'stage-two-first';

/** A scripted guest on the serial line: the order firstboot.sh follows. */
function fakeGuest(mode: GuestMode, sent: string[]): SerialLine {
	const queue: string[] = [];
	const waiters: Array<{ m: (l: string) => boolean; d: (l: string | null) => void }> = [];
	let closed = false;
	let stage = 0;
	let tokens = 0;
	const emit = (l: string) => {
		const i = waiters.findIndex((w) => w.m(l));
		if (i >= 0) waiters.splice(i, 1)[0].d(l);
		else queue.push(l);
	};
	setTimeout(() => {
		if (mode === 'agent') return; // the setup finished earlier; only the agent is there (answers STATUS)
		if (mode === 'stage-two-first') {
			emit('NEED-FENCE guest-firewall');
			return;
		}
		emit('START office-vm');
		if (mode === 'early-token') emit('NEED-TOKEN');
		emit('NEED-FENCE host-only');
		if (mode === 'chatty') emit('NEED-FENCE host-only');
	}, 0);
	return {
		get closed() {
			return closed;
		},
		async send(line) {
			sent.push(line);
			setTimeout(() => {
				if (line.startsWith('FENCE host-only') || line.startsWith('FENCE guest-firewall')) {
					const items = line.split(' ').slice(2);
					for (const it of items) {
						const must = it.startsWith('+');
						const hole = mode === 'hole' && it.startsWith('192.168.1.1:');
						emit(`FENCE ${it} ${must || hole ? 'CONNECTED' : 'TIMEOUT'} rc=${must || hole ? 0 : 28}`);
					}
					emit('FENCE-NET https://api.ever.works/ http=200 rc=0');
					emit('FENCE-END unexpected=0');
				} else if (line === 'FENCE-OK') {
					stage += 1;
					if (stage === 1) emit('NEED-FENCE guest-firewall');
					else {
						emit('NEED-TOKEN');
						if (mode === 'chatty') emit('NEED-TOKEN');
					}
				} else if (line.startsWith('TOKEN ')) {
					tokens += 1;
					if (mode === 'refuse-token') {
						emit(`FAIL enroll (try ${tokens})`);
						emit('NEED-TOKEN');
					} else {
						emit('OK enroll office-vm');
						emit('NEED-CLAUDE');
					}
				} else if (line.startsWith('CLAUDE ') && mode === 'agent') {
					// The after-setup agent (guest-kit agentScript): checks the shape, answers on one line.
					emit(
						/^CLAUDE sk-ant-oat\d{2}-[A-Za-z0-9_-]{40,}$/.test(line)
							? 'CLAUDE-OK'
							: 'CLAUDE-BAD not a setup-token'
					);
				} else if (line.startsWith('CLAUDE')) {
					emit('DONE office-vm');
				} else if (line === 'STATUS' && mode === 'agent') {
					emit('STATUS online, heartbeat ok');
				}
			}, 0);
		},
		waitFor(m, t) {
			const i = queue.findIndex(m);
			if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
			return new Promise((res) => {
				const w = { m, d: (l: string | null) => res(l) };
				waiters.push(w);
				setTimeout(
					() => {
						const k = waiters.indexOf(w);
						if (k >= 0) {
							waiters.splice(k, 1);
							res(null);
						}
					},
					Math.min(t, 2000)
				);
			});
		},
		drop(m) {
			const out: string[] = [];
			for (let i = queue.length - 1; i >= 0; i--) if (m(queue[i])) out.unshift(...queue.splice(i, 1));
			return out;
		},
		onLine: () => undefined,
		close() {
			closed = true;
		}
	};
}

function fakeBackend(calls: string[], sent: string[]): FencedVmBackend {
	const rec = (name: string) => async () => {
		calls.push(name);
	};
	return {
		id: 'linux-kvm',
		arch: 'amd64',
		prepareRoot: rec('prepareRoot'),
		diskPathFor: (dir) => `${dir}/vm/disk.qcow2`,
		check: async () => ({ ok: true, problems: [], facts: [] }),
		hostNetwork: async () => ({ addresses: ['192.168.1.40'], gateways: ['192.168.1.1'], dns: ['192.168.1.1'] }),
		publicEgress: async () => '203.0.113.7',
		allocateNetwork: (_o, dns) => ({
			guestIp: null,
			prefix: null,
			gateway: '10.0.2.2',
			dns: [...dns],
			mac: '52:54:00:00:00:01'
		}),
		vmNetworkCidr: () => '10.0.2.0/24',
		planChanges: () => ['a change'],
		applyFence: rec('applyFence'),
		verifyFence: async () => [],
		resetDropRecord: async (targets) => {
			calls.push(`resetDropRecord:${(targets ?? []).length}`);
		},
		// The fake fence "dropped" every private target of the last request (10.0.2.2 = host loopback under QEMU).
		droppedTargets: async () => {
			const last = [...sent]
				.reverse()
				.find((l) => l.startsWith('FENCE host-only') || l.startsWith('FENCE guest-firewall'));
			const items = (last ?? '')
				.split(' ')
				.slice(2)
				.filter((i) => !i.startsWith('+'));
			return new Set(items.flatMap((i) => (i.startsWith('10.0.2.2:') ? [i, `127.0.0.1:${i.slice(9)}`] : [i])));
		},
		prepareBaseImage: async (p) => p,
		prepareDisk: rec('prepareDisk'),
		writeSeed: rec('writeSeed'),
		define: rec('define'),
		start: rec('start'),
		setAutostart: async (_s, on) => {
			calls.push(`autostart:${on}`);
		},
		stop: async (_s, force) => {
			calls.push(`stop:${force}`);
		},
		status: async () => 'running',
		serialPath: () => '/serial',
		detachSeed: rec('detachSeed'),
		destroy: rec('destroy')
	};
}

function memStore(): VmStateStore & { saved: string[] } {
	const m = new Map<string, VmState>();
	const saved: string[] = [];
	return {
		root: '/r',
		saved,
		dirFor: (n) => `/r/${n}`,
		list: async () => [...m.values()],
		get: async (n) => (m.has(n) ? structuredClone(m.get(n) as VmState) : null),
		put: async (s) => {
			saved.push(s.step);
			m.set(s.name, structuredClone(s));
		}
	};
}

function deps(mode: GuestMode, extra: Partial<VmCliDeps> = {}) {
	const out: string[] = [];
	const calls: string[] = [];
	const sent: string[] = [];
	const secretsRead: string[] = [];
	const store = memStore();
	const d: VmCliDeps = {
		platform: 'linux',
		env: {},
		hostname: 'office',
		nodeVersion: '0.2.14',
		out: (l) => out.push(l),
		backend: () => fakeBackend(calls, sent),
		store: () => store,
		fetchFn: async (url: string) => {
			if (url.endsWith('/trixie/')) return new Response('<a href="20251117-2299/">');
			return new Response('nope', { status: 404 });
		},
		imageFs: {
			exists: async () => true,
			mkdirp: async () => undefined,
			writeStream: () => ({ write: async () => undefined, close: async () => undefined }),
			rename: async () => undefined,
			remove: async () => undefined,
			join: (...p) => p.join('/')
		},
		connectSerial: async () => fakeGuest(mode, sent),
		startCanary: async () => ({ port: 47000, hits: () => [], close: async () => undefined }),
		readSecretFile: async (p) => {
			secretsRead.push(p);
			return 'tok_0123456789abcdefABCDEF';
		},
		removeTree: async () => undefined,
		now: () => new Date('2026-12-04T03:00:00Z'),
		sleep: async () => undefined,
		...extra
	};
	return { d, out, calls, sent, store, secretsRead };
}

/** The image download is faked through the cache: SHA512SUMS lists the file, the cache "has" it. */
function withImage(x: ReturnType<typeof deps>) {
	const sha = 'a'.repeat(128);
	x.d.fetchFn = async (url: string) => {
		if (url.endsWith('/trixie/')) return new Response('<a href="20251117-2299/">');
		if (url.endsWith('SHA512SUMS'))
			return new Response(`${sha}  debian-13-genericcloud-amd64-20251117-2299.qcow2\n`);
		return new Response('nope', { status: 404 });
	};
	return x;
}

describe('vm create (FL-21)', () => {
	it('walks every step, proves the fence twice, then sends the token, and finishes', async () => {
		const x = withImage(deps('ok'));
		await runVmCreate(x.d, { name: 'office-vm', tokenFile: '/tmp/t' });
		expect(x.store.saved).toEqual([
			'checked',
			'fence',
			'image',
			'disk',
			'seed',
			'defined',
			'booted',
			// The host-only pass is recorded, so a resumed run can continue at stage two.
			'booted',
			'fenced',
			'enrolled',
			'done'
		]);
		// Each fence round resets the drop record with that round's probe targets (macOS needs them in advance).
		const resets = x.calls.filter((c) => c.startsWith('resetDropRecord:'));
		expect(resets).toHaveLength(2);
		expect(resets.every((c) => Number(c.split(':')[1]) > 10)).toBe(true);
		expect(x.calls.filter((c) => !c.startsWith('resetDropRecord:'))).toEqual([
			// The root is locked down before anything is written there.
			'prepareRoot',
			'applyFence',
			'prepareDisk',
			'writeSeed',
			'define',
			'start',
			'autostart:true',
			'detachSeed'
		]);
		const fences = x.sent.filter((s) => s.startsWith('FENCE '));
		expect(fences.map((f) => f.split(' ')[1])).toEqual(['host-only', 'guest-firewall']);
		const tokenAt = x.sent.findIndex((s) => s.startsWith('TOKEN '));
		expect(tokenAt).toBeGreaterThan(x.sent.lastIndexOf('FENCE-OK'));
		expect(x.sent).toContain('CLAUDE SKIP');
		expect(x.secretsRead).toEqual(['/tmp/t']);
		const printed = x.out.join('\n');
		expect(printed).not.toContain('tok_0123456789abcdefABCDEF');
		expect(printed).toContain('host canary: not reached');
		expect(JSON.stringify(await x.store.get('office-vm'))).not.toContain('tok_');
	});

	it('a hole stops the VM before any token is sent', async () => {
		const x = withImage(deps('hole'));
		await expect(runVmCreate(x.d, { name: 'office-vm', tokenFile: '/tmp/t' })).rejects.toMatchObject({
			code: 'fence_failed'
		});
		expect(x.sent).toContain('FENCE-FAIL');
		expect(x.sent.some((s) => s.startsWith('TOKEN'))).toBe(false);
		expect(x.calls).toContain('stop:true');
		expect(x.calls).toContain('autostart:false');
		expect(x.secretsRead).toEqual([]);
	});

	it('a missing fence rule stops the run before the VM is started or set to start with the host', async () => {
		const x = withImage(deps('ok'));
		x.d.backend = () => ({
			...fakeBackend(x.calls, x.sent),
			verifyFence: async () => ['port ACL deny ::/0 is missing']
		});
		await expect(runVmCreate(x.d, { name: 'office-vm', tokenFile: '/tmp/t' })).rejects.toMatchObject({
			code: 'fence_missing',
			message: expect.stringContaining('port ACL deny ::/0 is missing')
		});
		expect(x.calls).toContain('define');
		expect(x.calls).not.toContain('start');
		expect(x.calls).not.toContain('autostart:true');
		expect(x.secretsRead).toEqual([]);
	});

	it('the host refuses a token request that comes before both fence tests passed', async () => {
		const x = withImage(deps('early-token'));
		await expect(runVmCreate(x.d, { name: 'office-vm', tokenFile: '/tmp/t' })).rejects.toMatchObject({
			code: 'fence_failed'
		});
		expect(x.sent.some((s) => s.startsWith('TOKEN'))).toBe(false);
		expect(x.calls).toContain('stop:true');
	});

	it('answers a repeated request once: one fence round per stage, one token', async () => {
		const x = withImage(deps('chatty'));
		await runVmCreate(x.d, { name: 'office-vm', tokenFile: '/tmp/t' });
		expect(x.sent.filter((s) => s.startsWith('FENCE host-only')).length).toBe(1);
		expect(x.sent.filter((s) => s.startsWith('TOKEN ')).length).toBe(1);
		expect(x.store.saved.at(-1)).toBe('done');
	});

	it('--dry-run changes nothing', async () => {
		const x = deps('ok');
		await runVmCreate(x.d, { name: 'office-vm', dryRun: true });
		expect(x.calls).toEqual([]);
		expect(x.store.saved).toEqual([]);
		expect(x.out.join('\n')).toContain('nothing is changed');
	});

	it('resumes after the last finished step and never repeats one', async () => {
		const x = withImage(deps('ok'));
		await x.store.put({
			version: 1,
			name: 'office-vm',
			backend: 'linux-kvm',
			arch: 'amd64',
			size: { cpus: 2, memoryMb: 4096, diskGb: 20 },
			dir: '/r/office-vm',
			diskPath: '/r/office-vm/vm/disk.qcow2',
			image: { url: 'u', sha512: 'a'.repeat(128) },
			network: { guestIp: null, prefix: null, gateway: '10.0.2.2', dns: ['1.1.1.1'], mac: '52:54:00:00:00:01' },
			llmGateway: null,
			publicEgress: '203.0.113.7',
			nodeName: 'office-vm',
			apiUrl: 'https://api.ever.works',
			nodeVersion: '0.2.14',
			withCodex: true,
			step: 'disk',
			createdAt: 'x',
			updatedAt: 'x'
		});
		x.store.saved.length = 0;
		await runVmCreate(x.d, { name: 'office-vm', tokenFile: '/tmp/t' });
		// Preparing the root is idempotent and runs on every run (it is not a step); then the next step.
		expect(x.calls.slice(0, 3)).toEqual(['prepareRoot', 'writeSeed', 'define']);
		expect(x.calls).not.toContain('applyFence');
		expect(x.calls).not.toContain('prepareDisk');
	});

	it('resume: a guest that finished while no host listened is recognised by its agent', async () => {
		const x = withImage(deps('agent'));
		await x.store.put({ ...(await bootedState()), step: 'enrolled' });
		await runVmCreate(x.d, { name: 'office-vm', tokenFile: '/tmp/t' });
		expect(x.sent).toContain('STATUS');
		expect(x.calls).toContain('detachSeed');
		expect((await x.store.get('office-vm'))?.step).toBe('done');
		expect(x.sent.some((s) => s.startsWith('TOKEN'))).toBe(false);
	});

	it('resume: stage two without a recorded stage-one pass restarts the setup, it is not called a hole', async () => {
		const x = withImage(deps('stage-two-first'));
		x.d.connectSerial = (() => {
			let n = 0;
			return async () => fakeGuest(n++ === 0 ? 'stage-two-first' : 'ok', x.sent);
		})();
		await x.store.put(await bootedState());
		await runVmCreate(x.d, { name: 'office-vm', tokenFile: '/tmp/t' });
		expect(x.calls).toContain('stop:false');
		expect(x.sent).not.toContain('FENCE-FAIL');
		expect((await x.store.get('office-vm'))?.step).toBe('done');
	});

	it('refuses an existing finished VM', async () => {
		const x = withImage(deps('ok'));
		await runVmCreate(x.d, { name: 'office-vm', tokenFile: '/tmp/t' });
		await expect(runVmCreate(x.d, { name: 'office-vm' })).rejects.toMatchObject({ code: 'vm_exists' });
	});

	it('asks for the token again when the platform refuses it, three times at most', async () => {
		const x = withImage(deps('refuse-token', { readHidden: async () => 'tok_typedtyped0123456789' }));
		await expect(runVmCreate(x.d, { name: 'office-vm', tokenFile: '/tmp/t' })).rejects.toMatchObject({
			code: 'enroll_failed'
		});
		expect(x.sent.filter((s) => s.startsWith('TOKEN ')).length).toBe(3);
	});

	it('without a token file or a terminal it says how to pass one', async () => {
		const x = withImage(deps('ok'));
		await expect(runVmCreate(x.d, { name: 'office-vm' })).rejects.toThrow(/--token-file/);
	});

	it('validates options before touching anything', async () => {
		const x = deps('ok');
		await expect(runVmCreate(x.d, { name: 'Bad Name' })).rejects.toMatchObject({ code: 'bad_name' });
		await expect(runVmCreate(x.d, { name: 'ok-vm', apiUrl: 'http://api.ever.works' })).rejects.toThrow(/https/);
		await expect(runVmCreate(x.d, { name: 'ok-vm', hostLlmGateway: '192.168.1.71:8000' })).rejects.toMatchObject({
			code: 'llm_gateway_not_own'
		});
		expect(x.calls).toEqual([]);
	});
});

async function bootedState(): Promise<VmState> {
	return {
		version: 1,
		name: 'office-vm',
		backend: 'linux-kvm',
		arch: 'amd64',
		size: { cpus: 2, memoryMb: 4096, diskGb: 20 },
		dir: '/r/office-vm',
		diskPath: '/r/office-vm/vm/disk.qcow2',
		image: { url: 'u', sha512: 'a'.repeat(128) },
		network: { guestIp: null, prefix: null, gateway: '10.0.2.2', dns: ['1.1.1.1'], mac: '52:54:00:00:00:01' },
		llmGateway: null,
		publicEgress: '203.0.113.7',
		nodeName: 'office-vm',
		apiUrl: 'https://api.ever.works',
		nodeVersion: '0.2.14',
		withCodex: true,
		step: 'booted',
		createdAt: 'x',
		updatedAt: 'x'
	};
}

describe('vm destroy / list', () => {
	it('destroy needs the typed name or --confirm', async () => {
		const x = withImage(deps('ok'));
		await runVmCreate(x.d, { name: 'office-vm', tokenFile: '/tmp/t' });
		await expect(runVmDestroy(x.d, 'office-vm', {})).rejects.toMatchObject({ code: 'confirmation_required' });
		await expect(runVmDestroy(x.d, 'office-vm', { confirm: 'other' })).rejects.toMatchObject({
			code: 'confirmation_required'
		});
		expect(x.calls).not.toContain('destroy');
		const typed = withImage(deps('ok', { readLine: async () => 'office-vm' }));
		typed.d.store = x.d.store;
		await runVmDestroy(typed.d, 'office-vm', {});
		expect(typed.calls).toContain('destroy');
	});

	it('lists nothing politely', async () => {
		const x = deps('ok');
		await runVmList(x.d, {});
		expect(x.out.join()).toContain('No fenced VMs');
	});
});

describe('vm start / --subnet', () => {
	async function created() {
		const x = withImage(deps('ok'));
		await runVmCreate(x.d, { name: 'office-vm', tokenFile: '/tmp/t' });
		x.calls.length = 0;
		return x;
	}

	it('a missing rule is put back once (define), proven again, and only then is the VM started', async () => {
		const x = await created();
		const answers = [['port ACL deny 85.10.198.35/32 (both directions) is missing'], []];
		x.d.backend = () => ({ ...fakeBackend(x.calls, x.sent), verifyFence: async () => answers.shift() ?? [] });
		await runVmStart(x.d, 'office-vm', {});
		// A proven fence switches start-with-the-host back on (a failed fence test had switched it off).
		expect(x.calls).toEqual(['define', 'start', 'autostart:true']);
		expect(x.out.join('\n')).toContain('fence: repairing (port ACL deny 85.10.198.35/32');
	});

	it('what the repair cannot fix keeps the VM off', async () => {
		const x = await created();
		x.d.backend = () => ({
			...fakeBackend(x.calls, x.sent),
			verifyFence: async () => ['vSwitch EverWorks-VM is missing']
		});
		await expect(runVmStart(x.d, 'office-vm', {})).rejects.toMatchObject({ code: 'fence_missing' });
		expect(x.calls).not.toContain('start');
	});

	it('--subnet is refused off Windows, and when it differs from the subnet the VMs here already use', async () => {
		const linux = deps('ok');
		await expect(runVmCreate(linux.d, { name: 'vm-a', subnet: '192.168.251.0/24' })).rejects.toMatchObject({
			code: 'bad_name',
			message: expect.stringContaining('Windows (Hyper-V) only')
		});
		const x = await created();
		const s = (await x.store.get('office-vm')) as NonNullable<Awaited<ReturnType<typeof x.store.get>>>;
		s.network = { ...s.network, guestIp: '192.168.250.10', gateway: '192.168.250.1' };
		await x.store.put(s);
		x.d.platform = 'win32';
		await expect(runVmCreate(x.d, { name: 'second', subnet: '192.168.251.0/24' })).rejects.toMatchObject({
			code: 'bad_name',
			message: expect.stringContaining('use 192.168.250.0/24')
		});
	});
});

describe('vm claude-token (FL-21 T-09)', () => {
	const setupToken = `sk-ant-oat01-${'A'.repeat(48)}`;
	async function doneVm() {
		const x = withImage(deps('ok'));
		await runVmCreate(x.d, { name: 'office-vm', tokenFile: '/tmp/t' });
		x.sent.length = 0;
		x.out.length = 0;
		x.calls.length = 0;
		// From now on only the after-setup agent is on the serial line.
		x.d.connectSerial = async () => fakeGuest('agent', x.sent);
		return x;
	}

	it('sends the setup-token to the guest once the fence is proven, and never prints it', async () => {
		const x = await doneVm();
		x.d.readSecretFile = async () => setupToken;
		await runVmClaudeToken(x.d, 'office-vm', { tokenFile: '/tmp/c' });
		expect(x.sent).toEqual([`CLAUDE ${setupToken}`]);
		expect(x.out.join('\n')).toContain('Claude Code is signed in on office-vm');
		expect(x.out.join('\n')).not.toContain(setupToken);
	});

	it('a refusal or silence from the guest is an error that never carries the token', async () => {
		const x = await doneVm();
		x.d.readSecretFile = async () => setupToken;
		x.d.connectSerial = async () => {
			const g = fakeGuest('agent', x.sent);
			return { ...g, send: async (l: string) => void x.sent.push(l) }; // the guest never answers
		};
		const e = await runVmClaudeToken(x.d, 'office-vm', { tokenFile: '/tmp/c' }).catch((err: Error) => err);
		expect(e).toMatchObject({ code: 'guest_failed' });
		expect(String((e as Error).message)).not.toContain(setupToken);
	});

	it('a guest that echoes the token in its refusal never gets it into the error', async () => {
		const x = await doneVm();
		x.d.readSecretFile = async () => setupToken;
		x.d.connectSerial = async () => {
			const g = fakeGuest('agent', x.sent);
			let queued: string | null = null;
			return {
				...g,
				send: async (l: string) => {
					x.sent.push(l);
					queued = `CLAUDE-FAIL echo ${l.slice(7)} and sk-ant-oat99-${'Z'.repeat(44)}`;
				},
				waitFor: async (m: (l: string) => boolean) => (queued !== null && m(queued) ? queued : null)
			};
		};
		const e = await runVmClaudeToken(x.d, 'office-vm', { tokenFile: '/tmp/c' }).catch((err: Error) => err);
		expect(String((e as Error).message)).toContain(
			'the guest did not take the token: FAIL echo <token> and <token>'
		);
		expect(String((e as Error).message)).not.toContain('sk-ant-');
	});

	it('refuses what is not a setup-token before anything is sent', async () => {
		const x = await doneVm();
		x.d.readSecretFile = async () => 'not-a-token';
		await expect(runVmClaudeToken(x.d, 'office-vm', { tokenFile: '/tmp/c' })).rejects.toMatchObject({
			code: 'bad_name'
		});
		expect(x.sent).toEqual([]);
	});

	it('sends nothing while the fence is not intact', async () => {
		const x = await doneVm();
		x.d.readSecretFile = async () => setupToken;
		x.d.backend = () => ({
			...fakeBackend(x.calls, x.sent),
			verifyFence: async () => ['vSwitch EverWorks-VM is missing']
		});
		await expect(runVmClaudeToken(x.d, 'office-vm', { tokenFile: '/tmp/c' })).rejects.toMatchObject({
			code: 'fence_missing'
		});
		expect(x.sent).toEqual([]);
	});

	it('needs a finished VM, and a terminal or --token-file', async () => {
		const x = withImage(deps('ok'));
		await x.store.put({ ...(await bootedState()), step: 'booted' });
		await expect(runVmClaudeToken(x.d, 'office-vm', {})).rejects.toMatchObject({ code: 'guest_failed' });
		const y = await doneVm();
		delete y.d.readHidden;
		await expect(runVmClaudeToken(y.d, 'office-vm', {})).rejects.toMatchObject({
			message: expect.stringContaining('--token-file')
		});
	});
});

describe('vm wiring', () => {
	it('maps errors to exit codes (2 usage, 3 host, 1 other)', () => {
		expect(vmExitCode(new FencedVmError('bad_name', ''))).toBe(2);
		expect(vmExitCode(new FencedVmError('not_elevated', ''))).toBe(3);
		expect(vmExitCode(new FencedVmError('fence_failed', ''))).toBe(1);
	});

	it('registers the commands and has no --token option (a token never goes on a command line)', () => {
		const program = buildProgram({
			out: () => undefined,
			io: { version: '0.0.0', logger: { error: () => undefined } }
		} as unknown as CliDeps);
		const vm = program.commands.find((c) => c.name() === 'vm');
		expect(vm?.commands.map((c) => c.name()).sort()).toEqual([
			'claude-token',
			'create',
			'destroy',
			'doctor',
			'fence-test',
			'list',
			'start',
			'status',
			'stop'
		]);
		const create = vm?.commands.find((c) => c.name() === 'create');
		const flags = create?.options.map((o) => o.long) ?? [];
		expect(flags).toContain('--token-file');
		expect(flags).not.toContain('--token');
		// Neither does the Claude Code setup-token.
		const claude = vm?.commands.find((c) => c.name() === 'claude-token');
		const claudeFlags = claude?.options.map((o) => o.long) ?? [];
		expect(claudeFlags).toContain('--token-file');
		expect(claudeFlags).not.toContain('--token');
	});
});
