import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Regression coverage for the managed "Ever Works Git" storage choice.
 *
 * The bug: `createWork` / `createWorkWithAI` gated on a *personal* connected
 * git provider before ever calling the API. A freshly registered user who
 * took the onboarding wizard's DEFAULT storage option ("Ever Works Git —
 * push your work repos to a managed Ever Works GitHub org") therefore could
 * not create a Work at all: the form showed "Git Provider — Not connected"
 * and Generate returned `requiresGitProvider` without creating anything.
 *
 * The API never required a personal provider for that choice —
 * `WorkLifecycleService.resolveProviderDefaults` reads the user's
 * `onboardingState`, maps `ever-works-git` → git provider `github`, and
 * provisions the repository in the managed org with the platform's own PAT.
 *
 * What these specs pin:
 *   1. managed storage + feature enabled → NOT blocked, reaches `workAPI.create`.
 *   2. that call carries `storageProvider: 'ever-works-git'` (zod strips
 *      undeclared keys, so this is easy to silently lose).
 *   3. personal `user-github` + unconnected provider → STILL blocked.
 *   4. personal choice + no provider id at all → STILL blocked.
 *   5. the capability is read from the platform catalog, so `ever-works-git`
 *      on an environment where the feature is OFF keeps the gate.
 *   6. a failure reading onboarding state fails CLOSED (keeps the gate).
 */

const {
    getAuthFromCookieMock,
    checkGitProviderConnectionMock,
    workAPICreateMock,
    generateDetailsMock,
    itemsGenerateMock,
    getStateMock,
    getCatalogMock,
    redirectMock,
    syncUpstreamMock,
    retryUpstreamReadinessMock,
    syncDataMock,
} = vi.hoisted(() => ({
    getAuthFromCookieMock: vi.fn(),
    checkGitProviderConnectionMock: vi.fn(),
    workAPICreateMock: vi.fn(),
    generateDetailsMock: vi.fn(),
    itemsGenerateMock: vi.fn(),
    getStateMock: vi.fn(),
    getCatalogMock: vi.fn(),
    redirectMock: vi.fn(),
    syncUpstreamMock: vi.fn(),
    retryUpstreamReadinessMock: vi.fn(),
    syncDataMock: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
    getAuthFromCookie: getAuthFromCookieMock,
}));

vi.mock('./oauth', () => ({
    checkGitProviderConnection: checkGitProviderConnectionMock,
}));

vi.mock('@/lib/api/onboarding', () => ({
    onboardingAPI: {
        getState: getStateMock,
        getCatalog: getCatalogMock,
    },
}));

vi.mock('@/lib/api', () => ({
    workAPI: {
        create: workAPICreateMock,
        generateDetails: generateDetailsMock,
        syncUpstream: syncUpstreamMock,
        retryUpstreamReadiness: retryUpstreamReadinessMock,
        syncData: syncDataMock,
    },
    itemsGeneratorAPI: {
        generate: itemsGenerateMock,
    },
}));

const proposalAcceptMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api/work-proposals', () => ({
    workProposalsAPI: { accept: proposalAcceptMock },
}));

vi.mock('@/lib/api/server-api', () => ({
    serverMutation: vi.fn(),
    ApiResponseError: class ApiResponseError extends Error {},
}));

// `t('oauthRequired', { provider })` → a stable, assertable string.
vi.mock('next-intl/server', () => ({
    getTranslations: async () => (key: string, values?: Record<string, unknown>) =>
        values ? `${key}:${JSON.stringify(values)}` : key,
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect: redirectMock }));

// The `works-<kind>` flags, as the server resolved them: nothing disabled
// unless a test says so.
const getDisabledWorkKindsMock = vi.hoisted(() =>
    vi.fn(async (_values: readonly string[]) => new Set<string>()),
);
vi.mock('@/lib/feature-flags/work-kinds', () => ({
    getDisabledWorkKinds: getDisabledWorkKindsMock,
}));

// The class `serverFetch` throws on a non-2xx answer — mocked with the module
// above, so the same class object reaches both this spec and `works.ts`.
import { ApiResponseError } from '@/lib/api/server-api';
import { revalidatePath } from 'next/cache';

/** Catalog payload with the managed-storage card flipped on or off. */
function catalogWithEverWorksGit(available: boolean) {
    return {
        ai: [],
        storage: [
            {
                choice: 'ever-works-git',
                title: 'Ever Works Git',
                description: 'Push your work repos to a managed Ever Works GitHub org.',
                default: true,
                available,
                badges: available ? ['default'] : ['default', 'planned'],
            },
            {
                choice: 'user-github',
                title: 'Your GitHub',
                description: 'Push work repos to your own GitHub account or org.',
                default: false,
                available: true,
                badges: [],
                pluginId: 'github',
            },
        ],
        db: [],
        deploy: [],
        desktop: [],
        plugins: [],
    };
}

function onboardingStateWith(storageChoice: string) {
    return {
        completedAt: null,
        dismissedAt: null,
        state: {
            version: 2,
            lastStep: 3,
            ai: { choice: 'ever-works' },
            storage: { choice: storageChoice },
            db: { choice: 'ever-works-db' },
            deploy: { choice: 'ever-works' },
            skippedSteps: [],
            pluginsReviewed: false,
        },
    };
}

const AI_REQUEST = {
    name: 'K8s Operators',
    prompt: 'A directory of open-source Kubernetes database operators with maturity tags.',
};

