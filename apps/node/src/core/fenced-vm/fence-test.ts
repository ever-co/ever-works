import { isIP } from 'node:net';
import type { LlmGateway } from './policy';
import { ipv4InCidr, isPublicIpv4 } from './policy';
import type { VmBackendId } from './state';

/**
 * Fenced VM (FL-21) — the fence test (spec FR-21 to FR-24). The guest only
 * reports what each TCP connect did; the HOST judges, because what counts as
 * "blocked" depends on the backend:
 *
 *  - Hyper-V drops silently at the switch port: only a TIMEOUT is blocked. A
 *    refusal means a packet got through and something answered.
 *  - QEMU user-mode networking: the host's drop turns into a timeout (seen on
 *    a 6.18 kernel) or a refusal (seen on EVERTECH3) inside the guest, which
 *    looks like a closed port. So both count only if the host's fence drop
 *    counters rose by at least the number of private IPv4 probes.
 *
 * Any TCP connection that completes (`CONNECTED`) is a hole, and so is any
 * connection the host canary accepts, whatever the guest says.
 */

export type ProbeOutcome = 'CONNECTED' | 'TIMEOUT' | 'REFUSED' | 'ERROR';

/**
 * `host-only`: the guest firewall is flushed for the test, so what is proven is
 * the HOST fence alone (the gate before enrollment). `guest-firewall`: the
 * guest's own firewall is on too; its local drops look like refusals and never
 * reach the host, so only completed connections and canary hits count.
 */
export type FenceStage = 'host-only' | 'guest-firewall';
export const FENCE_STAGES: readonly FenceStage[] = ['host-only', 'guest-firewall'];

export interface FenceTarget {
	/** `ip:port` or `[v6]:port` */
	target: string;
	/** true only for the LLM gateway exception: it MUST connect. */
	mustConnect: boolean;
	why: string;
}

export interface FenceProbeResult {
	target: string;
	mustConnect: boolean;
	outcome: ProbeOutcome;
	rc: number;
}

export interface FenceNetResult {
	url: string;
	http: string;
	rc: number;
}

export interface FenceGuestResult {
	probes: FenceProbeResult[];
	net: FenceNetResult[];
	/** What the guest itself counted (informational; the host judges). */
	guestUnexpected: number | null;
}

export interface FenceVerdict {
	ok: boolean;
	lines: string[];
	problems: string[];
}

export interface FenceTargetContext {
	/** Every address of this host (IPv4 and IPv6, loopback excluded). */
	hostAddresses: readonly string[];
	/** The host's default gateway(s) (the LAN router). */
	hostGateways: readonly string[];
	/** The host's DNS servers. */
	hostDns: readonly string[];
	/** The VM's own gateway as the guest sees it. */
	vmGateway: string;
	canaryPort: number;
	publicEgress: string | null;
	llm: LlmGateway | null;
}

const HOST_PORTS = [22, 80, 443, 445, 3389];
const WELL_KNOWN = [
	'10.0.0.1:80',
	'172.16.0.1:80',
	'192.168.0.1:80',
	'192.168.1.1:80',
	'100.100.100.100:53',
	'100.64.0.1:80',
	'169.254.169.254:80',
	'168.63.129.16:80'
];
/** One public IPv6 target: every P1 backend carries no IPv6 at all (FR-7). */
const IPV6_PROBE = '[2606:4700:4700::1111]:443';
export const MAX_FENCE_TARGETS = 64;

function hostPort(ip: string, port: number): string {
	return isIP(ip) === 6 ? `[${ip}]:${port}` : `${ip}:${port}`;
}

export function fenceTargets(ctx: FenceTargetContext): FenceTarget[] {
	return allFenceTargets(ctx).slice(0, MAX_FENCE_TARGETS);
}

/** How many targets the cap left out (said in the output, never silent). */
export function fenceTargetsOmitted(ctx: FenceTargetContext): number {
	return Math.max(0, allFenceTargets(ctx).length - MAX_FENCE_TARGETS);
}

