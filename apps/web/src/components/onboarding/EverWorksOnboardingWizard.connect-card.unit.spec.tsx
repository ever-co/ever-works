import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ONBOARDING_DEFAULT_STATE } from '@ever-works/contracts/api';
import type { OnboardingCatalogResponse, OnboardingStateResponse } from '@ever-works/contracts/api';

vi.mock('next-intl', () => ({
    useTranslations: () => (key: string) => key,
}));
vi.mock('@/i18n/navigation', () => ({
    Link: ({
        href,
        children,
        ...rest
    }: { href: string; children: React.ReactNode } & Record<string, unknown>) => (
        <a href={href} {...rest}>
            {children}
        </a>
    ),
    useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));
vi.mock('./use-turnstile', () => ({
    useTurnstile: () => ({ getToken: async () => '', ready: true }),
}));
vi.mock('@/app/actions/onboarding/track', () => ({
    trackOnboardingEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/app/actions/onboarding/state', () => ({
    completeOnboarding: vi.fn().mockResolvedValue({ success: true }),
    patchOnboardingState: vi.fn().mockResolvedValue({ success: true }),
}));
vi.mock('@/app/actions/dashboard/onboarding', () => ({
    getOnboardingPluginStatuses: vi
        .fn()
        .mockResolvedValue({ success: true, data: { connections: {}, deviceAuthStatuses: {} } }),
}));
vi.mock('@/app/actions/works/quick-create', () => ({ quickCreateWorkAction: vi.fn() }));
vi.mock('@/app/actions/telemetry/funnel', () => ({
    emitFunnelEventAction: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/app/actions/onboarding/generation-status', () => ({
    getWorkGenerationStatusAction: vi.fn(),
}));
// The heavy steps are not under test here; they only have to exist.
vi.mock('./steps/RosterStep', () => ({ RosterStep: () => <div>roster</div> }));
vi.mock('./steps/ProfileStep', () => ({ ProfileStep: () => <div>profile</div> }));
vi.mock('./steps/PluginsCatalogStep', () => ({ PluginsCatalogStep: () => <div>plugins</div> }));
vi.mock('./steps/ConfigStep', () => ({ ConfigStep: () => <div>config</div> }));
vi.mock('./steps/CommunicationStep', () => ({
    CommunicationStep: () => <div>communication</div>,
    SLACK_CONNECTOR_PLUGIN_ID: 'slack-connector',
}));

import { EverWorksOnboardingWizard } from './EverWorksOnboardingWizard';
import type { ConnectSuggestion } from '@/lib/ever-platform/licence-suggestions';

/**
 * The setup wizard on a self-hosted installation: its one optional card,
 * "Connect to Ever Platform". Pinned: the card is never a step and never a
 * gate (the wizard's own Next works with it on screen), "Not now" goes on to
 * the next step at once, and nobody without a suggestion sees a card.
 */
const CATALOG: OnboardingCatalogResponse = {
    ai: [
        {
            choice: 'ever-works',
            title: 'Ever Works AI',
            description: '',
            default: true,
            available: true,
            badges: [],
        },
    ],
    storage: [],
    db: [],
    deploy: [],
    desktop: [],
    plugins: [],
};

const STATE: OnboardingStateResponse = {
    completedAt: null,
    dismissedAt: null,
    state: ONBOARDING_DEFAULT_STATE,
};

const SUGGESTION: ConnectSuggestion = {
    userId: 'admin-1',
    href: '/settings/ever-platform',
    needsOperator: false,
};

function renderWizard(connectSuggestion?: ConnectSuggestion | null) {
    render(
        <EverWorksOnboardingWizard
            open
            initialState={STATE}
            catalog={CATALOG}
            plugins={[]}
            initialConnections={{}}
            initialDeviceAuthStatuses={{}}
            connectSuggestion={connectSuggestion}
            onClose={vi.fn()}
        />,
    );
}

const onWelcome = () => screen.findByText('Welcome to Ever Works');
// The step's own heading (the side navigation names the step too).
const onNextStep = () => screen.findByRole('heading', { name: 'Your AI choice' });

beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState({}, '', '/onboarding');
});

afterEach(() => {
    cleanup();
});

describe('EverWorksOnboardingWizard — the optional "Connect to Ever Platform" card', () => {
    it('is on the Welcome step, and is not a step of its own', async () => {
        renderWizard(SUGGESTION);
        await onWelcome();
        expect(await screen.findByTestId('connect-ever-platform-card')).toBeInTheDocument();
        expect(screen.getByText(/step 1 of/i)).toBeInTheDocument();
        // The same number of steps with and without the card.
        const withCard = screen.getByText(/step 1 of/i).textContent;
        cleanup();
        renderWizard(null);
        await onWelcome();
        expect(screen.getByText(/step 1 of/i).textContent).toBe(withCard);
    });

    it('"Not now" continues to the next step at once', async () => {
        const user = userEvent.setup();
        renderWizard(SUGGESTION);
        await user.click(await screen.findByTestId('connect-ever-platform-not-now'));
        expect(await onNextStep()).toBeInTheDocument();
        expect(screen.getByText(/step 2 of/i)).toBeInTheDocument();

        // Back on Welcome, the card is gone for good.
        await user.click(screen.getByRole('button', { name: 'Back' }));
        await onWelcome();
        await waitFor(() => undefined);
        expect(screen.queryByTestId('connect-ever-platform-card')).toBeNull();
    });

    it("never holds the setup: the wizard's own Next works with the card on screen", async () => {
        const user = userEvent.setup();
        renderWizard(SUGGESTION);
        await screen.findByTestId('connect-ever-platform-card');
        await user.click(screen.getByRole('button', { name: /^Next/ }));
        expect(await onNextStep()).toBeInTheDocument();
    });

    it('nobody without a suggestion sees it (a regular member, Ever cloud, already connected)', async () => {
        renderWizard(null);
        await onWelcome();
        await waitFor(() => undefined);
        expect(screen.queryByTestId('connect-ever-platform-card')).toBeNull();
        cleanup();
        // The prop left out altogether, as every caller written before it does.
        renderWizard(undefined);
        await onWelcome();
        expect(screen.queryByTestId('connect-ever-platform-card')).toBeNull();
    });

    it('a visitor arriving with a prompt gets the quick start, with no card', async () => {
        window.history.replaceState({}, '', '/onboarding#prompt=AI%20robots%20directory');
        renderWizard(SUGGESTION);
        expect(await screen.findByTestId('onboarding-quick-start')).toBeInTheDocument();
        expect(screen.queryByTestId('connect-ever-platform-card')).toBeNull();
    });
});
