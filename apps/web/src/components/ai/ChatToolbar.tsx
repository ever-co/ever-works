'use client';

import { useTranslations } from 'next-intl';
import { SquarePen, Users, X } from 'lucide-react';
import { ChatProviderSelector } from './ChatProviderSelector';
import { ChatHistoryMenu, type ChatHistoryMenuProps } from './ChatHistoryMenu';
import { headerButtonClass } from './conversations/ConversationHeader';
import type { ProviderOption } from '@/lib/api/types-only';

interface ChatToolbarProps {
    isStreaming: boolean;
    providers: ProviderOption[];
    selectedProvider: string;
    onSelectProvider: (id: string) => void;
    onNewChat: () => void;
    /** Opens the full list of conversations (the History menu's "All chats"). */
    onOpenHistory: () => void;
    /** Opens the participant switcher — talk to one of your Agents instead. */
    onSwitch?: () => void;
    /** The panel's close control: back to the robot button on the sidebar's edge. */
    onClose?: () => void;
    /** The History menu's data and actions (one Ever shell, 2026-11-28). */
    history: Omit<ChatHistoryMenuProps, 'isStreaming' | 'onNewChat' | 'onShowAll'>;
}

/**
 * The Ever SI panel's header (one Ever shell, 2026-11-28, as on Ever Teams and
 * Ever Platform): the title, then the panel's own actions — the participant
 * switcher, the provider, the History (clock) menu, New chat — and Close.
 */
export function ChatToolbar({
    isStreaming,
    providers,
    selectedProvider,
    onSelectProvider,
    onNewChat,
    onOpenHistory,
    onSwitch,
    onClose,
    history,
}: ChatToolbarProps) {
    const t = useTranslations('dashboard.aiChat');

    return (
        <div
            data-testid="chat-panel-header"
            className="flex h-12 shrink-0 items-center gap-1 border-b border-border ps-4 pe-2 dark:border-white/6"
        >
            <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-text dark:text-white">
                {t('panelTitle')}
            </h2>
            <ChatProviderSelector
                providers={providers}
                selectedProvider={selectedProvider}
                isStreaming={isStreaming}
                onSelect={onSelectProvider}
            />
            {onSwitch && (
                <button
                    type="button"
                    onClick={onSwitch}
                    aria-label={t('panel.switch')}
                    title={t('panel.switch')}
                    data-testid="chat-panel-switch"
                    className={headerButtonClass}
                >
                    <Users className="h-4 w-4" aria-hidden="true" />
                </button>
            )}
            <ChatHistoryMenu
                {...history}
                isStreaming={isStreaming}
                onNewChat={onNewChat}
                onShowAll={onOpenHistory}
            />
            <button
                type="button"
                onClick={onNewChat}
                disabled={isStreaming}
                aria-label={t('newChat')}
                title={t('newChat')}
                data-testid="chat-panel-new-chat"
                className={`${headerButtonClass} disabled:cursor-not-allowed disabled:opacity-40`}
            >
                <SquarePen className="h-4 w-4" aria-hidden="true" />
            </button>
            {onClose && (
                <button
                    type="button"
                    onClick={onClose}
                    aria-label={t('panel.close')}
                    title={t('panel.close')}
                    data-testid="chat-panel-close"
                    className={headerButtonClass}
                >
                    <X className="h-4 w-4" aria-hidden="true" />
                </button>
            )}
        </div>
    );
}