describe('Work creation honours the managed Ever Works Git storage choice', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        getAuthFromCookieMock.mockResolvedValue({ id: 'user-1', username: 'qa-user' });
        workAPICreateMock.mockResolvedValue({ work: { id: 'work-1', slug: 'k8s-operators' } });
        // No AI provider is selected in these specs, so `generateDetails` is
        // never reached; keep it defined so an accidental call is visible.
        generateDetailsMock.mockResolvedValue({
            name: 'K8s Operators',
            slug: 'k8s-operators',
            description: 'desc',
            keywords: [],
            categories: [],
        });
        itemsGenerateMock.mockResolvedValue({});
    });

    afterEach(() => {
        vi.resetModules();
    });

    describe('managed storage (wizard choice `ever-works-git`, feature enabled)', () => {
        beforeEach(() => {
            getStateMock.mockResolvedValue(onboardingStateWith('ever-works-git'));
            getCatalogMock.mockResolvedValue(catalogWithEverWorksGit(true));
        });

        it('createWorkWithAI does NOT return requiresGitProvider and reaches the API', async () => {
            const { createWorkWithAI } = await import('./works');

            const result = await createWorkWithAI(AI_REQUEST);

            expect(result.requiresGitProvider).toBeUndefined();
            expect(result.success).toBe(true);
            expect(workAPICreateMock).toHaveBeenCalledTimes(1);
        });

        it('answers with the created Work when its generation does not start (no orphan, no "slug taken" resubmit)', async () => {
            itemsGenerateMock.mockRejectedValueOnce(new Error('Monthly credit limit reached'));
            const { createWorkWithAI } = await import('./works');

            const result = await createWorkWithAI(AI_REQUEST);

            expect(workAPICreateMock).toHaveBeenCalledTimes(1);
            expect(result.success).toBe(false);
            expect(result.generationNotStarted).toBe(true);
            expect(result.work).toEqual({ id: 'work-1', slug: 'k8s-operators' });
            expect(result.error).toBe(
                'generationNotStarted:{"reason":"Monthly credit limit reached"}',
            );
        });

        it('accepts the proposal into the created Work even when generation is refused', async () => {
            // Left open, the proposal could be accepted again into a second Work.
            proposalAcceptMock.mockClear();
            itemsGenerateMock.mockRejectedValueOnce(new Error('Provider not enabled'));
            const { createWorkWithAI } = await import('./works');

            const result = await createWorkWithAI({
                ...AI_REQUEST,
                proposalId: '00000000-0000-4000-8000-0000000000a1',
            });

            expect(result.generationNotStarted).toBe(true);
            expect(proposalAcceptMock).toHaveBeenCalledWith(
                '00000000-0000-4000-8000-0000000000a1',
                'work-1',
            );
        });

        it('never asks whether a personal git provider is connected', async () => {
            const { createWorkWithAI } = await import('./works');

            await createWorkWithAI(AI_REQUEST);

            expect(checkGitProviderConnectionMock).not.toHaveBeenCalled();
        });

        it('sends storageProvider=ever-works-git so the API provisions the managed repo', async () => {
            const { createWorkWithAI } = await import('./works');

            await createWorkWithAI(AI_REQUEST);

            expect(workAPICreateMock.mock.calls[0]![0]).toMatchObject({
                storageProvider: 'ever-works-git',
            });
        });

        it('works with no gitProvider selected at all (nothing to connect)', async () => {
            const { createWorkWithAI } = await import('./works');

            const result = await createWorkWithAI({ ...AI_REQUEST, gitProvider: undefined });

            expect(result.success).toBe(true);
            expect(result.requiresGitProvider).toBeUndefined();
        });

        it('createWork (manual form) is unblocked on the same terms', async () => {
            const { createWork } = await import('./works');

            const result = await createWork({
                slug: 'k8s-operators',
                name: 'K8s Operators',
                description: 'A directory of open-source Kubernetes database operators.',
                organization: false,
            });

            expect(result.requiresGitProvider).toBeUndefined();
            expect(result.success).toBe(true);
            expect(workAPICreateMock.mock.calls[0]![0]).toMatchObject({
                storageProvider: 'ever-works-git',
            });
        });

        // Self-build slice D (EW-766): a Repository Work is verified against
        // the caller's OWN connected account on the API, so managed storage
        // is no shortcut for the kind — the gate asks for a personal
        // connection so the form can say "connect GitHub" up front.
        it('createWork with kind=repo still requires a connected personal provider under managed storage', async () => {
            checkGitProviderConnectionMock.mockResolvedValue({ success: true, connected: false });
            const { createWork } = await import('./works');

            const result = await createWork({
                slug: 'platform',
                name: 'Platform',
                description: 'The platform monorepo.',
                organization: false,
                gitProvider: 'github',
                kind: 'repo',
                repositoryUrl: 'https://github.com/ever-works/ever-works',
            });

            expect(result.success).toBe(false);
            expect(result.requiresGitProvider).toBe(true);
            expect(checkGitProviderConnectionMock).toHaveBeenCalledWith('github');
            expect(workAPICreateMock).not.toHaveBeenCalled();
        });

        it('createWork with kind=repo reaches the API with kind + repositoryUrl once the provider is connected', async () => {
            checkGitProviderConnectionMock.mockResolvedValue({
                success: true,
                connected: true,
                username: 'qa-user',
                organizations: [],
            });
            const { createWork } = await import('./works');

            const result = await createWork({
                slug: 'platform',
                name: 'Platform',
                description: 'The platform monorepo.',
                organization: false,
                gitProvider: 'github',
                kind: 'repo',
                repositoryUrl: 'https://github.com/ever-works/ever-works',
            });

            expect(result.success).toBe(true);
            expect(workAPICreateMock.mock.calls[0]![0]).toMatchObject({
                kind: 'repo',
                repositoryUrl: 'https://github.com/ever-works/ever-works',
                gitProvider: 'github',
            });
        });
        // APW-01 T21 — an App Work reads, forks or links the member's
        // repositories with THEIR OWN connection, so managed storage is no
        // shortcut for it either (same rule as `repo`).
        it('createWork with kind=app still requires a connected personal provider under managed storage', async () => {
            checkGitProviderConnectionMock.mockResolvedValue({ success: true, connected: false });
            const { createWork } = await import('./works');

            const result = await createWork({
                slug: 'tasks-app',
                name: 'Tasks App',
                description: 'acme/tasks-app',
                organization: false,
                gitProvider: 'github',
                kind: 'app',
                repositoryUrl: 'https://github.com/acme/tasks-app',
                repositoryMode: 'fork',
                targetOwner: 'me',
            });

            expect(result.success).toBe(false);
            expect(result.requiresGitProvider).toBe(true);
            expect(workAPICreateMock).not.toHaveBeenCalled();
        });

        it('createWork with kind=app requires the mode, and the owner for a fork', async () => {
            checkGitProviderConnectionMock.mockResolvedValue({
                success: true,
                connected: true,
                username: 'me',
                organizations: [],
            });
            const { createWork } = await import('./works');
            const base = {
                slug: 'tasks-app',
                name: 'Tasks App',
                description: 'acme/tasks-app',
                organization: false,
                gitProvider: 'github',
                kind: 'app',
                repositoryUrl: 'https://github.com/acme/tasks-app',
            };

            const noMode = await createWork(base);
            expect(noMode.success).toBe(false);
            expect(noMode.error).toBe('app.repositoryModeRequired');

            const noOwner = await createWork({ ...base, repositoryMode: 'fork' });
            expect(noOwner.success).toBe(false);
            expect(noOwner.error).toBe('app.targetOwnerRequired');

            expect(workAPICreateMock).not.toHaveBeenCalled();
        });

        it('createWork with kind=app sends mode, owner, Blueprint and the decline of auto-provisioning', async () => {
            checkGitProviderConnectionMock.mockResolvedValue({
                success: true,
                connected: true,
                username: 'me',
                organizations: [],
            });
            workAPICreateMock.mockResolvedValueOnce({
                work: { id: 'w-app' },
                appSource: { relation: 'fork', readiness: 'preparing' },
            });
            const { createWork } = await import('./works');

            const result = await createWork({
                slug: 'tasks-app',
                name: 'Tasks App',
                description: 'acme/tasks-app',
                organization: false,
                gitProvider: 'github',
                kind: 'app',
                repositoryUrl: 'https://github.com/acme/tasks-app',
                repositoryMode: 'fork',
                targetOwner: 'my-org',
                blueprintId: 'umami',
                autoProvision: false,
                appEnv: { APP_SECRET: 'x' },
            });

            expect(result.success).toBe(true);
            expect(result.appSource).toMatchObject({ relation: 'fork' });
            const sent = workAPICreateMock.mock.calls.at(-1)![0];
            expect(sent).toMatchObject({
                kind: 'app',
                repositoryMode: 'fork',
                targetOwner: 'my-org',
                blueprintId: 'umami',
                autoProvision: false,
                appEnv: { APP_SECRET: 'x' },
            });
        });

        it('createWork strips autoProvision: true so an absent property keeps meaning "on"', async () => {
            checkGitProviderConnectionMock.mockResolvedValue({
                success: true,
                connected: true,
                username: 'me',
                organizations: [],
            });
            const { createWork } = await import('./works');

            await createWork({
                slug: 'tasks-app',
                name: 'Tasks App',
                description: 'acme/tasks-app',
                organization: false,
                gitProvider: 'github',
                kind: 'app',
                repositoryUrl: 'https://github.com/acme/tasks-app',
                repositoryMode: 'link',
                autoProvision: true,
            });

            const sent = workAPICreateMock.mock.calls.at(-1)![0];
            expect(sent.autoProvision).toBeUndefined();
        });

        it('createWorkWithAI refuses kind=app (ACC-01-14)', async () => {
            const { createWorkWithAI } = await import('./works');
            const before = workAPICreateMock.mock.calls.length;

            const result = await createWorkWithAI({ ...AI_REQUEST, workKind: 'app' } as never);

            expect(result.success).toBe(false);
            expect(workAPICreateMock.mock.calls.length).toBe(before);
        });
    });

    describe('personal storage still requires a connected provider', () => {
        beforeEach(() => {
            getStateMock.mockResolvedValue(onboardingStateWith('user-github'));
            getCatalogMock.mockResolvedValue(catalogWithEverWorksGit(true));
        });

        it('blocks with requiresGitProvider when the selected provider is not connected', async () => {
            checkGitProviderConnectionMock.mockResolvedValue({ success: true, connected: false });
            const { createWorkWithAI } = await import('./works');

            const result = await createWorkWithAI({ ...AI_REQUEST, gitProvider: 'github' });

            expect(result.success).toBe(false);
            expect(result.requiresGitProvider).toBe(true);
            expect(workAPICreateMock).not.toHaveBeenCalled();
        });

        it('blocks with requiresGitProvider when no provider was selected', async () => {
            const { createWorkWithAI } = await import('./works');

            const result = await createWorkWithAI({ ...AI_REQUEST, gitProvider: undefined });

            expect(result.success).toBe(false);
            expect(result.requiresGitProvider).toBe(true);
            expect(workAPICreateMock).not.toHaveBeenCalled();
        });

        it('proceeds — without a storageProvider override — once the provider IS connected', async () => {
            checkGitProviderConnectionMock.mockResolvedValue({
                success: true,
                connected: true,
                username: 'qa-user',
            });
            const { createWorkWithAI } = await import('./works');

            const result = await createWorkWithAI({ ...AI_REQUEST, gitProvider: 'github' });

            expect(result.success).toBe(true);
            expect(workAPICreateMock.mock.calls[0]![0].storageProvider).toBeUndefined();
        });

        it('createWork (manual form) still blocks an unconnected provider', async () => {
            checkGitProviderConnectionMock.mockResolvedValue({ success: true, connected: false });
            const { createWork } = await import('./works');

            const result = await createWork({
                slug: 'k8s-operators',
                name: 'K8s Operators',
                description: 'A directory of open-source Kubernetes database operators.',
                organization: false,
                gitProvider: 'github',
            });

            expect(result.success).toBe(false);
            expect(result.requiresGitProvider).toBe(true);
            expect(workAPICreateMock).not.toHaveBeenCalled();
        });
    });

    describe('an explicit DTO storageProvider decides the gate too', () => {
        // `resolveProviderDefaults` puts the DTO first, so the gate must be
        // resolved from the SAME value the request will carry. Deciding it
        // from onboarding state while sending a different provider is exactly
        // how the two tiers silently disagreed in the first place — and a
        // server action is reachable as a POST endpoint, so the override is
        // attacker-controllable.
        beforeEach(() => {
            getCatalogMock.mockResolvedValue(catalogWithEverWorksGit(true));
        });

        it('keeps the gate when the DTO overrides a managed onboarding choice with user-github', async () => {
            getStateMock.mockResolvedValue(onboardingStateWith('ever-works-git'));
            checkGitProviderConnectionMock.mockResolvedValue({ success: true, connected: false });
            const { createWork } = await import('./works');

            const result = await createWork({
                slug: 'k8s-operators',
                name: 'K8s Operators',
                description: 'A directory of open-source Kubernetes database operators.',
                organization: false,
                gitProvider: 'github',
                storageProvider: 'user-github',
            });

            expect(result.success).toBe(false);
            expect(result.requiresGitProvider).toBe(true);
            expect(workAPICreateMock).not.toHaveBeenCalled();
        });

        it('lifts the gate when the DTO explicitly asks for ever-works-git', async () => {
            getStateMock.mockResolvedValue(onboardingStateWith('user-github'));
            const { createWork } = await import('./works');

            const result = await createWork({
                slug: 'k8s-operators',
                name: 'K8s Operators',
                description: 'A directory of open-source Kubernetes database operators.',
                organization: false,
                storageProvider: 'ever-works-git',
            });

            expect(result.success).toBe(true);
            expect(checkGitProviderConnectionMock).not.toHaveBeenCalled();
            expect(workAPICreateMock.mock.calls[0]![0]).toMatchObject({
                storageProvider: 'ever-works-git',
            });
        });
    });

    describe('platform capability is read from the catalog, never assumed', () => {
        it('keeps the gate when the user chose ever-works-git but the platform has it OFF (e.g. dev)', async () => {
            getStateMock.mockResolvedValue(onboardingStateWith('ever-works-git'));
            getCatalogMock.mockResolvedValue(catalogWithEverWorksGit(false));
            checkGitProviderConnectionMock.mockResolvedValue({ success: true, connected: false });

            const { createWorkWithAI } = await import('./works');

            const result = await createWorkWithAI({ ...AI_REQUEST, gitProvider: 'github' });

            expect(result.success).toBe(false);
            expect(result.requiresGitProvider).toBe(true);
            expect(workAPICreateMock).not.toHaveBeenCalled();
        });

        it('fails CLOSED when the onboarding state cannot be read', async () => {
            getStateMock.mockRejectedValue(new Error('upstream 503'));
            getCatalogMock.mockResolvedValue(catalogWithEverWorksGit(true));
            checkGitProviderConnectionMock.mockResolvedValue({ success: true, connected: false });

            const { createWorkWithAI } = await import('./works');

            const result = await createWorkWithAI({ ...AI_REQUEST, gitProvider: 'github' });

            expect(result.success).toBe(false);
            expect(result.requiresGitProvider).toBe(true);
        });

        it('fails CLOSED when the catalog cannot be read', async () => {
            getStateMock.mockResolvedValue(onboardingStateWith('ever-works-git'));
            getCatalogMock.mockRejectedValue(new Error('upstream 503'));
            checkGitProviderConnectionMock.mockResolvedValue({ success: true, connected: false });

            const { createWorkWithAI } = await import('./works');

            const result = await createWorkWithAI({ ...AI_REQUEST, gitProvider: 'github' });

            expect(result.success).toBe(false);
            expect(result.requiresGitProvider).toBe(true);
        });
    });
});

