import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('next-intl', () => ({
    useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
        vars ? `${key}:${JSON.stringify(vars)}` : key,
}));

const toastSuccess = vi.fn();
const toastError = vi.fn();
vi.mock('sonner', () => ({
    toast: {
        success: (...args: unknown[]) => toastSuccess(...args),
        error: (...args: unknown[]) => toastError(...args),
    },
}));

const refresh = vi.fn();
vi.mock('@/i18n/navigation', () => ({
    useRouter: () => ({ refresh, push: vi.fn() }),
    Link: ({ children }: { children?: React.ReactNode }) => <a>{children}</a>,
}));

const pauseWorkAction = vi.fn();
const resumeWorkAction = vi.fn();
vi.mock('@/app/actions/dashboard/works', () => ({
    pauseWorkAction: (...args: unknown[]) => pauseWorkAction(...args),
    resumeWorkAction: (...args: unknown[]) => resumeWorkAction(...args),
}));

import { WorkPauseControl } from './WorkPauseControl';

/**
 * Work pause — the header control: Pause asks first (with an optional note),
 * Resume acts at once and says how many held runs went out.
 */
describe('WorkPauseControl', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        pauseWorkAction.mockResolvedValue({
            success: true,
            result: { paused: true, changed: true },
        });
        resumeWorkAction.mockResolvedValue({
            success: true,
            result: { paused: false, changed: true, releasedCount: 2 },
        });
    });

    it('pauses with the note after the confirmation', async () => {
        const user = userEvent.setup();
        render(<WorkPauseControl workId="work-1" workName="Awesome AI" paused={false} />);

        await user.click(screen.getByTestId('work-pause'));
        expect(pauseWorkAction).not.toHaveBeenCalled();
        await user.type(screen.getByTestId('work-pause-reason'), '  out of credits ');
        await user.click(screen.getByTestId('confirm-work-pause'));

        await waitFor(() =>
            expect(pauseWorkAction).toHaveBeenCalledWith('work-1', 'out of credits'),
        );
        expect(toastSuccess).toHaveBeenCalledWith('pausedToast:{"name":"Awesome AI"}');
        expect(refresh).toHaveBeenCalled();
    });

    it('pauses without a note', async () => {
        const user = userEvent.setup();
        render(<WorkPauseControl workId="work-1" workName="Awesome AI" paused={false} />);
        await user.click(screen.getByTestId('work-pause'));
        await user.click(screen.getByTestId('confirm-work-pause'));
        await waitFor(() => expect(pauseWorkAction).toHaveBeenCalledWith('work-1', undefined));
    });

    it('shows the error and keeps the Work as it was when pausing fails', async () => {
        pauseWorkAction.mockResolvedValue({ success: false, error: 'Forbidden' });
        const user = userEvent.setup();
        render(<WorkPauseControl workId="work-1" workName="Awesome AI" paused={false} />);
        await user.click(screen.getByTestId('work-pause'));
        await user.click(screen.getByTestId('confirm-work-pause'));
        await waitFor(() => expect(toastError).toHaveBeenCalledWith('Forbidden'));
        expect(refresh).not.toHaveBeenCalled();
    });

    it('resumes at once and reports the released runs', async () => {
        const user = userEvent.setup();
        render(<WorkPauseControl workId="work-1" workName="Awesome AI" paused />);
        expect(screen.queryByTestId('work-pause')).toBeNull();
        await user.click(screen.getByTestId('work-resume'));
        await waitFor(() => expect(resumeWorkAction).toHaveBeenCalledWith('work-1'));
        expect(toastSuccess).toHaveBeenCalledWith(
            'resumedToastReleased:{"name":"Awesome AI","count":2}',
        );
        expect(refresh).toHaveBeenCalled();
    });

    it('says plainly when nothing was held', async () => {
        resumeWorkAction.mockResolvedValue({
            success: true,
            result: { paused: false, changed: true, releasedCount: 0 },
        });
        const user = userEvent.setup();
        render(<WorkPauseControl workId="work-1" workName="Awesome AI" paused />);
        await user.click(screen.getByTestId('work-resume'));
        await waitFor(() =>
            expect(toastSuccess).toHaveBeenCalledWith('resumedToast:{"name":"Awesome AI"}'),
        );
    });
});
