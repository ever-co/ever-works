import { isIP } from 'node:net';

/**
 * Fenced VM (FL-21) — the network policy every backend enforces, and the
 * small validators the `vm` commands share. Pure: no IO.
 *
 * The guest may reach the public internet only. Everything below is denied by
 * the HOST (spec FR-6, FR-7), so nothing inside the guest can undo it.
 */

/** Spec FR-7, IPv4: private, CGNAT/Tailscale, loopback, link-local, benchmark, multicast/reserved, Azure host. */
export const FENCED_VM_DENY_V4: readonly string[] = Object.freeze([
	'0.0.0.0/8',
	'10.0.0.0/8',
	'100.64.0.0/10',
	'127.0.0.0/8',
	'169.254.0.0/16',
	'172.16.0.0/12',
	'192.0.0.0/24',
	'192.168.0.0/16',
	'198.18.0.0/15',
	'224.0.0.0/3',
	'168.63.129.16/32'
]);

/** Spec FR-7, IPv6 (backends that carry no IPv6 deny `::/0` on top of these). */
export const FENCED_VM_DENY_V6: readonly string[] = Object.freeze([
	'::/127',
	'::ffff:0:0/96',
	'64:ff9b::/96',
	'64:ff9b:1::/48',
	'2002::/16',
	'fc00::/7',
	'fe80::/10',
	'ff00::/8'
]);

/** Spec FR-9: public resolvers the guest uses (a private one would be fenced). */
export const DEFAULT_GUEST_DNS: readonly string[] = Object.freeze(['1.1.1.1', '9.9.9.9']);

export const DEFAULT_VM_CPUS = 2;
export const DEFAULT_VM_MEMORY_MB = 4096;
export const DEFAULT_VM_DISK_GB = 20;

export type FencedVmErrorCode =
	| 'bad_name'
	| 'bad_size'
	| 'bad_llm_gateway'
	| 'llm_gateway_not_own'
	| 'bad_dns'
	| 'not_elevated'
	| 'unsupported_host'
	| 'missing_tool'
	| 'backend_unavailable'
	| 'vm_exists'
	| 'vm_missing'
	| 'fence_failed'
	| 'fence_missing'
	| 'image_checksum'
	| 'image_unavailable'
	| 'no_public_egress'
	| 'command_failed'
	| 'secret_in_state'
	| 'serial'
	| 'enroll_failed'
	| 'guest_failed'
	| 'confirmation_required'
	| 'unsafe_root';

export class FencedVmError extends Error {
	readonly code: FencedVmErrorCode;

	constructor(code: FencedVmErrorCode, message: string) {
		super(message);
		this.name = 'FencedVmError';
		this.code = code;
	}
}

// ─── IPv4 helpers ────────────────────────────────────────────────────────────

