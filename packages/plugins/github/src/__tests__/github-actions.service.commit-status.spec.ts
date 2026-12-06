import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RequestError } from 'octokit';

// Same stub as the other suites here: the service imports libsodium for secret encryption, which this test never uses.
vi.mock('libsodium-wrappers', () => ({
	default: {
		ready: Promise.resolve(),
		from_base64: vi.fn(),
		crypto_box_seal: vi.fn(),
		to_base64: vi.fn()
	}
}));

import { GitHubActionsService } from '../github-actions.service.js';
import { GitHubPlugin } from '../github.plugin.js';

/**
 * The site rebuild reads the in-cluster build's commit status on a managed site's production branch
 * (`ci-builds/k8s-build.yml`, whose description names the data commit the image was built with) before it
 * redeploys the site. One context out of GitHub's combined status; nothing = `null`.
 */

const OWNER = 'ever-works';
const REPO = 'blog-website';
const TOKEN = 'token';
const CONTEXT = 'ci-builds/k8s-build.yml';

const requestError = (status: number) =>
	new RequestError(status === 404 ? 'Not Found' : 'Server Error', status, {
		request: { method: 'GET', url: 'https://api.github.com/x', headers: {} }
	});

describe('GitHubActionsService.getCommitStatus', () => {
	let svc: GitHubActionsService;
	let getCombinedStatusForRef: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		svc = new GitHubActionsService();
		getCombinedStatusForRef = vi.fn().mockResolvedValue({
			data: {
				state: 'success',
				statuses: [
					{ context: 'other', state: 'failure', description: 'x', updated_at: '2026-12-01T00:00:00Z' },
					{
						context: CONTEXT,
						state: 'success',
						description: 'built by blog-website-main-abc1234-9a111 (data 0123456789ab)',
						updated_at: '2026-12-01T01:00:00Z'
					}
				]
			}
		});
		const octokit = { rest: { repos: { getCombinedStatusForRef } } };
		vi.spyOn(svc as unknown as { createStatusOctokit: () => unknown }, 'createStatusOctokit').mockReturnValue(
			octokit
		);
	});

	it('answers the newest status of the context', async () => {
		await expect(svc.getCommitStatus(OWNER, REPO, 'main', CONTEXT, TOKEN)).resolves.toEqual({
			state: 'success',
			description: 'built by blog-website-main-abc1234-9a111 (data 0123456789ab)',
			updatedAt: '2026-12-01T01:00:00Z'
		});
		expect(getCombinedStatusForRef).toHaveBeenCalledWith({
			owner: OWNER,
			repo: REPO,
			ref: 'main',
			per_page: 100,
			request: { signal: expect.any(AbortSignal) }
		});
	});

	it('answers null when the commit has no status of that context', async () => {
		await expect(svc.getCommitStatus(OWNER, REPO, 'main', 'ci-builds/other.yml', TOKEN)).resolves.toBeNull();
	});

	it('answers null when the ref does not exist (404)', async () => {
		getCombinedStatusForRef.mockRejectedValue(requestError(404));

		await expect(svc.getCommitStatus(OWNER, REPO, 'main', CONTEXT, TOKEN)).resolves.toBeNull();
	});

	it('throws on any other failure (403: a token without commit-status read)', async () => {
		getCombinedStatusForRef.mockRejectedValue(requestError(403));

		await expect(svc.getCommitStatus(OWNER, REPO, 'main', CONTEXT, TOKEN)).rejects.toThrow();
	});
});

describe('GitHubActionsService status client', () => {
	it('never waits out a rate limit (no throttle, no retry): the 403 comes back at once', async () => {
		const client = (
			new GitHubActionsService() as unknown as {
				createStatusOctokit: (t: string) => { request: (route: string, params: object) => Promise<unknown> };
			}
		).createStatusOctokit(TOKEN);
		const fetch = vi.fn(
			async () =>
				new Response(JSON.stringify({ message: 'API rate limit exceeded for user ID 1.' }), {
					status: 403,
					headers: {
						'content-type': 'application/json',
						'x-ratelimit-remaining': '0',
						'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600)
					}
				})
		);
		const started = Date.now();

		await expect(
			client.request('GET /repos/{owner}/{repo}/commits/{ref}/status', {
				owner: OWNER,
				repo: REPO,
				ref: 'main',
				request: { fetch }
			})
		).rejects.toMatchObject({ status: 403 });
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(Date.now() - started).toBeLessThan(2000);
	});
});

describe('GitHubPlugin.getCommitStatus', () => {
	it('reads through the actions service with the configured API base URL', async () => {
		const plugin = new GitHubPlugin();
		const getCommitStatus = vi.fn().mockResolvedValue({ state: 'pending', description: null, updatedAt: null });
		Object.assign(plugin as unknown as Record<string, unknown>, {
			actionsService: { getCommitStatus },
			getSettings: vi.fn().mockResolvedValue({ apiBaseUrl: 'https://api.github.com' })
		});

		await expect(
			plugin.getCommitStatus({ owner: OWNER, repo: REPO, ref: 'main', context: CONTEXT }, TOKEN)
		).resolves.toEqual({ state: 'pending', description: null, updatedAt: null });
		expect(getCommitStatus).toHaveBeenCalledWith(OWNER, REPO, 'main', CONTEXT, TOKEN, 'https://api.github.com');
	});
});
