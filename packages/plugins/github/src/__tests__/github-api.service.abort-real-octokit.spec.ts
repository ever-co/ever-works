import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { GitHubApiService } from '../github-api.service.js';

/**
 * Against the REAL `octokit` client (no mock) and a local server that never
 * answers: a caller that aborts with an `AbortError`-named reason gets the
 * request cancelled at once, and `plugin-retry` does not retry it.
 *
 * Why the name matters: `@octokit/request` rethrows only `name === 'AbortError'`
 * as is. Any other abort reason (a plain `Error`) comes back as a
 * `RequestError` 500, which `plugin-retry` retries three times (1 s / 4 s /
 * 9 s) — a cancelled ownership check would then still hold its rate-limiter
 * slot for ~14 s. The Work ownership check aborts with
 * `new DOMException(message, 'AbortError')` for exactly this reason.
 *
 * "At once" is checked by counting attempts, not by timing them: every attempt
 * (the first and each retry) goes through `globalThis.fetch`, and
 * `plugin-retry` settles the call only after its last retry. So a call that
 * settles after ONE fetch was never queued for a back-off, and a retry shows up
 * as a second fetch before the call settles. A wall-clock bound here (settled
 * in < 500 ms) failed on a loaded CI runner (3.4 s) with no retry at all.
 */
describe('a cancelled GitHub read stops at once (real Octokit)', () => {
	let server: Server;
	let baseUrl = '';
	let requests = 0;
	let firstRequest: () => void = () => undefined;

	beforeAll(async () => {
		server = createServer(() => {
			requests += 1;
			firstRequest();
			// Never answer.
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	it('aborting with an AbortError settles after one attempt, without a retry', async () => {
		// Counts every attempt Octokit makes; each one still goes to the real fetch.
		const realFetch = globalThis.fetch;
		let attempts = 0;
		let markRetried: () => void = () => undefined;
		const retried = new Promise<'retried'>((resolve) => {
			markRetried = () => resolve('retried');
		});
		vi.spyOn(globalThis, 'fetch').mockImplementation((...args: Parameters<typeof fetch>) => {
			attempts += 1;
			if (attempts > 1) markRetried();
			return realFetch(...args);
		});
		const controller = new AbortController();
		const arrived = new Promise<void>((resolve) => {
			firstRequest = resolve;
		});

		const call = new GitHubApiService()
			.getRepository('acme', 'app', 'tok', baseUrl, { signal: controller.signal })
			.then(
				() => 'resolved' as const,
				(error: unknown) => error
			);

		// Abort once the request is really in flight at the server.
		await arrived;
		controller.abort(new DOMException('gave up', 'AbortError'));
		// Whichever comes first: the call settling, or Octokit trying again.
		const outcome = await Promise.race([call, retried]);

		expect(outcome).not.toBe('retried');
		expect(outcome).not.toBe('resolved');
		expect((outcome as Error).name).toBe('AbortError');
		// One attempt in all: plugin-retry scheduled no retry.
		expect(attempts).toBe(1);
		// The server saw the one request. This alone would not catch a retry: a
		// retry reuses the already-aborted signal, so its fetch fails before it
		// reaches the server. `attempts` above is the guard.
		expect(requests).toBe(1);
	}, 10_000);
});
