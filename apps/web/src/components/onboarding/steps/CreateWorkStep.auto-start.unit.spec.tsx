import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/i18n/navigation', () => ({
    Link: ({
        href,
        children,
        ...rest
    }: {
        href: string;
        children: React.ReactNode;
    } & Record<string, unknown>) => (
        <a href={href} {...rest}>
            {children}
        </a>
    ),
}));

import { CreateWorkStep } from './CreateWorkStep';

const WORK = {
    workId: 'w-1',
    workSlug: 'ai-robots',
    workName: 'AI robots directory',
    generationHistoryId: 'h-1',
};

const generating = vi.fn().mockResolvedValue({ ok: true, status: { status: 'generating' } });

/** Lets the deferred start, its promise and the console's first poll settle. */
async function settle() {
    await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
    });
}

afterEach(() => {
    cleanup();
});

describe('CreateWorkStep — autoStart (a visitor who pressed Start on the home page)', () => {
    it('starts the generation once, without "Generate now" being pressed', async () => {
        const onQuickCreate = vi.fn().mockResolvedValue(WORK);
        render(
            <CreateWorkStep
                onLeave={vi.fn()}
                prompt="  AI robots directory  "
                onQuickCreate={onQuickCreate}
                fetchWorkStatus={generating}
                autoStart
            />,
        );

        await waitFor(() => expect(onQuickCreate).toHaveBeenCalledTimes(1));
        expect(onQuickCreate).toHaveBeenCalledWith('AI robots directory');
        expect(await screen.findByTestId('onboarding-console-open-work')).toBeInTheDocument();
        await settle();
        expect(onQuickCreate).toHaveBeenCalledTimes(1);
    });

    it('waits for "Generate now" when autoStart is off, as before', async () => {
        const onQuickCreate = vi.fn().mockResolvedValue(WORK);
        render(
            <CreateWorkStep
                onLeave={vi.fn()}
                prompt="AI robots directory"
                onQuickCreate={onQuickCreate}
                fetchWorkStatus={generating}
            />,
        );

        await settle();
        expect(onQuickCreate).not.toHaveBeenCalled();
        expect(screen.getByTestId('onboarding-generate-now')).toBeEnabled();
    });

    it('starts nothing without a prompt', async () => {
        const onQuickCreate = vi.fn().mockResolvedValue(WORK);
        render(
            <CreateWorkStep
                onLeave={vi.fn()}
                prompt="   "
                onQuickCreate={onQuickCreate}
                fetchWorkStatus={generating}
                autoStart
            />,
        );

        await settle();
        expect(onQuickCreate).not.toHaveBeenCalled();
        expect(screen.getByRole('link', { name: /create your first work/i })).toBeInTheDocument();
    });

    it('does not start again when "Generate now" was pressed first', async () => {
        const onQuickCreate = vi.fn().mockResolvedValue(WORK);
        render(
            <CreateWorkStep
                onLeave={vi.fn()}
                prompt="AI robots directory"
                onQuickCreate={onQuickCreate}
                fetchWorkStatus={generating}
                autoStart
            />,
        );
        // Pressed in the same task as the render, before the deferred start runs.
        fireEvent.click(screen.getByTestId('onboarding-generate-now'));

        await settle();
        expect(onQuickCreate).toHaveBeenCalledTimes(1);
    });

    it('shows a refused start like a pressed one, and "Try again" still starts it', async () => {
        const onQuickCreate = vi
            .fn()
            .mockRejectedValueOnce(new Error('captcha verification failed'))
            .mockResolvedValueOnce(WORK);
        render(
            <CreateWorkStep
                onLeave={vi.fn()}
                prompt="AI robots directory"
                onQuickCreate={onQuickCreate}
                fetchWorkStatus={generating}
                autoStart
            />,
        );

        const alert = await screen.findByTestId('onboarding-generate-error');
        expect(alert.textContent).toBe('captcha verification failed');
        expect(screen.getByText('We could not start the generation')).toBeInTheDocument();
        await settle();
        expect(onQuickCreate).toHaveBeenCalledTimes(1);

        await userEvent.click(screen.getByTestId('onboarding-console-retry'));

        await waitFor(() => expect(onQuickCreate).toHaveBeenCalledTimes(2));
        expect(await screen.findByTestId('onboarding-console-open-work')).toBeInTheDocument();
    });
});
