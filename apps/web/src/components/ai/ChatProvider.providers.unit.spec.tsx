import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';

// A fresh translator on every call: that is what a layout revalidation does
// to `useTranslations` (the messages arrive again with the new server tree).
vi.mock('next-intl', () => ({
    useTranslations: () => (key: string) => key,
}));
vi.mock('next/navigation', () => ({
    usePathname: () => '/settings/notifications',
}));

const { getGlobalFormSchema, listConversations, toastError } = vi.hoisted(() => ({
    getGlobalFormSchema: vi.fn(),
    listConversations: vi.fn(),
    toastError: vi.fn(),
}));
vi.mock('@/app/actions/dashboard/generator-form', () => ({
    getGlobalFormSchema: (...args: unknown[]) => getGlobalFormSchema(...args),
}));
vi.mock('@/app/actions/dashboard/conversations', () => ({
    listConversations: (...args: unknown[]) => listConversations(...args),
    getConversation: vi.fn(),
    createConversation: vi.fn(),
    deleteConversation: vi.fn(),
    updateConversationModel: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn() } }));

import { ChatProvider } from './ChatProvider';

describe('ChatProvider — the AI provider list', () => {
    afterEach(() => {
        getGlobalFormSchema.mockReset();
        listConversations.mockReset();
        toastError.mockReset();
        localStorage.clear();
    });

    it('is read once on mount, not again when a re-render brings a new translator', async () => {
        // Next runs server actions one at a time: a re-read here after every
        // revalidating action (a notification-matrix save, a disconnect) would
        // queue in front of whatever the person does next.
        getGlobalFormSchema.mockResolvedValue({ success: true, data: { providers: { ai: [] } } });
        listConversations.mockResolvedValue({ conversations: [] });

        const { rerender } = render(
            <ChatProvider>
                <span>one</span>
            </ChatProvider>,
        );
        await act(async () => {});
        rerender(
            <ChatProvider>
                <span>two</span>
            </ChatProvider>,
        );
        rerender(
            <ChatProvider>
                <span>three</span>
            </ChatProvider>,
        );
        await act(async () => {});

        expect(getGlobalFormSchema).toHaveBeenCalledTimes(1);
    });

    it('still says so when the list cannot be read', async () => {
        getGlobalFormSchema.mockResolvedValue({ success: false, error: 'down' });
        listConversations.mockResolvedValue({ conversations: [] });

        render(
            <ChatProvider>
                <span>child</span>
            </ChatProvider>,
        );
        await act(async () => {});

        expect(toastError).toHaveBeenCalledWith('providersError');
    });
});