/**
 * APW-02 T29 — the two Upstream mutations (`plan.md:492-516`).
 *
 * What these pin: the refusal's **code travels unchanged** (the card's copy is
 * keyed on it, so a second vocabulary here would silently change what a member
 * reads), the `details` bag travels with it (`retryAt`, `reason`), a success
 * carries the queued job's run id, both Work routes are revalidated, and an
 * unauthenticated call is redirected before any API call — the server-action
 * boundary, which UI gating does not provide.
 */

/** The API's refusal class as `serverFetch` produces it (`server-api.ts:15-25`). */
function refusal(statusCode: number, code: string, details?: Record<string, unknown>): Error {
    const error = new ApiResponseError('refused', statusCode, code, details);
    // The module is mocked above with a bare `class … extends Error {}`, so the
    // three properties the real class carries are re-attached here; the action
    // reads exactly these.
    Object.assign(error, { statusCode, code, details });
    return error;
}

describe('Upstream actions', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        getAuthFromCookieMock.mockResolvedValue({ id: 'user-1', username: 'qa-user' });
    });

    afterEach(() => {
        vi.resetModules();
    });

    it('syncUpstreamAction returns the queued run id and revalidates both Work routes', async () => {
        syncUpstreamMock.mockResolvedValue({ queued: true, runId: 'run-1' });
        const { syncUpstreamAction } = await import('./works');
        const { revalidatePath } = await import('next/cache');

        const result = await syncUpstreamAction('w1');

        expect(syncUpstreamMock).toHaveBeenCalledWith('w1');
        expect(result).toEqual({ success: true, queued: true, runId: 'run-1' });
        expect(vi.mocked(revalidatePath)).toHaveBeenCalledWith('/works/w1');
        expect(vi.mocked(revalidatePath)).toHaveBeenCalledWith('/works/w1/upstream');
    });

    it('syncUpstreamAction reports a queued job with no run id as a success', async () => {
        syncUpstreamMock.mockResolvedValue({ queued: true, runId: null });
        const { syncUpstreamAction } = await import('./works');

        const result = await syncUpstreamAction('w1');

        expect(result).toEqual({ success: true, queued: true, runId: null });
    });

    it.each<[number, string, Record<string, unknown> | undefined]>([
        [409, 'sync_in_progress', undefined],
        [409, 'not_ready', undefined],
        [409, 'sync_paused', { reason: 'upstream_archived' }],
        [422, 'no_upstream', undefined],
        [429, 'sync_limit_reached', { retryAt: '2026-09-17T12:30:00.000Z' }],
        [404, 'not_found', undefined],
    ])('syncUpstreamAction passes a %i %s through unchanged', async (status, code, details) => {
        syncUpstreamMock.mockRejectedValue(refusal(status, code, details));
        const { syncUpstreamAction } = await import('./works');
        const { revalidatePath } = await import('next/cache');

        const result = await syncUpstreamAction('w1');

        expect(result).toEqual({
            success: false,
            code,
            statusCode: status,
            message: 'refused',
            details,
        });
        expect(vi.mocked(revalidatePath)).not.toHaveBeenCalled();
    });

    it('retryUpstreamReadinessAction surfaces not_retryable rather than swallowing it', async () => {
        retryUpstreamReadinessMock.mockRejectedValue(refusal(409, 'not_retryable'));
        const { retryUpstreamReadinessAction } = await import('./works');

        const result = await retryUpstreamReadinessAction('w1');

        expect(retryUpstreamReadinessMock).toHaveBeenCalledWith('w1');
        expect(result.success).toBe(false);
        expect(result.code).toBe('not_retryable');
        expect(result.statusCode).toBe(409);
    });

    it('retryUpstreamReadinessAction returns the queued run id and revalidates', async () => {
        retryUpstreamReadinessMock.mockResolvedValue({ queued: true, runId: 'run-2' });
        const { retryUpstreamReadinessAction } = await import('./works');
        const { revalidatePath } = await import('next/cache');

        const result = await retryUpstreamReadinessAction('w1');

        expect(result).toEqual({ success: true, queued: true, runId: 'run-2' });
        expect(vi.mocked(revalidatePath)).toHaveBeenCalledWith('/works/w1');
        expect(vi.mocked(revalidatePath)).toHaveBeenCalledWith('/works/w1/upstream');
    });

    it('reports a non-refusal failure without inventing a code', async () => {
        syncUpstreamMock.mockRejectedValue(new Error('socket hang up'));
        const { syncUpstreamAction } = await import('./works');

        const result = await syncUpstreamAction('w1');

        expect(result.success).toBe(false);
        expect(result.code).toBeUndefined();
        expect(result.message).toBe('socket hang up');
    });

    it.each<['syncUpstreamAction' | 'retryUpstreamReadinessAction']>([
        ['syncUpstreamAction'],
        ['retryUpstreamReadinessAction'],
    ])('%s redirects an unauthenticated caller before calling the API', async (name) => {
        getAuthFromCookieMock.mockResolvedValue(null);
        // `redirect()` unwinds by throwing (`next/navigation`); the file-wide
        // mock is a plain spy, so this one call models that — one-shot, so no
        // other case in this file inherits it.
        redirectMock.mockImplementationOnce(() => {
            throw new Error('NEXT_REDIRECT');
        });
        const actions = await import('./works');

        await expect(actions[name]('w1')).rejects.toThrow('NEXT_REDIRECT');

        expect(redirectMock).toHaveBeenCalledWith('/login');
        expect(syncUpstreamMock).not.toHaveBeenCalled();
        expect(retryUpstreamReadinessMock).not.toHaveBeenCalled();
    });
});

