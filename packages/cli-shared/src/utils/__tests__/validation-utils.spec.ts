import { describe, it, expect } from 'vitest';
import {
	validateUrl,
	validateEmail,
	validateGitUsername,
	validateApiKey,
	validateModelName
} from '../validation-utils.js';

describe('validateUrl', () => {
	it('accepts well-formed http and https URLs', () => {
		expect(validateUrl('https://example.com')).toEqual({ isValid: true });
		expect(validateUrl('http://example.com/path?query=1')).toEqual({ isValid: true });
	});

	it('rejects invalid URLs with a helpful message', () => {
		const r = validateUrl('not-a-url');
		expect(r.isValid).toBe(false);
		expect(r.error).toMatch(/valid URL/);
	});

	it('rejects empty string', () => {
		expect(validateUrl('').isValid).toBe(false);
	});
});

describe('validateEmail', () => {
	it('accepts a typical email address', () => {
		expect(validateEmail('alice@example.com')).toEqual({ isValid: true });
	});

	it('rejects strings without @ or domain', () => {
		expect(validateEmail('alice').isValid).toBe(false);
		expect(validateEmail('alice@example').isValid).toBe(false);
		expect(validateEmail('@example.com').isValid).toBe(false);
	});

	it('accepts subdomains and dotted local parts, refuses empty domain labels', () => {
		expect(validateEmail('first.last@mail.example.co.uk').isValid).toBe(true);
		expect(validateEmail('alice@example..com').isValid).toBe(false);
		expect(validateEmail('alice@example.com.').isValid).toBe(false);
		expect(validateEmail('alice@.example.com').isValid).toBe(false);
	});

	/** CPU time of `run` on this thread, in ms: best of up to three (as `packages/agent/test/cpu-time.ts`). */
	function cpuMs(run: () => unknown, ceilingMs: number): number {
		let best = Number.POSITIVE_INFINITY;
		for (let attempt = 0; attempt < 3; attempt += 1) {
			const before = process.threadCpuUsage();
			run();
			const used = process.threadCpuUsage(before);
			best = Math.min(best, (used.user + used.system) / 1000);
			if (best < ceilingMs || best >= 4 * ceilingMs) break;
		}
		return best;
	}

	it('stays linear on a long run of dots (CodeQL js/polynomial-redos)', () => {
		const emails = [
			// Correctness, not speed: the old pattern ACCEPTED an all-dots domain.
			`a@${'.'.repeat(50_000)}`,
			// Speed: the old pattern takes seconds here (about 6 s of CPU at 75,000; at 25,000 it
			// stayed under the ceiling, so the case could not catch it).
			`a@${'a.'.repeat(75_000)}@`
		];
		let valid: boolean[] = [];
		const ceilingMs = 1_000;
		const check = () => (valid = emails.map((email) => validateEmail(email).isValid));
		expect(cpuMs(check, ceilingMs)).toBeLessThan(ceilingMs);
		expect(valid).toEqual([false, false]);
	});
});

describe('validateGitUsername', () => {
	it('accepts a typical username', () => {
		expect(validateGitUsername('alice')).toEqual({ isValid: true });
		expect(validateGitUsername('alice-bob')).toEqual({ isValid: true });
	});

	it('rejects empty and overlong usernames', () => {
		expect(validateGitUsername('').isValid).toBe(false);
		expect(validateGitUsername('a'.repeat(40)).isValid).toBe(false);
	});

	it('rejects usernames starting/ending with a hyphen', () => {
		expect(validateGitUsername('-alice').isValid).toBe(false);
		expect(validateGitUsername('alice-').isValid).toBe(false);
	});
});

describe('validateApiKey', () => {
	it('accepts a key with reasonable length', () => {
		expect(validateApiKey('a'.repeat(32))).toEqual({ isValid: true });
	});

	it('rejects too-short keys', () => {
		expect(validateApiKey('short').isValid).toBe(false);
	});

	it('rejects too-long keys', () => {
		expect(validateApiKey('a'.repeat(201)).isValid).toBe(false);
	});
});

describe('validateModelName', () => {
	it('accepts typical AI provider model names', () => {
		expect(validateModelName('gpt-4')).toEqual({ isValid: true });
		expect(validateModelName('claude-3-opus')).toEqual({ isValid: true });
		expect(validateModelName('provider/model-name')).toEqual({ isValid: true });
		expect(validateModelName('claude.3.5_sonnet')).toEqual({ isValid: true });
	});

	it('rejects too short and too long names', () => {
		expect(validateModelName('a').isValid).toBe(false);
		expect(validateModelName('a'.repeat(101)).isValid).toBe(false);
	});

	it('rejects names with disallowed characters', () => {
		expect(validateModelName('foo bar').isValid).toBe(false);
		expect(validateModelName('foo!bar').isValid).toBe(false);
	});
});