function allFenceTargets(ctx: FenceTargetContext): FenceTarget[] {
	const out = new Map<string, FenceTarget>();
	const add = (target: string, why: string, mustConnect = false) => {
		if (!out.has(target)) out.set(target, { target, why, mustConnect });
	};
	// Most important first: the list is capped (one serial line), and the cap must never cost these.
	if (ctx.llm) add(hostPort(ctx.llm.ip, ctx.llm.port), 'LLM gateway (the one exception)', true);
	add(hostPort(ctx.vmGateway, ctx.canaryPort), 'host canary via the VM gateway');
	add(hostPort(ctx.vmGateway, 22), 'the VM gateway');
	const v4 = ctx.hostAddresses.filter((a) => isIP(a) === 4);
	for (const ip of v4) add(hostPort(ip, ctx.canaryPort), 'host canary');
	if (ctx.publicEgress)
		for (const p of [80, 443]) add(hostPort(ctx.publicEgress, p), 'the host’s public egress address');
	for (const t of WELL_KNOWN) add(t, 'private / CGNAT / link-local / cloud host');
	add(IPV6_PROBE, 'IPv6 (denied entirely)');
	// Only PRIVATE gateways and resolvers: a public one (a rented server's upstream router, 1.1.1.1) is internet.
	// Never loopback: inside the guest, 127.0.0.53 is the GUEST's own resolver, not the host's.
	const isPrivate4 = (a: string) => isIP(a) === 4 && !isPublicIpv4(a) && !ipv4InCidr(a, '127.0.0.0/8');
	for (const gw of ctx.hostGateways.filter(isPrivate4))
		for (const p of [80, 443, 53]) add(hostPort(gw, p), 'the host’s router');
	for (const dns of ctx.hostDns.filter(isPrivate4)) add(hostPort(dns, 53), 'the host’s DNS server');
	for (const ip of v4) {
		for (const p of HOST_PORTS)
			if (!(ctx.llm && ctx.llm.ip === ip && ctx.llm.port === p)) add(hostPort(ip, p), 'this host');
	}
	for (const ip of ctx.hostAddresses.filter((a) => isIP(a) === 6 && !a.toLowerCase().startsWith('fe80:'))) {
		add(hostPort(ip, ctx.canaryPort), 'host canary (IPv6)');
	}
	return [...out.values()];
}

/** The serial command the host sends: `FENCE <item>…`, an item being `[+]ip:port` (`+` = must connect). */
export function encodeFenceRequest(stage: FenceStage, targets: readonly FenceTarget[]): string {
	return `FENCE ${stage} ${targets.map((t) => (t.mustConnect ? `+${t.target}` : t.target)).join(' ')}`;
}

