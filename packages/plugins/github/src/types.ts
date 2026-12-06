export interface GitHubSettings {
	readonly clientId?: string;
	readonly clientSecret?: string;
	readonly apiBaseUrl?: string;
	/** The read-packages token: the "Connect" OAuth token (`read:packages`
	 * only; an older one also carries `write:packages`) or a pasted
	 * fine-grained PAT.
	 * Used by the Kubernetes deploy provider to mint an imagePullSecret
	 * for private GHCR images. Optional — only required when the
	 * generated website repo (and therefore its GHCR image) is private.
	 * Note: GHCR has known compatibility issues with fine-grained PATs
	 * when packages are not explicitly repo-linked (`org.opencontainers.image.source`
	 * auto-link does not fire reliably). Prefer `readPackagesPatClassic`. */
	readonly readPackagesPat?: string;
	/** Classic GitHub PAT (`ghp_…`) with the `read:packages` scope only.
	 * Used as the GHCR image-pull credential when deploying private images
	 * to Kubernetes (it lands in the site's image-pull Secret, so it must
	 * not be able to write). The API refuses to save one GitHub reports
	 * with more than `read:packages`, and a deploy skips such a token saved
	 * before (as if none were saved).
	 * Classic PATs honor org membership directly and avoid the repo-package
	 * link requirement that breaks fine-grained PATs for org-level packages.
	 * The platform provides classic PATs for Works that publish to
	 * `ever-works` / `ever-works-cloud` orgs — this field is only needed
	 * for customer-owned GitHub orgs (cells B and D of the deploy matrix,
	 * see EW-615). */
	readonly readPackagesPatClassic?: string;
	/** GitHub login that owns the read-packages PAT. Used as
	 * REGISTRY_USERNAME by Kubernetes deploy workflows. */
	readonly readPackagesPatOwner?: string;
}

export interface GitHubWorkflow {
	readonly id: number;
	readonly name: string;
	readonly path: string;
	readonly state: 'active' | 'disabled_manually' | 'disabled_inactivity';
}

export interface GitHubPublicKey {
	readonly key_id: string;
	readonly key: string;
}

export interface GitHubActionSecret {
	readonly name: string;
	readonly created_at: string;
	readonly updated_at: string;
}

/** The newest commit status of one context on a commit (GitHub's combined status keeps one per context). */
export interface GitHubCommitStatus {
	readonly state: 'error' | 'failure' | 'pending' | 'success';
	readonly description: string | null;
	readonly updatedAt: string | null;
}

/**
 * The deploy workflows a website repository keeps enabled; `enableDeploymentWorkflows` disables every other one.
 * Each deploy provider's dispatched workflow must be listed here, or its deploy disables the very workflow it is
 * about to dispatch ("Cannot trigger a 'workflow_dispatch' on a disabled workflow"): seen on production 2026-11-22
 * for the Cloudflare Workers provider (`deploy_cloudflare.yaml`).
 */
export const ACTIVE_WORKFLOW_NAMES = ['Vercel Deployment', 'Production deployment', 'Cloudflare deployment'] as const;
export const ACTIVE_WORKFLOW_FILES = [
	'.github/workflows/deploy_vercel.yaml',
	'.github/workflows/deploy_prod.yaml',
	'.github/workflows/deploy_k8s.yaml',
	'.github/workflows/deploy_cloudflare.yaml'
] as const;
