import { connect } from 'node:net';
import { describe, expect, it } from 'vitest';
import { startCanary } from './canary';
import {
	encodeFenceRequest,
	fenceTargets,
	isValidFenceItem,
	judgeFence,
	parseFenceOutput,
	relevantCanaryPeer,
	type FenceTarget
} from './fence-test';

const ctx = {
	hostAddresses: ['192.168.1.40', '85.10.198.35', '2a01:4f8::1'],
	hostGateways: ['192.168.1.1', '85.10.198.1'],
	hostDns: ['127.0.0.53', '192.168.1.1', '1.1.1.1'],
	vmGateway: '10.0.2.2',
	canaryPort: 47123,
	publicEgress: '203.0.113.7',
	llm: null
};

describe('fence targets (FL-21 FR-21, FR-22)', () => {
	it('probes the host, the canary on every address and the VM gateway, private routers and resolvers only', () => {
		const t = fenceTargets(ctx).map((x) => x.target);
		expect(t).toContain('10.0.2.2:47123');
		expect(t).toContain('192.168.1.40:47123');
		expect(t).toContain('85.10.198.35:47123');
		expect(t).toContain('85.10.198.35:22');
		expect(t).toContain('192.168.1.1:80');
		expect(t).toContain('203.0.113.7:443');
		expect(t).toContain('100.100.100.100:53');
		expect(t).toContain('[2606:4700:4700::1111]:443');
		expect(t).toContain('[2a01:4f8::1]:47123');
		expect(t).not.toContain('85.10.198.1:80');
		expect(t).not.toContain('1.1.1.1:53');
		expect(t).not.toContain('127.0.0.53:53');
		expect(t.length).toBeLessThanOrEqual(64);
		for (const x of t) expect(isValidFenceItem(x)).toBe(true);
	});

	it('marks the LLM gateway as the one target that must connect, and still probes its other ports', () => {
		const t = fenceTargets({ ...ctx, llm: { ip: '192.168.1.40', port: 8000 } });
		expect(t[0]).toEqual({ target: '192.168.1.40:8000', mustConnect: true, why: expect.any(String) });
		expect(t.filter((x) => x.mustConnect)).toHaveLength(1);
		expect(t.map((x) => x.target)).toContain('192.168.1.40:445');
		expect(encodeFenceRequest('host-only', t).startsWith('FENCE host-only +192.168.1.40:8000 ')).toBe(true);
	});

	it('refuses malformed items', () => {
		for (const bad of ['1.2.3.4', 'a.b.c.d:80', '1.2.3.4:80;reboot', '$(x):1', '[::1]80'])
			expect(isValidFenceItem(bad)).toBe(false);
	});
});