describe('createWorkWithAI — prompt length (UI ↔ API contract)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        getAuthFromCookieMock.mockResolvedValue({ id: 'user-1', username: 'qa-user' });
        workAPICreateMock.mockResolvedValue({ work: { id: 'work-1', slug: 'k8s-operators' } });
        itemsGenerateMock.mockResolvedValue({});
        getStateMock.mockResolvedValue(onboardingStateWith('ever-works-git'));
        getCatalogMock.mockResolvedValue(catalogWithEverWorksGit(true));
    });

    afterEach(() => {
        vi.resetModules();
    });

    it('sends a prompt longer than the old 1000-character cap to generation in full', async () => {
        // It used to be cut to 1000 characters without a word (the max() check
        // ran after the truncation), although generation accepts 5000.
        const prompt =
            `A directory of Kubernetes operators. ${'Include maturity, licence and maintainers. '.repeat(50)}`.trim();
        expect(prompt.length).toBeGreaterThan(2000);
        const { createWorkWithAI } = await import('./works');

        const result = await createWorkWithAI({ ...AI_REQUEST, prompt });

        expect(result.success).toBe(true);
        expect(itemsGenerateMock.mock.calls[0]![1].prompt).toContain(prompt);
    });

    it('refuses a prompt over the limit with the "too long" message instead of truncating it', async () => {
        const { createWorkWithAI } = await import('./works');

        const result = await createWorkWithAI({ ...AI_REQUEST, prompt: 'x'.repeat(4001) });

        expect(result.success).toBe(false);
        expect(result.error).toBe('prompt.maxLength');
        expect(workAPICreateMock).not.toHaveBeenCalled();
    });
});

