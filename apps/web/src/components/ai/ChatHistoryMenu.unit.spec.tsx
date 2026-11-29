import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ConversationSummary } from '@/lib/api/conversations';
import { ChatHistoryMenu, RECENT_CHATS_LIMIT, type ChatHistoryMenuProps } from './ChatHistoryMenu';
import { formatConversationDate } from './conversation-date';

/**
 * One Ever shell (2026-11-28): the History (clock) menu in the Ever SI panel's
 * header — New chat, Delete this conversation (only when it has messages),
 * then the recent conversations with when each last moved and a check on the
 * open one, then "All chats".
 */

vi.mock('next-intl', () => ({
    useTranslations: () => (key: string, values?: Record<string, unknown>) =>
        values && 'days' in values ? `${key}:${String(values.days)}` : key,
}));
// The header's shared button look lives beside a component that links pages.
vi.mock('@/i18n/navigation', () => ({
    Link: ({ children }: { children: React.ReactNode }) => children,
}));

const NOW = new Date();

function daysAgo(days: number): string {
    return new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

function conversation(
    id: string,
    title: string | undefined,
    updatedAt: string,
): ConversationSummary {
    return { id, title, createdAt: updatedAt, updatedAt };
}

function renderMenu(overrides: Partial<ChatHistoryMenuProps> = {}) {
    const props: ChatHistoryMenuProps = {
        conversations: [
            conversation('c1', 'Plan the launch', daysAgo(0)),
            conversation('c2', undefined, daysAgo(1)),
            conversation('c3', 'Old idea', daysAgo(3)),
        ],
        currentConversationId: 'c1',
        hasMessages: true,
        isStreaming: false,
        onNewChat: vi.fn(),
        onDeleteConversation: vi.fn(),
        onSelectConversation: vi.fn(),
        onShowAll: vi.fn(),
        onRefresh: vi.fn(),
        ...overrides,
    };
    render(<ChatHistoryMenu {...props} />);
    return props;
}

function openMenu() {
    fireEvent.click(screen.getByTestId('chat-history-menu'));
}

describe('ChatHistoryMenu', () => {
    it('is a clock button named "History" that reads the list again each time it opens', () => {
        const props = renderMenu();
        const trigger = screen.getByTestId('chat-history-menu');
        expect(trigger).toHaveAccessibleName('history');
        expect(props.onRefresh).not.toHaveBeenCalled();
        openMenu();
        expect(props.onRefresh).toHaveBeenCalledTimes(1);
    });

    it('lists New chat, Delete this conversation, the recent chats and All chats, in that order', () => {
        renderMenu();
        openMenu();
        const items = screen.getAllByRole('menuitem').map((item) => item.textContent?.trim());
        expect(items[0]).toBe('newChat');
        expect(items[1]).toBe('deleteConversation');
        expect(items.at(-1)).toBe('allChats');
        expect(screen.getByText('recentChats')).toBeInTheDocument();
    });

    it('shows each recent chat with its title (or "Untitled") and when it last moved', () => {
        renderMenu();
        openMenu();
        const list = screen.getByTestId('chat-history-menu-list');
        const rows = within(list).getAllByRole('menuitem');
        expect(rows).toHaveLength(3);
        expect(rows[0]).toHaveTextContent('Plan the launch');
        expect(rows[0]).toHaveTextContent('historyToday');
        expect(rows[1]).toHaveTextContent('historyUntitled');
        expect(rows[1]).toHaveTextContent('historyYesterday');
        expect(rows[2]).toHaveTextContent('Old idea');
        expect(rows[2]).toHaveTextContent('historyDaysAgo:3');
    });

    it('marks the open conversation and opens another one when picked', () => {
        const props = renderMenu();
        openMenu();
        const rows = within(screen.getByTestId('chat-history-menu-list')).getAllByRole('menuitem');
        expect(rows[0]).toHaveAttribute('aria-current', 'true');
        expect(rows[1]).not.toHaveAttribute('aria-current');

        fireEvent.click(rows[0]);
        expect(props.onSelectConversation).not.toHaveBeenCalled();

        openMenu();
        fireEvent.click(
            within(screen.getByTestId('chat-history-menu-list')).getAllByRole('menuitem')[2],
        );
        expect(props.onSelectConversation).toHaveBeenCalledWith('c3');
    });

    it('deletes the open conversation, starts a new chat, and opens the full list', () => {
        const props = renderMenu();
        openMenu();
        fireEvent.click(screen.getByRole('menuitem', { name: 'deleteConversation' }));
        expect(props.onDeleteConversation).toHaveBeenCalledWith('c1');

        openMenu();
        fireEvent.click(screen.getByRole('menuitem', { name: 'newChat' }));
        expect(props.onNewChat).toHaveBeenCalledTimes(1);

        openMenu();
        fireEvent.click(screen.getByRole('menuitem', { name: 'allChats' }));
        expect(props.onShowAll).toHaveBeenCalledTimes(1);
    });

    it('offers no delete for a conversation without messages', () => {
        renderMenu({ hasMessages: false });
        openMenu();
        expect(screen.queryByRole('menuitem', { name: 'deleteConversation' })).toBeNull();
    });

    it('offers no delete while Ever SI answers, and New chat waits too', () => {
        renderMenu({ isStreaming: true });
        openMenu();
        expect(screen.queryByRole('menuitem', { name: 'deleteConversation' })).toBeNull();
        expect(screen.getByRole('menuitem', { name: 'newChat' })).toBeDisabled();
    });

    it('offers no delete for a conversation not stored yet', () => {
        renderMenu({ currentConversationId: null });
        openMenu();
        expect(screen.queryByRole('menuitem', { name: 'deleteConversation' })).toBeNull();
    });

    it('says so when there are no conversations yet', () => {
        renderMenu({ conversations: [], currentConversationId: null, hasMessages: false });
        openMenu();
        expect(screen.getByTestId('chat-history-menu-empty')).toHaveTextContent('historyEmpty');
        expect(screen.queryByTestId('chat-history-menu-list')).toBeNull();
    });

    it(`lists at most ${RECENT_CHATS_LIMIT} chats; "All chats" has the rest`, () => {
        renderMenu({
            conversations: Array.from({ length: RECENT_CHATS_LIMIT + 5 }, (_, index) =>
                conversation(`c${index}`, `Chat ${index}`, daysAgo(0)),
            ),
        });
        openMenu();
        expect(
            within(screen.getByTestId('chat-history-menu-list')).getAllByRole('menuitem'),
        ).toHaveLength(RECENT_CHATS_LIMIT);
    });
});

describe('formatConversationDate', () => {
    const labels = {
        today: 'today',
        yesterday: 'yesterday',
        daysAgo: (days: number) => `${days} days ago`,
    };
    const now = new Date('2026-11-28T12:00:00Z');

    it('says today, yesterday, then days ago within the week', () => {
        expect(formatConversationDate('2026-11-28T08:00:00Z', labels, now)).toBe('today');
        expect(formatConversationDate('2026-11-27T08:00:00Z', labels, now)).toBe('yesterday');
        expect(formatConversationDate('2026-11-24T08:00:00Z', labels, now)).toBe('4 days ago');
    });

    it('gives the date after a week, and "today" for a clock slightly ahead', () => {
        const old = '2026-11-01T08:00:00Z';
        expect(formatConversationDate(old, labels, now)).toBe(new Date(old).toLocaleDateString());
        expect(formatConversationDate('2026-11-28T13:00:00Z', labels, now)).toBe('today');
    });
});