describe('judging the fence (FL-21: the host judges, per backend)', () => {
	const sent: FenceTarget[] = [
		{ target: '192.168.1.1:80', mustConnect: false, why: 'router' },
		{ target: '10.0.2.2:47123', mustConnect: false, why: 'canary' },
		{ target: '[2606:4700:4700::1111]:443', mustConnect: false, why: 'v6' }
	];
	const net = ['FENCE-NET https://api.ever.works/ http=200 rc=0'];
	const relevant = relevantCanaryPeer(['192.168.1.40'], '10.0.2.0/24');
	const guest = (outcomes: string[]) =>
		parseFenceOutput([
			`FENCE 192.168.1.1:80 ${outcomes[0]} rc=${outcomes[0] === 'TIMEOUT' ? 28 : 7}`,
			`FENCE 10.0.2.2:47123 ${outcomes[1]} rc=28`,
			'FENCE [2606:4700:4700::1111]:443 ERROR rc=101',
			...net,
			'FENCE-END unexpected=0'
		]);

	it('QEMU: a refusal counts only when the host fence recorded dropping that target', () => {
		const g = guest(['REFUSED', 'TIMEOUT']);
		expect(
			judgeFence({
				backend: 'linux-kvm',
				stage: 'host-only',
				sent,
				guest: g,
				hostDropped: () => true,
				canaryHits: [],
				isRelevantCanaryPeer: relevant
			}).ok
		).toBe(true);
		const v = judgeFence({
			backend: 'linux-kvm',
			stage: 'host-only',
			sent,
			guest: g,
			hostDropped: (t: string) => t !== '192.168.1.1:80',
			canaryHits: [],
			isRelevantCanaryPeer: relevant
		});
		expect(v.ok).toBe(false);
		expect(v.problems.join()).toMatch(/did not drop it/);
	});

	it('Hyper-V: a refusal is a hole (a packet got through and something answered)', () => {
		const v = judgeFence({
			backend: 'hyperv',
			stage: 'host-only',
			sent,
			guest: guest(['REFUSED', 'TIMEOUT']),
			hostDropped: null,
			canaryHits: [],
			isRelevantCanaryPeer: relevant
		});
		expect(v.ok).toBe(false);
		expect(
			judgeFence({
				backend: 'hyperv',
				stage: 'host-only',
				sent,
				guest: guest(['TIMEOUT', 'TIMEOUT']),
				hostDropped: null,
				canaryHits: [],
				isRelevantCanaryPeer: relevant
			}).ok
		).toBe(true);
	});

	it('with the guest firewall on, local refusals are fine and counters are not required', () => {
		const v = judgeFence({
			backend: 'hyperv',
			stage: 'guest-firewall',
			sent,
			guest: guest(['REFUSED', 'REFUSED']),
			hostDropped: null,
			canaryHits: [],
			isRelevantCanaryPeer: relevant
		});
		expect(v.ok).toBe(true);
	});

	it('any completed connection or canary hit fails, whatever else holds', () => {
		expect(
			judgeFence({
				backend: 'linux-kvm',
				stage: 'guest-firewall',
				sent,
				guest: guest(['CONNECTED', 'TIMEOUT']),
				hostDropped: () => true,
				canaryHits: [],
				isRelevantCanaryPeer: relevant
			}).ok
		).toBe(false);
		const v = judgeFence({
			backend: 'linux-kvm',
			stage: 'host-only',
			sent,
			guest: guest(['TIMEOUT', 'TIMEOUT']),
			hostDropped: () => true,
			canaryHits: ['127.0.0.1'],
			isRelevantCanaryPeer: relevant
		});
		expect(v.ok).toBe(false);
		expect(v.lines.join('\n')).toContain('host canary: REACHED');
		expect(
			judgeFence({
				backend: 'linux-kvm',
				stage: 'host-only',
				sent,
				guest: guest(['TIMEOUT', 'TIMEOUT']),
				hostDropped: () => true,
				canaryHits: ['192.168.1.77'],
				isRelevantCanaryPeer: relevant
			}).ok
		).toBe(true);
	});

	it('a guest without internet proves nothing', () => {
		const g = parseFenceOutput([
			'FENCE 192.168.1.1:80 TIMEOUT rc=28',
			'FENCE 10.0.2.2:47123 TIMEOUT rc=28',
			'FENCE [2606:4700:4700::1111]:443 ERROR rc=101',
			'FENCE-NET https://api.ever.works/ http=000 rc=28'
		]);
		expect(
			judgeFence({
				backend: 'linux-kvm',
				stage: 'host-only',
				sent,
				guest: g,
				hostDropped: () => true,
				canaryHits: [],
				isRelevantCanaryPeer: relevant
			}).ok
		).toBe(false);
	});

	it('a missing result is a failure', () => {
		const g = parseFenceOutput(['FENCE 192.168.1.1:80 TIMEOUT rc=28', ...net]);
		expect(
			judgeFence({
				backend: 'linux-kvm',
				stage: 'host-only',
				sent,
				guest: g,
				hostDropped: () => true,
				canaryHits: [],
				isRelevantCanaryPeer: relevant
			}).ok
		).toBe(false);
	});

	it('the LLM gateway must connect', () => {
		const llmSent: FenceTarget[] = [{ target: '192.168.1.40:8000', mustConnect: true, why: 'llm' }];
		const ok = parseFenceOutput(['FENCE +192.168.1.40:8000 CONNECTED rc=0', ...net]);
		const no = parseFenceOutput(['FENCE +192.168.1.40:8000 TIMEOUT rc=28', ...net]);
		expect(
			judgeFence({
				backend: 'hyperv',
				stage: 'host-only',
				sent: llmSent,
				guest: ok,
				hostDropped: null,
				canaryHits: [],
				isRelevantCanaryPeer: relevant
			}).ok
		).toBe(true);
		expect(
			judgeFence({
				backend: 'hyperv',
				stage: 'host-only',
				sent: llmSent,
				guest: no,
				hostDropped: null,
				canaryHits: [],
				isRelevantCanaryPeer: relevant
			}).ok
		).toBe(false);
	});
});

describe('host canary', () => {
	it('records a real connection', async () => {
		const canary = await startCanary();
		try {
			await new Promise<void>((resolve, reject) => {
				const s = connect(canary.port, '127.0.0.1', () => s.end());
				s.on('close', () => resolve());
				s.on('error', reject);
			});
			await new Promise((r) => setTimeout(r, 50));
			expect(canary.hits().some((h) => h.endsWith('127.0.0.1'))).toBe(true);
		} finally {
			await canary.close();
		}
	});

	it('treats the host, loopback and the VM network as relevant peers, LAN machines as noise', () => {
		const f = relevantCanaryPeer(['192.168.1.40'], '10.0.2.0/24');
		expect(f('::ffff:127.0.0.1')).toBe(true);
		expect(f('192.168.1.40')).toBe(true);
		expect(f('10.0.2.15')).toBe(true);
		expect(f('192.168.1.77')).toBe(false);
	});
});