/**
 * A marketplace install named in a create request is a claim that came in an
 * address, and a server action can be called with any body. What reaches the
 * API is decided here, not by what the form sent: the install and its Ever
 * organization together, only for an App made from a Blueprint, and only with
 * `EVER_CONNECT_BLUEPRINT_HANDOFF_ENABLED=true` on the web app.
 */
describe('createWork — a marketplace install named in the request', () => {
    const INSTALL = '01JC5R7Y6K1M9E0V3Q2A8XW4TB';
    const EVER_ORG = '01JMQCK0RG000000000000000A';
    const app = {
        slug: 'booking',
        name: 'Booking',
        description: 'calcom/cal.diy',
        organization: false,
        gitProvider: 'github',
        kind: 'app' as const,
        repositoryUrl: 'https://github.com/calcom/cal.diy',
        repositoryMode: 'link' as const,
        blueprintId: 'cal-diy',
    };

    beforeEach(() => {
        vi.clearAllMocks();
        getAuthFromCookieMock.mockResolvedValue({ id: 'user-1', username: 'qa-user' });
        getStateMock.mockResolvedValue(onboardingStateWith('user-github'));
        getCatalogMock.mockResolvedValue(catalogWithEverWorksGit(true));
        checkGitProviderConnectionMock.mockResolvedValue({
            success: true,
            connected: true,
            username: 'me',
            organizations: [],
        });
        workAPICreateMock.mockResolvedValue({ work: { id: 'w-app' } });
        vi.stubEnv('EVER_CONNECT_BLUEPRINT_HANDOFF_ENABLED', 'true');
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.resetModules();
    });

    const sent = () => workAPICreateMock.mock.calls.at(-1)![0];

    it('sends the install with its Ever organization, for an App made from a Blueprint', async () => {
        const { createWork } = await import('./works');

        const result = await createWork({ ...app, installId: INSTALL, everOrg: EVER_ORG });

        expect(result.success).toBe(true);
        expect(sent()).toMatchObject({
            kind: 'app',
            blueprintId: 'cal-diy',
            installId: INSTALL,
            everOrg: EVER_ORG,
        });
    });

    it('sends the install id in its one spelling', async () => {
        const { createWork } = await import('./works');

        await createWork({ ...app, installId: ` ${INSTALL.toLowerCase()} `, everOrg: ' acme ' });

        expect(sent()).toMatchObject({ installId: INSTALL, everOrg: 'acme' });
    });

    it.each([
        ['unset', undefined],
        ['`false`', 'false'],
        ['a value that is not `true`', 'yes'],
    ])(
        'with the switch %s it sends neither, whatever the browser sent: the create is as it was',
        async (_name, value) => {
            vi.unstubAllEnvs();
            if (value !== undefined) vi.stubEnv('EVER_CONNECT_BLUEPRINT_HANDOFF_ENABLED', value);
            const { createWork } = await import('./works');

            const result = await createWork({ ...app, installId: INSTALL, everOrg: EVER_ORG });

            // Not an error: the App is created, without an install.
            expect(result.success).toBe(true);
            expect(sent()).toMatchObject({ kind: 'app', blueprintId: 'cal-diy' });
            expect(sent()).not.toHaveProperty('installId');
            expect(sent()).not.toHaveProperty('everOrg');
        },
    );

    it.each<[string, Record<string, unknown>]>([
        ['an App that is not made from a Blueprint', { blueprintId: undefined }],
        ['a repository Work', { kind: 'repo', repositoryMode: undefined, blueprintId: undefined }],
        ['an install without its Ever organization', { everOrg: undefined }],
        ['an Ever organization without an install', { installId: undefined }],
        ['an install id that is not one', { installId: 'install-1' }],
        ['an install id that is not text', { installId: 42 }],
        ['an install id that is too long', { installId: 'X'.repeat(65) }],
        ['an Ever organization that is not one', { everOrg: 'acme corp' }],
        ['an Ever organization that is not text', { everOrg: { id: EVER_ORG } }],
    ])('sends neither for %s, and the create goes on (ignored, not an error)', async (_n, over) => {
        const { createWork } = await import('./works');

        const result = await createWork({
            ...app,
            installId: INSTALL,
            everOrg: EVER_ORG,
            ...over,
        } as never);

        expect(result.success).toBe(true);
        expect(workAPICreateMock).toHaveBeenCalledTimes(1);
        expect(sent()).not.toHaveProperty('installId');
        expect(sent()).not.toHaveProperty('everOrg');
    });

    it('a create that names no install is the request it always was', async () => {
        const { createWork } = await import('./works');

        await createWork(app);

        expect(sent()).toMatchObject({ kind: 'app', blueprintId: 'cal-diy' });
        expect(sent()).not.toHaveProperty('installId');
        expect(sent()).not.toHaveProperty('everOrg');
    });
});

