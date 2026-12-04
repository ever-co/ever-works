import { describe, expect, it } from 'vitest';
import {
	assertNodeName,
	assertVmName,
	defaultVmName,
	FENCED_VM_DENY_V4,
	FENCED_VM_DENY_V6,
	FencedVmError,
	ipv4CidrRange,
	isPublicIpv4,
	isRfc1918,
	parseGuestDns,
	parseLlmGateway,
	parseVmSize
} from './policy';
import { isIP } from 'node:net';

describe('fenced VM policy (FL-21 FR-7)', () => {
	it.each([
		'0.0.0.1',
		'10.0.0.1',
		'10.255.255.255',
		'100.64.0.1',
		'100.127.255.255',
		'100.100.100.100',
		'127.0.0.1',
		'169.254.169.254',
		'172.16.0.1',
		'172.31.255.255',
		'192.0.0.8',
		'192.168.1.1',
		'198.18.0.1',
		'198.19.255.255',
		'224.0.0.1',
		'239.255.255.250',
		'255.255.255.255',
		'168.63.129.16'
	])('denies %s', (ip) => {
		expect(isPublicIpv4(ip)).toBe(false);
	});

	it.each([
		'1.1.1.1',
		'8.8.8.8',
		'9.9.9.9',
		'100.63.255.255',
		'100.128.0.0',
		'172.15.255.255',
		'172.32.0.0',
		'198.17.255.255',
		'198.20.0.0',
		'223.255.255.255',
		'168.63.129.17'
	])('allows the public address %s', (ip) => {
		expect(isPublicIpv4(ip)).toBe(true);
	});

	it('rejects what is not an IPv4 address', () => {
		expect(isPublicIpv4('example.com')).toBe(false);
		expect(isPublicIpv4('2606:4700::1111')).toBe(false);
		expect(isPublicIpv4('1.1.1')).toBe(false);
	});

	it('has only well-formed CIDRs', () => {
		for (const c of FENCED_VM_DENY_V4) expect(() => ipv4CidrRange(c)).not.toThrow();
		for (const c of FENCED_VM_DENY_V6) {
			const [addr, len] = c.split('/');
			expect(isIP(addr)).toBe(6);
			expect(Number(len)).toBeGreaterThanOrEqual(0);
			expect(Number(len)).toBeLessThanOrEqual(128);
		}
	});

	it('knows RFC 1918', () => {
		expect(isRfc1918('192.168.250.1')).toBe(true);
		expect(isRfc1918('100.64.0.1')).toBe(false);
	});
});

describe('the LLM gateway exception (FR-8)', () => {
	const own = ['192.168.1.69', '85.10.198.35'];

	it('accepts an address of this host', () => {
		expect(parseLlmGateway('192.168.1.69:8000', own)).toEqual({ ip: '192.168.1.69', port: 8000 });
	});

	it('refuses another machine, even a private one', () => {
		expect(() => parseLlmGateway('192.168.1.71:8000', own)).toThrow(/not an address of this computer/);
		try {
			parseLlmGateway('192.168.1.71:8000', own);
		} catch (e) {
			expect((e as FencedVmError).code).toBe('llm_gateway_not_own');
		}
	});

	it.each([
		'192.168.1.69',
		'192.168.1.69:0',
		'192.168.1.69:70000',
		'host:8000',
		'[::1]:8000',
		'127.0.0.1:8000',
		'999.1.1.1:80'
	])('refuses %s', (v) => {
		expect(() => parseLlmGateway(v, [...own, '127.0.0.1'])).toThrow(FencedVmError);
	});
});

describe('names, sizes, DNS', () => {
	it('validates VM names', () => {
		expect(() => assertVmName('office-vm')).not.toThrow();
		for (const bad of ['a', 'Office', '-vm', 'vm-', 'a--b', 'x'.repeat(33), 'vm_1', 'vm.1']) {
			expect(() => assertVmName(bad)).toThrow(FencedVmError);
		}
	});

	it('derives a default name from the hostname', () => {
		expect(defaultVmName('EVERDESK4')).toBe('everdesk4-vm');
		expect(defaultVmName('my_host.example.com')).toBe('my-host-example-com-vm');
		expect(defaultVmName('---')).toBe('ever-works-vm');
	});

	it('validates node names', () => {
		expect(() => assertNodeName('everdesk4-fl21')).not.toThrow();
		expect(() => assertNodeName('bad name')).toThrow(FencedVmError);
	});

	it('parses sizes with defaults and bounds', () => {
		expect(parseVmSize({})).toEqual({ cpus: 2, memoryMb: 4096, diskGb: 20 });
		expect(parseVmSize({ cpus: '4', memory: '8192', disk: '40' })).toEqual({ cpus: 4, memoryMb: 8192, diskGb: 40 });
		for (const bad of [{ cpus: '0' }, { cpus: '1.5' }, { memory: '512' }, { disk: '5' }, { disk: 'ten' }]) {
			expect(() => parseVmSize(bad)).toThrow(FencedVmError);
		}
	});

	it('takes public resolvers only', () => {
		expect(parseGuestDns(undefined)).toEqual(['1.1.1.1', '9.9.9.9']);
		expect(parseGuestDns('8.8.8.8')).toEqual(['8.8.8.8']);
		expect(() => parseGuestDns('192.168.1.1')).toThrow(/not a public/);
		expect(() => parseGuestDns('')).toThrow(FencedVmError);
	});
});