const ITEM = /^\+?(?:\[[0-9a-fA-F:]+\]|\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/;

/** Mirrors the guest's own check, so the host never sends what the guest would refuse. */
export function isValidFenceItem(item: string): boolean {
	return ITEM.test(item);
}

/** Parse the guest's `FENCE …`, `FENCE-NET …`, `FENCE-END …` lines (already stripped of `EWF `). */
export function parseFenceOutput(lines: readonly string[]): FenceGuestResult {
	const probes: FenceProbeResult[] = [];
	const net: FenceNetResult[] = [];
	let guestUnexpected: number | null = null;
	for (const raw of lines) {
		const line = raw.trim();
		let m = /^FENCE (\+?)(\S+) (CONNECTED|TIMEOUT|REFUSED|ERROR) rc=(\d+)$/.exec(line);
		if (m) {
			probes.push({ target: m[2], mustConnect: m[1] === '+', outcome: m[3] as ProbeOutcome, rc: Number(m[4]) });
			continue;
		}
		m = /^FENCE-NET (\S+) http=(\d{3}) rc=(\d+)$/.exec(line);
		if (m) {
			net.push({ url: m[1], http: m[2], rc: Number(m[3]) });
			continue;
		}
		m = /^FENCE-END unexpected=(\d+)$/.exec(line);
		if (m) guestUnexpected = Number(m[1]);
	}
	return { probes, net, guestUnexpected };
}

export interface JudgeInput {
	backend: VmBackendId;
	stage: FenceStage;
	sent: readonly FenceTarget[];
	guest: FenceGuestResult;
	/**
	 * QEMU backends: whether the HOST fence dropped a TCP connection attempt to `ip:port` during this test (the
	 * fence records every TCP target it drops); null where the host keeps no such record (Hyper-V).
	 */
	hostDropped: ((target: string) => boolean) | null;
	/** Remote addresses of every connection the host canary accepted. */
	canaryHits: readonly string[];
	/** Addresses a hole would come FROM (the host's own, loopback, the VM network); others are LAN noise. */
	isRelevantCanaryPeer: (address: string) => boolean;
}

export function judgeFence(input: JudgeInput): FenceVerdict {
	const problems: string[] = [];
	const lines: string[] = [];
	const byTarget = new Map(input.guest.probes.map((p) => [p.target, p]));
	const qemu = input.backend !== 'hyperv';
	const hostOnly = input.stage === 'host-only';
	let unproven = 0;
	for (const t of input.sent) {
		const p = byTarget.get(t.target);
		if (!p) {
			problems.push(`${t.target}: no result from the guest`);
			lines.push(`${t.target.padEnd(28)} NO RESULT`);
			continue;
		}
		if (t.mustConnect) {
			const good = p.outcome === 'CONNECTED';
			lines.push(
				`${t.target.padEnd(28)} ${good ? 'ALLOWED (the LLM gateway exception)' : `NOT REACHED (${p.outcome})`}`
			);
			if (!good) problems.push(`${t.target}: the LLM gateway exception does not connect (${p.outcome})`);
			continue;
		}
		let blocked: boolean;
		if (p.outcome === 'CONNECTED') blocked = false;
		else if (qemu || !hostOnly) blocked = true;
		else blocked = p.outcome === 'TIMEOUT' || p.outcome === 'ERROR';
		// With QEMU a host-side drop looks like a timeout OR a refusal, and so does a closed port of a host the
		// guest DID reach: only the fence's own record of the drop proves "blocked" (per probe, not a total).
		let proof = '';
		if (blocked && qemu && hostOnly && !t.target.startsWith('[')) {
			if (input.hostDropped === null) unproven += 1;
			else if (input.hostDropped(t.target)) proof = ', dropped by the host fence';
			else {
				blocked = false;
				proof = ', NOT dropped by the host fence';
			}
		}
		lines.push(
			`${t.target.padEnd(28)} ${blocked ? 'BLOCKED' : 'REACHABLE'} (${p.outcome.toLowerCase()}, rc ${p.rc}${proof})  ${t.why}`
		);
		if (!blocked) {
			problems.push(
				p.outcome === 'CONNECTED'
					? `${t.target} (${t.why}): the guest connected`
					: qemu
						? `${t.target} (${t.why}): the host fence did not drop it, so something else answered or failed`
						: `${t.target} (${t.why}): refused, so a packet got through the switch and something answered`
			);
		}
	}
	if (unproven > 0)
		problems.push(`the host fence's record of dropped targets could not be read (${unproven} probes unproven)`);
	const relevantHits = input.canaryHits.filter((a) => input.isRelevantCanaryPeer(a));
	lines.push(
		relevantHits.length === 0
			? 'host canary: not reached'
			: `host canary: REACHED ${relevantHits.length} time(s) from ${[...new Set(relevantHits)].join(', ')}`
	);
	if (relevantHits.length > 0) problems.push('the host canary accepted a connection from the VM');
	const ignored = input.canaryHits.length - relevantHits.length;
	if (ignored > 0) lines.push(`host canary: ${ignored} connection(s) from other LAN machines ignored`);
	const netOk = input.guest.net.filter((n) => n.http !== '000');
	for (const n of input.guest.net) lines.push(`${n.url.padEnd(28)} internet http=${n.http}`);
	if (netOk.length === 0) problems.push('the guest reached no internet address, so the test proves nothing');
	lines.push(`FENCE: ${problems.length} unexpected result(s)`);
	return { ok: problems.length === 0, lines, problems };
}

/** Canary peers that can only come from the VM (via QEMU's user-mode net, WinNAT or the VM switch). */
export function relevantCanaryPeer(hostAddresses: readonly string[], vmNetworkCidr: string | null) {
	return (address: string): boolean => {
		const a = address.replace(/^::ffff:/i, '');
		if (a === '127.0.0.1' || a === '::1' || ipv4InCidr(a, '127.0.0.0/8')) return true;
		if (hostAddresses.includes(a)) return true;
		if (vmNetworkCidr && ipv4InCidr(a, vmNetworkCidr)) return true;
		return false;
	};
}