/**
 * A kind whose `works-<kind>` flag is off is an inert "Soon" chip on every
 * composer; the chat tools and a hand-made request reach these actions
 * without a chip, so the actions refuse it too.
 */
describe('a kind switched off by its flag is refused (works-store)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        getAuthFromCookieMock.mockResolvedValue({ id: 'user-1', username: 'qa-user' });
        workAPICreateMock.mockResolvedValue({ work: { id: 'work-1', slug: 'k8s-operators' } });
        itemsGenerateMock.mockResolvedValue({});
        getStateMock.mockResolvedValue(onboardingStateWith('ever-works-git'));
        getCatalogMock.mockResolvedValue(catalogWithEverWorksGit(true));
        getDisabledWorkKindsMock.mockImplementation(async () => new Set<string>());
    });

    afterEach(() => {
        vi.resetModules();
    });

    it('createWorkWithAI refuses `store` while its flag is off, before anything is created', async () => {
        getDisabledWorkKindsMock.mockImplementation(async () => new Set(['store']));
        const { createWorkWithAI } = await import('./works');

        const result = await createWorkWithAI({ ...AI_REQUEST, workKind: 'store' });

        expect(result.success).toBe(false);
        expect(result.error).toBe('kindUnavailable');
        expect(getDisabledWorkKindsMock).toHaveBeenCalledWith(['store']);
        expect(workAPICreateMock).not.toHaveBeenCalled();
        expect(itemsGenerateMock).not.toHaveBeenCalled();
    });

    it('createWorkWithAI creates a Store Work, with the kind and its generation label, once the flag is on', async () => {
        const { createWorkWithAI } = await import('./works');

        const result = await createWorkWithAI({ ...AI_REQUEST, workKind: 'store' });

        expect(result.success).toBe(true);
        expect(workAPICreateMock.mock.calls[0]![0]).toMatchObject({ kind: 'store' });
        expect(
            (itemsGenerateMock.mock.calls[0]![1].prompt as string).startsWith(
                'Create a store.\n\n',
            ),
        ).toBe(true);
    });

    it('createWorkWithAI creates a Knowledge Base Work with its generation label', async () => {
        const { createWorkWithAI } = await import('./works');

        const result = await createWorkWithAI({ ...AI_REQUEST, workKind: 'knowledge-base' });

        expect(result.success).toBe(true);
        expect(workAPICreateMock.mock.calls[0]![0]).toMatchObject({ kind: 'knowledge-base' });
        expect(
            (itemsGenerateMock.mock.calls[0]![1].prompt as string).startsWith(
                'Create a knowledge base.\n\n',
            ),
        ).toBe(true);
    });

    it('createWork refuses `store` while its flag is off', async () => {
        getDisabledWorkKindsMock.mockImplementation(async () => new Set(['store']));
        const { createWork } = await import('./works');

        const result = await createWork({
            name: 'Mug shop',
            slug: 'mug-shop',
            description: 'Handmade mugs with prices.',
            organization: false,
            kind: 'store',
        });

        expect(result.success).toBe(false);
        expect(result.error).toBe('kindUnavailable');
        expect(workAPICreateMock).not.toHaveBeenCalled();
    });

    it('never asks the flags for a create without a kind', async () => {
        const { createWorkWithAI } = await import('./works');

        await createWorkWithAI(AI_REQUEST);

        expect(getDisabledWorkKindsMock).not.toHaveBeenCalled();
    });
});