/** Dotted quad → unsigned 32-bit number, or null when `ip` is not a plain IPv4 address. */
export function ipv4ToNumber(ip: string): number | null {
	if (isIP(ip) !== 4) return null;
	const parts = ip.split('.').map((p) => Number(p));
	if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
	return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

export function numberToIpv4(n: number): string {
	return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

/** `a.b.c.d/len` → inclusive numeric range; throws on a malformed CIDR (a constant typo must not pass silently). */
export function ipv4CidrRange(cidr: string): { first: number; last: number } {
	const [addr, lenText] = cidr.split('/');
	const base = ipv4ToNumber(addr);
	const len = lenText === undefined ? 32 : Number(lenText);
	if (base === null || !Number.isInteger(len) || len < 0 || len > 32) {
		throw new FencedVmError('bad_llm_gateway', `not an IPv4 CIDR: ${cidr}`);
	}
	const mask = len === 0 ? 0 : (0xffffffff << (32 - len)) >>> 0;
	const first = (base & mask) >>> 0;
	const last = (first | (~mask >>> 0)) >>> 0;
	return { first, last };
}

export function ipv4InCidr(ip: string, cidr: string): boolean {
	const n = ipv4ToNumber(ip);
	if (n === null) return false;
	const { first, last } = ipv4CidrRange(cidr);
	return n >= first && n <= last;
}

/** True only for an IPv4 address outside every FR-7 range: the guest may reach it. */
export function isPublicIpv4(ip: string): boolean {
	if (ipv4ToNumber(ip) === null) return false;
	return !FENCED_VM_DENY_V4.some((cidr) => ipv4InCidr(ip, cidr));
}

/** True when `ip` is inside one of the RFC 1918 private ranges (a Hyper-V NAT subnet must be). */
export function isRfc1918(ip: string): boolean {
	return ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'].some((cidr) => ipv4InCidr(ip, cidr));
}

// ─── The one exception: the host's own LLM gateway ──────────────────────────

export interface LlmGateway {
	ip: string;
	port: number;
}

/**
 * Spec FR-8: `<IPv4>:<port>` of a gateway that runs on THIS host. Any other
 * address (another LAN machine, a restricted GPU box) is refused before the
 * host is changed at all.
 */
export function parseLlmGateway(value: string, hostAddresses: readonly string[]): LlmGateway {
	const m = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(value.trim());
	if (!m) {
		throw new FencedVmError(
			'bad_llm_gateway',
			`--host-llm-gateway must be <IPv4>:<port> of this computer, e.g. 192.168.1.69:8000 (got "${value}")`
		);
	}
	const ip = m[1];
	const port = Number(m[2]);
	if (ipv4ToNumber(ip) === null) throw new FencedVmError('bad_llm_gateway', `not an IPv4 address: ${ip}`);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new FencedVmError('bad_llm_gateway', `bad TCP port in --host-llm-gateway: ${m[2]}`);
	}
	if (ipv4InCidr(ip, '127.0.0.0/8') || ip === '0.0.0.0') {
		throw new FencedVmError(
			'bad_llm_gateway',
			'use an address of a network interface of this computer, not loopback'
		);
	}
	if (!hostAddresses.includes(ip)) {
		throw new FencedVmError(
			'llm_gateway_not_own',
			`--host-llm-gateway ${ip} is not an address of this computer (${hostAddresses.join(', ') || 'none found'}): ` +
				'the exception is only for this computer’s own model server'
		);
	}
	return { ip, port };
}

// ─── Names, sizes, DNS ──────────────────────────────────────────────────────

const VM_NAME = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;

export function assertVmName(name: string): void {
	if (!VM_NAME.test(name) || name.includes('--')) {
		throw new FencedVmError(
			'bad_name',
			`bad VM name "${name}": 3-32 characters, lowercase letters, digits and single dashes, starting and ending with a letter or digit`
		);
	}
}

/** The node name the guest enrolls with (the platform's own rule is looser; keep it shell- and DNS-safe). */
export function assertNodeName(name: string): void {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,62}$/.test(name)) {
		throw new FencedVmError('bad_name', `bad node name "${name}": 2-63 letters, digits, dots, dashes, underscores`);
	}
}

/** `<hostname>-vm`, lowercased and cut to a valid VM name. */
export function defaultVmName(hostname: string): string {
	const base = hostname
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, '-')
		.replace(/-+/g, '-')
		.replace(/^-|-$/g, '')
		.slice(0, 29);
	const name = `${base || 'ever-works'}-vm`;
	assertVmName(name);
	return name;
}

export interface VmSize {
	cpus: number;
	memoryMb: number;
	diskGb: number;
}

function intOption(value: string | undefined, fallback: number, min: number, max: number, flag: string): number {
	if (value === undefined) return fallback;
	if (!/^\d+$/.test(value.trim()))
		throw new FencedVmError('bad_size', `${flag} must be a whole number (got "${value}")`);
	const n = Number(value.trim());
	if (n < min || n > max) throw new FencedVmError('bad_size', `${flag} must be between ${min} and ${max} (got ${n})`);
	return n;
}

export function parseVmSize(opts: { cpus?: string; memory?: string; disk?: string }): VmSize {
	return {
		cpus: intOption(opts.cpus, DEFAULT_VM_CPUS, 1, 64, '--cpus'),
		memoryMb: intOption(opts.memory, DEFAULT_VM_MEMORY_MB, 1024, 262_144, '--memory (MB)'),
		diskGb: intOption(opts.disk, DEFAULT_VM_DISK_GB, 10, 2048, '--disk (GB)')
	};
}

/** `--dns a,b`: public IPv4 resolvers only (FR-9); a private one would be fenced anyway. */
export function parseGuestDns(value: string | undefined): string[] {
	if (value === undefined) return [...DEFAULT_GUEST_DNS];
	const list = value
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
	if (list.length === 0 || list.length > 3) throw new FencedVmError('bad_dns', '--dns takes 1 to 3 IPv4 addresses');
	for (const ip of list) {
		if (!isPublicIpv4(ip)) {
			throw new FencedVmError(
				'bad_dns',
				`--dns ${ip} is not a public IPv4 address (the guest cannot reach private ones)`
			);
		}
	}
	return list;
}
