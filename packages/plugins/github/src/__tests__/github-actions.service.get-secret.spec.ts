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
 * The deploy service reads when a registry secret was last set (`updated_at`) before it deletes one, so a value
 * set by hand after the platform wrote it is kept. A missing secret is `null`, not an error.
 */

const OWNER = 'ever-works';
const REPO = 'awesome-crm-website';
const TOKEN = 'token';

const requestError = (status: number) =>
	new RequestError(status === 404 ? 'Not Found' : 'Server Error', status, {
		request: { method: 'GET', url: 'https://api.github.com/x', headers: {} }
	});

describe('GitHubActionsService.getActionSecret', () => {
	let svc: GitHubActionsService;
	let getRepoSecret: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		svc = new GitHubActionsService();
		getRepoSecret = vi.fn().mockResolvedValue({
			data: { name: 'REGISTRY_PASSWORD', created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-30T10:00:00Z' }
		});
		const octokit = { rest: { actions: { getRepoSecret } } };
		vi.spyOn(svc as unknown as { createOctokit: () => unknown }, 'createOctokit').mockReturnValue(octokit);
	});

	it('answers the secret metadata', async () => {
		await expect(svc.getActionSecret(OWNER, REPO, 'REGISTRY_PASSWORD', TOKEN)).resolves.toMatchObject({
			updated_at: '2026-11-30T10:00:00Z'
		});
		expect(getRepoSecret).toHaveBeenCalledWith({ owner: OWNER, repo: REPO, secret_name: 'REGISTRY_PASSWORD' });
	});

	it('answers null when the repository has no such secret (404)', async () => {
		getRepoSecret.mockRejectedValue(requestError(404));

		await expect(svc.getActionSecret(OWNER, REPO, 'REGISTRY_PASSWORD', TOKEN)).resolves.toBeNull();
	});

	it('throws on any other failure', async () => {
		getRepoSecret.mockRejectedValue(requestError(502));

		await expect(svc.getActionSecret(OWNER, REPO, 'REGISTRY_PASSWORD', TOKEN)).rejects.toThrow();
	});
});

describe('GitHubPlugin.getActionSecretUpdatedAt', () => {
	const pluginWith = (secret: unknown) => {
		const plugin = new GitHubPlugin();
		const getActionSecret = vi.fn().mockResolvedValue(secret);
		Object.assign(plugin as unknown as Record<string, unknown>, {
			actionsService: { getActionSecret },
			getSettings: vi.fn().mockResolvedValue({ apiBaseUrl: 'https://api.github.com' })
		});
		return { plugin, getActionSecret };
	};

	it('answers updated_at for the named secret', async () => {
		const { plugin, getActionSecret } = pluginWith({
			name: 'REGISTRY_PASSWORD',
			created_at: '2026-11-01T00:00:00Z',
			updated_at: '2026-11-30T10:00:00Z'
		});

		await expect(
			plugin.getActionSecretUpdatedAt({ key: 'REGISTRY_PASSWORD', owner: OWNER, repo: REPO }, TOKEN)
		).resolves.toBe('2026-11-30T10:00:00Z');
		expect(getActionSecret).toHaveBeenCalledWith(OWNER, REPO, 'REGISTRY_PASSWORD', TOKEN, 'https://api.github.com');
	});

	it('answers null when there is no such secret', async () => {
		const { plugin } = pluginWith(null);

		await expect(
			plugin.getActionSecretUpdatedAt({ key: 'REGISTRY_PASSWORD', owner: OWNER, repo: REPO }, TOKEN)
		).resolves.toBeNull();
	});
});