/**
 * A slug becomes the names of the Work's new repositories (`<slug>-website`
 * is the longest), and GitHub refuses a repository name over 100 characters.
 * The Create form holds a typed slug to 92; the server actions did not, so the
 * chat tools and a hand-made request got a late failure at repository creation.
 */
describe('a typed slug is held to the length a repository name allows (92)', () => {
    const SLUG_92 = `${'a'.repeat(45)}-${'b'.repeat(46)}`;
    const SLUG_93 = `${SLUG_92}c`;

    beforeEach(() => {
        vi.clearAllMocks();
        getAuthFromCookieMock.mockResolvedValue({ id: 'user-1', username: 'qa-user' });
        workAPICreateMock.mockResolvedValue({ work: { id: 'work-1', slug: 'k8s-operators' } });
        itemsGenerateMock.mockResolvedValue({});
        getStateMock.mockResolvedValue(onboardingStateWith('ever-works-git'));
        getCatalogMock.mockResolvedValue(catalogWithEverWorksGit(true));
        getDisabledWorkKindsMock.mockImplementation(async () => new Set<string>());
    });

    afterEach(() => {
        vi.resetModules();
    });

    it('createWorkWithAI refuses a 93-character slug before anything is created', async () => {
        expect(SLUG_93).toHaveLength(93);
        const { createWorkWithAI } = await import('./works');

        const result = await createWorkWithAI({ ...AI_REQUEST, slug: SLUG_93 });

        expect(result.success).toBe(false);
        expect(result.error).toBe('slug.maxLength:{"max":92}');
        expect(workAPICreateMock).not.toHaveBeenCalled();
        expect(itemsGenerateMock).not.toHaveBeenCalled();
    });

    it('createWorkWithAI keeps a 92-character slug', async () => {
        expect(SLUG_92).toHaveLength(92);
        const { createWorkWithAI } = await import('./works');

        const result = await createWorkWithAI({ ...AI_REQUEST, slug: SLUG_92 });

        expect(result.success).toBe(true);
        expect(workAPICreateMock.mock.calls[0]![0]).toMatchObject({ slug: SLUG_92 });
    });

    it("createWorkWithAI falls back to the name's slug when the AI proposes one too long", async () => {
        generateDetailsMock.mockResolvedValue({
            name: 'K8s Operators',
            slug: SLUG_93,
            description: 'desc',
            keywords: [],
            categories: [],
        });
        const { createWorkWithAI } = await import('./works');

        const result = await createWorkWithAI({ ...AI_REQUEST, providers: { ai: 'openai' } });

        expect(result.success).toBe(true);
        expect(generateDetailsMock).toHaveBeenCalledTimes(1);
        expect(workAPICreateMock.mock.calls[0]![0]).toMatchObject({ slug: 'k8s-operators' });
    });

    it('createWork refuses a 93-character slug for a kind whose repositories are named after it', async () => {
        const { createWork } = await import('./works');

        for (const kind of [undefined, 'website', 'directory'] as const) {
            const result = await createWork({
                slug: SLUG_93,
                name: 'K8s Operators',
                description: 'A directory of open-source Kubernetes database operators.',
                organization: false,
                ...(kind ? { kind } : {}),
            });

            expect(result.success).toBe(false);
            expect(result.error).toBe('slug.maxLength:{"max":92}');
        }
        expect(workAPICreateMock).not.toHaveBeenCalled();
    });

    it('createWork keeps a 92-character slug', async () => {
        const { createWork } = await import('./works');

        const result = await createWork({
            slug: SLUG_92,
            name: 'K8s Operators',
            description: 'A directory of open-source Kubernetes database operators.',
            organization: false,
        });

        expect(result.success).toBe(true);
        expect(workAPICreateMock.mock.calls[0]![0]).toMatchObject({ slug: SLUG_92 });
    });

    it('createWork does not cap a Repository Work, whose repository keeps its own name', async () => {
        checkGitProviderConnectionMock.mockResolvedValue({
            success: true,
            connected: true,
            username: 'qa-user',
            organizations: [],
        });
        const { createWork } = await import('./works');

        const result = await createWork({
            slug: SLUG_93,
            name: 'Platform',
            description: 'The platform monorepo.',
            organization: false,
            gitProvider: 'github',
            kind: 'repo',
            repositoryUrl: 'https://github.com/ever-works/ever-works',
        });

        expect(result.success).toBe(true);
        expect(workAPICreateMock.mock.calls[0]![0]).toMatchObject({ slug: SLUG_93, kind: 'repo' });
    });

    it('createWork does not cap an App Work, whose linked or forked repository keeps its own name', async () => {
        checkGitProviderConnectionMock.mockResolvedValue({
            success: true,
            connected: true,
            username: 'me',
            organizations: [],
        });
        const { createWork } = await import('./works');

        const result = await createWork({
            slug: SLUG_93,
            name: 'Tasks App',
            description: 'acme/tasks-app',
            organization: false,
            gitProvider: 'github',
            kind: 'app',
            repositoryUrl: 'https://github.com/acme/tasks-app',
            repositoryMode: 'fork',
            targetOwner: 'my-org',
        });

        expect(result.success).toBe(true);
        expect(workAPICreateMock.mock.calls[0]![0]).toMatchObject({ slug: SLUG_93, kind: 'app' });
    });
});

