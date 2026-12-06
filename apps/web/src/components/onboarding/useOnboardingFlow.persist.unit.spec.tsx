import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import {
    ONBOARDING_DEFAULT_STATE,
    type OnboardingCatalogResponse,
    type OnboardingStateResponse,
} from '@ever-works/contracts/api';
import { useOnboardingFlow } from './useOnboardingFlow';

const catalog = {
    ai: [],
    storage: [],
    db: [],
    deploy: [],
    desktop: [],
    plugins: [],
} as unknown as OnboardingCatalogResponse;

function mount(initial: OnboardingStateResponse) {
    const patchState = vi.fn(async () => undefined);
    const hook = renderHook(() =>
        useOnboardingFlow({
            initial,
            catalog,
            patchState,
            trackEvent: () => undefined,
            onClose: () => undefined,
            markCompleted: () => undefined,
        }),
    );
    return { patchState, hook };
}

describe('useOnboardingFlow — saving the wizard state', () => {
    it('writes nothing on mount: the state it starts from is the one the server sent', () => {
        // The dashboard mounts the wizard, closed, on every page. A write here
        // went first in each page's server-action queue (Next runs them one at
        // a time), so everything else on the page waited behind it.
        const { patchState, hook } = mount({
            completedAt: null,
            dismissedAt: '2026-12-01T00:00:00.000Z',
            state: { ...ONBOARDING_DEFAULT_STATE, lastStep: 2 },
        });
        hook.rerender();

        expect(patchState).not.toHaveBeenCalled();
    });

    it('writes once the person changes something, and not again for the same state', () => {
        const { patchState, hook } = mount({
            completedAt: null,
            dismissedAt: null,
            state: ONBOARDING_DEFAULT_STATE,
        });

        act(() => hook.result.current.setPrompt('A directory of AI robots'));
        hook.rerender();

        expect(patchState).toHaveBeenCalledTimes(1);
        expect(patchState).toHaveBeenCalledWith({
            state: expect.objectContaining({ prompt: 'A directory of AI robots' }),
        });
    });
});
