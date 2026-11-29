'use client';

import { useEffect } from 'react';
import { useTranslations } from 'next-intl';
import { Check, History, List, SquarePen, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils/cn';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { ConversationSummary } from '@/lib/api/conversations';
import { formatConversationDate } from './conversation-date';
import { headerButtonClass } from './conversations/ConversationHeader';

/** How many conversations the menu lists; "All chats" opens the full list. */
export const RECENT_CHATS_LIMIT = 15;

export interface ChatHistoryMenuProps {
    conversations: ConversationSummary[];
    /** The conversation open in the panel, if it has been stored yet. */
    currentConversationId: string | null;
    /** The open conversation has messages, so there is something to delete. */
    hasMessages: boolean;
    isStreaming: boolean;
    onNewChat: () => void;
    onDeleteConversation: (id: string) => void;
    onSelectConversation: (id: string) => void;
    /** The full list, where any conversation can be deleted. */
    onShowAll: () => void;
    /** Read the list again: it may have moved since the panel opened. */
    onRefresh: () => void;
}

/** Mounted only while the menu is open, so the list is read again each time it opens. */
function RefreshOnOpen({ onRefresh }: { onRefresh: () => void }) {
    useEffect(() => {
        onRefresh();
    }, [onRefresh]);
    return null;
}

const menuRowClass = 'gap-2 text-[13px] cursor-pointer';

/**
 * The History (clock) menu in the Ever SI panel's header (one Ever shell,
 * 2026-11-28, as on Ever Teams and Ever Platform): New chat, Delete this
 * conversation (when it has messages), then the recent conversations — the
 * server's own list, newest first, each with when it last moved and a check
 * on the open one. Picking one opens it in the panel.
 */
export function ChatHistoryMenu({
    conversations,
    currentConversationId,
    hasMessages,
    isStreaming,
    onNewChat,
    onDeleteConversation,
    onSelectConversation,
    onShowAll,
    onRefresh,
}: ChatHistoryMenuProps) {
    const t = useTranslations('dashboard.aiChat');
    const label = t('history');
    const recent = conversations.slice(0, RECENT_CHATS_LIMIT);
    const dateLabels = {
        today: t('historyToday'),
        yesterday: t('historyYesterday'),
        daysAgo: (days: number) => t('historyDaysAgo', { days }),
    };
    // Only a stored conversation with messages can be deleted, and not mid-answer.
    const deletableId = hasMessages && !isStreaming ? currentConversationId : null;

    return (
        <div className="shrink-0">
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <button
                        type="button"
                        aria-label={label}
                        title={label}
                        data-testid="chat-history-menu"
                        className={headerButtonClass}
                    >
                        <History className="h-4 w-4" aria-hidden="true" />
                    </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-[min(20rem,calc(100vw-2rem))]">
                    <RefreshOnOpen onRefresh={onRefresh} />
                    <DropdownMenuItem
                        className={menuRowClass}
                        onClick={onNewChat}
                        disabled={isStreaming}
                    >
                        <SquarePen className="h-4 w-4 shrink-0" aria-hidden="true" />
                        {t('newChat')}
                    </DropdownMenuItem>
                    {deletableId !== null && (
                        <DropdownMenuItem
                            className={menuRowClass}
                            onClick={() => onDeleteConversation(deletableId)}
                        >
                            <Trash2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                            {t('deleteConversation')}
                        </DropdownMenuItem>
                    )}
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className="text-xs font-medium text-text-muted dark:text-text-muted-dark">
                        {t('recentChats')}
                    </DropdownMenuLabel>
                    {recent.length === 0 ? (
                        <p
                            data-testid="chat-history-menu-empty"
                            className="px-2 pt-0.5 pb-2 text-[13px] text-text-muted dark:text-text-muted-dark"
                        >
                            {t('historyEmpty')}
                        </p>
                    ) : (
                        <div
                            className="max-h-64 overflow-y-auto"
                            data-testid="chat-history-menu-list"
                        >
                            {recent.map((conversation) => {
                                const isCurrent = conversation.id === currentConversationId;
                                return (
                                    <DropdownMenuItem
                                        key={conversation.id}
                                        className={cn(menuRowClass, isStreaming && 'opacity-50')}
                                        disabled={isStreaming}
                                        aria-current={isCurrent ? true : undefined}
                                        onClick={() => {
                                            if (!isCurrent) onSelectConversation(conversation.id);
                                        }}
                                    >
                                        <span className="min-w-0 flex-1 truncate text-left">
                                            {conversation.title || t('historyUntitled')}
                                        </span>
                                        <span className="shrink-0 text-xs tabular-nums text-text-muted dark:text-text-muted-dark">
                                            {formatConversationDate(
                                                conversation.updatedAt,
                                                dateLabels,
                                            )}
                                        </span>
                                        <Check
                                            className={cn(
                                                'h-4 w-4 shrink-0',
                                                isCurrent ? 'opacity-100' : 'opacity-0',
                                            )}
                                            aria-hidden="true"
                                        />
                                    </DropdownMenuItem>
                                );
                            })}
                        </div>
                    )}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem className={menuRowClass} onClick={onShowAll}>
                        <List className="h-4 w-4 shrink-0" aria-hidden="true" />
                        {t('allChats')}
                    </DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
        </div>
    );
}
