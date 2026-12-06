import { describe, expect, it } from 'vitest';
import {
	PROVISION_FAILURE_CAUSES,
	classifyProvisionFailure,
	describeProvisionFailureCause
} from './provision-failure-cause';

const withCode = (message: string, code: string): Error => Object.assign(new Error(message), { code });

describe('classifyProvisionFailure', () => {
	it.each([
		['ENOSPC code', withCode('write failed', 'ENOSPC'), 'disk-full'],
		['EDQUOT code', withCode('write failed', 'EDQUOT'), 'disk-full'],
		['git write error', new Error('fetch failed: fatal: write error: No space left on device'), 'disk-full'],
		['quota text', new Error('fetch failed: Disk quota exceeded'), 'disk-full'],
		['ECONNRESET code', withCode('socket hang up', 'ECONNRESET'), 'network'],
		['ENOTFOUND code', withCode('getaddrinfo ENOTFOUND github.com', 'ENOTFOUND'), 'network'],
		['ECONNREFUSED code', withCode('connect failed', 'ECONNREFUSED'), 'network'],
		[
			'dns text',
			new Error(
				"fetch of base ref 'main' failed: fatal: unable to access 'x': Could not resolve host: github.com"
			),
			'network'
		],
		[
			'hang up',
			new Error("fetch of base ref 'main' failed: fatal: the remote end hung up unexpectedly"),
			'network'
		],
		['tls text', new Error('fetch failed: error: SSL connect error'), 'network'],
		[
			'403 exit',
			new Error(
				"fetch of base ref 'main' failed: fatal: unable to access 'x': The requested URL returned error: 403"
			),
			'auth-refused'
		],
		[
			'no username',
			new Error(
				"fetch failed: fatal: could not read Username for 'https://github.com': terminal prompts disabled"
			),
			'auth-refused'
		],
		[
			'auth failed',
			new Error('fetch failed: remote: Invalid username or password. Authentication failed'),
			'auth-refused'
		],
		[
			'missing remote ref',
			new Error("fetch of base ref 'nope' failed: fatal: couldn't find remote ref refs/heads/nope"),
			'ref-not-found'
		],
		['ETIMEDOUT code', withCode('connect failed', 'ETIMEDOUT'), 'timeout'],
		[
			'TimeoutError name',
			Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError' }),
			'timeout'
		],
		['timed out text', new Error('fetch of base ref failed: Operation timed out after 600000ms'), 'timeout'],
		['connection timed out', new Error('fatal: unable to access: Connection timed out'), 'timeout'],
		['AbortError name', Object.assign(new Error('aborted'), { name: 'AbortError' }), 'cancelled'],
		[
			'index.lock',
			new Error(
				"fatal: Unable to create '/pool/repos/x/index.lock': File exists. Another git process seems to be running"
			),
			'repository-cache-corrupt'
		],
		['shallow.lock', new Error("Unable to create '/pool/x/shallow.lock': File exists"), 'repository-cache-corrupt'],
		['bad object', new Error('fatal: bad object 1234abcd'), 'repository-cache-corrupt'],
		['packfile corrupt', new Error('error: packfile /pool/x.pack is corrupt'), 'repository-cache-corrupt'],
		[
			'EACCES code',
			withCode("EACCES: permission denied, mkdir '/pool/repositories'", 'EACCES'),
			'permission-denied'
		],
		['EPERM code', withCode("EPERM: operation not permitted, open '/pool/x'", 'EPERM'), 'permission-denied'],
		['EROFS code', withCode("EROFS: read-only file system, open '/pool/x'", 'EROFS'), 'permission-denied'],
		[
			'EPERM on a held index.lock',
			withCode("EPERM: operation not permitted, rename '/pool/x/index.lock'", 'EPERM'),
			'repository-cache-corrupt'
		],
		[
			'EACCES in a cause chain',
			new Error('provision failed', { cause: withCode('mkdir', 'EACCES') }),
			'permission-denied'
		],
		[
			"Git's own permission text (no code) is a credential",
			new Error('git@github.com: Permission denied (publickey).'),
			'auth-refused'
		]
	])('%s -> %s', (_label, error, expected) => {
		expect(classifyProvisionFailure(error)).toBe(expected);
	});

	it('maps an aborted signal to cancelled whatever the error says', () => {
		expect(classifyProvisionFailure(new Error('No space left on device'), { aborted: true })).toBe('cancelled');
	});

	it('reads a cause chain', () => {
		const error = new Error('provision failed', { cause: withCode('write', 'ENOSPC') });
		expect(classifyProvisionFailure(error)).toBe('disk-full');
	});

	it('survives a cause cycle', () => {
		const a = new Error('a');
		const b = new Error('b', { cause: a });
		(a as { cause?: unknown }).cause = b;
		expect(classifyProvisionFailure(a)).toBe('unknown');
	});

	it.each([
		['plain error', new Error('something odd happened')],
		['string', 'boom'],
		['null', null],
		['undefined', undefined],
		['object', { message: 'x' }],
		['filesystem permission', new Error("unable to access '/pool/.git/config': Permission denied")]
	])('unknown: %s', (_label, error) => {
		expect(classifyProvisionFailure(error)).toBe('unknown');
	});

	it('reports a full disk before a refused write', () => {
		const error = new Error('write failed', { cause: withCode('mkdir', 'EACCES') });
		(error as { code?: string }).code = 'ENOSPC';
		expect(classifyProvisionFailure(error)).toBe('disk-full');
	});

	it('treats an otherwise unclassifiable failure with a withheld credential as auth-refused, and nothing else', () => {
		expect(classifyProvisionFailure(new Error('odd'), { fetchWithheld: true })).toBe('auth-refused');
		expect(classifyProvisionFailure(withCode('write', 'ENOSPC'), { fetchWithheld: true })).toBe('disk-full');
	});

	describe("the run's own identifiers never decide the cause", () => {
		const dns =
			"fatal: unable to access 'https://github.com/acme/timeout-tools.git/': Could not resolve host: github.com";
		it.each([
			[
				'a base ref named after a timeout',
				"fetch of base ref 'fix/timeout-retry' failed: fatal: Could not resolve host: github.com",
				['fix/timeout-retry'],
				'network'
			],
			[
				'a base ref with an auth word',
				"fetch of base ref 'feature/forbidden-words' failed: fatal: Could not resolve host: github.com",
				['feature/forbidden-words'],
				'network'
			],
			[
				'a repository URL with a timeout word',
				`fetch of base ref 'main' failed: ${dns}`,
				['https://github.com/acme/timeout-tools.git', 'acme/timeout-tools', 'main'],
				'network'
			],
			[
				'a task branch echoed by worktree add',
				"worktree add failed: Preparing worktree (new branch 'task/fix-corrupt-pack-index-1234')\nfatal: something odd",
				['task/fix-corrupt-pack-index-1234'],
				'unknown'
			]
		])('%s', (_label, message, knownValues, expected) => {
			expect(classifyProvisionFailure(new Error(message), { knownValues })).toBe(expected);
		});

		it('blanks whole tokens only, so a short ref cannot hide a real signal', () => {
			const timedOut = new Error("fetch of base ref 'time' failed: fatal: Connection timed out");
			expect(classifyProvisionFailure(timedOut, { knownValues: ['time'] })).toBe('timeout');
			const refMissing = new Error(
				"fetch of base ref 'nope' failed: fatal: couldn't find remote ref refs/heads/nope"
			);
			expect(classifyProvisionFailure(refMissing, { knownValues: ['nope'] })).toBe('ref-not-found');
		});
	});

	it('only ever returns a literal from the fixed vocabulary', () => {
		const token = 'ghs_secretTokenSentinel0123456789abcdef';
		for (const message of [`odd ${token}`, `fatal: bad object ${token}`, `403 ${token}`]) {
			const cause = classifyProvisionFailure(new Error(message));
			expect(PROVISION_FAILURE_CAUSES).toContain(cause);
			expect(describeProvisionFailureCause(cause)).not.toContain(token);
		}
	});
});