describe('syncWorkData — revalidates only a sync that changed something', () => {
    beforeEach(() => {
        getAuthFromCookieMock.mockReset().mockResolvedValue({ id: 'user-1' });
        syncDataMock.mockReset();
        vi.mocked(revalidatePath).mockReset();
    });

    it('revalidates nothing for a no-op sync, the answer every page mount gets', async () => {
        // A revalidating action answers with a re-render of the whole page and
        // holds the page's server-action queue until it is applied.
        syncDataMock.mockResolvedValue({
            status: 'success',
            updated: [],
            message: 'Work already up to date.',
        });
        const { syncWorkData } = await import('./works');

        const result = await syncWorkData('work-1');

        expect(result).toEqual({
            status: 'success',
            updated: [],
            message: 'Work already up to date.',
        });
        expect(revalidatePath).not.toHaveBeenCalled();
    });

    it('revalidates the Work and the list when the sync changed something', async () => {
        syncDataMock.mockResolvedValue({ status: 'success', updated: ['itemsCount'] });
        const { syncWorkData } = await import('./works');

        await syncWorkData('work-1');

        expect(revalidatePath).toHaveBeenCalledWith('/works/work-1');
        expect(revalidatePath).toHaveBeenCalledWith('/works');
    });

    it('revalidates nothing when the sync failed', async () => {
        syncDataMock.mockResolvedValue({ status: 'error', updated: ['itemsCount'] });
        const { syncWorkData } = await import('./works');

        await syncWorkData('work-1');

        expect(revalidatePath).not.toHaveBeenCalled();
    });
});
