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

/**
 * The deploy service deletes a website repository's secret or variable when what it held no longer applies, so the
 * delete must be idempotent: one that is already gone is not an error.
 */

const OWNER = 'ever-works';
const REPO = 'awesome-crm-website';
const TOKEN = 'token';

const requestError = (status: number) =>
	new RequestError(status === 404 ? 'Not Found' : 'Server Error', status, {
		request: { method: 'DELETE', url: 'https://api.github.com/x', headers: {} }
	});

describe('GitHubActionsService.deleteActionSecret', () => {
	let svc: GitHubActionsService;
	let deleteRepoSecret: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		svc = new GitHubActionsService();
		deleteRepoSecret = vi.fn().mockResolvedValue({ status: 204 });
		const octokit = { rest: { actions: { deleteRepoSecret } } };
		vi.spyOn(svc as unknown as { createOctokit: () => unknown }, 'createOctokit').mockReturnValue(octokit);
	});

	it('deletes the secret and answers true', async () => {
		await expect(
			svc.deleteActionSecret({ key: 'K8S_KUBE_CONTEXT', owner: OWNER, repo: REPO }, TOKEN)
		).resolves.toBe(true);
		expect(deleteRepoSecret).toHaveBeenCalledWith({ owner: OWNER, repo: REPO, secret_name: 'K8S_KUBE_CONTEXT' });
	});

	it('answers false when the repository has no such secret (404)', async () => {
		deleteRepoSecret.mockRejectedValueOnce(requestError(404));
		await expect(
			svc.deleteActionSecret({ key: 'K8S_KUBE_CONTEXT', owner: OWNER, repo: REPO }, TOKEN)
		).resolves.toBe(false);
	});

	it('throws any other failure', async () => {
		deleteRepoSecret.mockRejectedValueOnce(requestError(500));
		await expect(
			svc.deleteActionSecret({ key: 'K8S_KUBE_CONTEXT', owner: OWNER, repo: REPO }, TOKEN)
		).rejects.toMatchObject({ status: 500 });
	});

	it('refuses a name GitHub would reject, before calling the API', async () => {
		for (const key of ['lower_case', 'GITHUB_TOKEN', '1STARTS_WITH_DIGIT', '']) {
			await expect(svc.deleteActionSecret({ key, owner: OWNER, repo: REPO }, TOKEN)).rejects.toThrow(
				/Invalid secret name/
			);
		}
		expect(deleteRepoSecret).not.toHaveBeenCalled();
	});
});

describe('GitHubActionsService.deleteActionVariable', () => {
	let svc: GitHubActionsService;
	let deleteRepoVariable: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		svc = new GitHubActionsService();
		deleteRepoVariable = vi.fn().mockResolvedValue({ status: 204 });
		const octokit = { rest: { actions: { deleteRepoVariable } } };
		vi.spyOn(svc as unknown as { createOctokit: () => unknown }, 'createOctokit').mockReturnValue(octokit);
	});

	it('deletes the variable and answers true', async () => {
		await expect(svc.deleteActionVariable({ key: 'SITE_URL', owner: OWNER, repo: REPO }, TOKEN)).resolves.toBe(
			true
		);
		expect(deleteRepoVariable).toHaveBeenCalledWith({ owner: OWNER, repo: REPO, name: 'SITE_URL' });
	});

	it('answers false when the repository has no such variable (404)', async () => {
		deleteRepoVariable.mockRejectedValueOnce(requestError(404));
		await expect(svc.deleteActionVariable({ key: 'SITE_URL', owner: OWNER, repo: REPO }, TOKEN)).resolves.toBe(
			false
		);
	});

	it('throws any other failure', async () => {
		deleteRepoVariable.mockRejectedValueOnce(requestError(500));
		await expect(
			svc.deleteActionVariable({ key: 'SITE_URL', owner: OWNER, repo: REPO }, TOKEN)
		).rejects.toMatchObject({ status: 500 });
	});

	it('refuses a name GitHub would reject, before calling the API', async () => {
		for (const key of ['site_url', 'GITHUB_SITE_URL', '']) {
			await expect(svc.deleteActionVariable({ key, owner: OWNER, repo: REPO }, TOKEN)).rejects.toThrow(
				/Invalid variable name/
			);
		}
		expect(deleteRepoVariable).not.toHaveBeenCalled();
	});
});
