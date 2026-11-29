'use client';

import { useState } from 'react';
import { useChatContext } from './ChatProvider';
import { useDemoErrorMessage } from '@/lib/demo/use-demo-error-message';
import { ChatToolbar } from './ChatToolbar';
import { ChatMessages } from './ChatMessages';
import { ChatInput } from './ChatInput';
import { ChatWelcome } from './ChatWelcome';
import { ChatHistory } from './ChatHistory';
import { CanvasProvider } from './canvas/CanvasProvider';
import { CanvasBridge } from './canvas/CanvasBridge';
import { CanvasOverlay } from './canvas/CanvasOverlay';
import { AgentConversation } from './conversations/AgentConversation';
import type { ConversationKind } from '@ever-works/contracts';

export interface ChatInterfaceProps {
    /**
     * A named Conversation with an Agent. Absent (every existing caller),
     * this is the AI assistant's thread, rendered exactly as before.
     */
    kind?: ConversationKind;
    /** Opens the docked panel's participant switcher from the assistant's toolbar. */
    onSwitch?: () => void;
    /** The panel's close control, in the assistant's header. */
    onClose?: () => void;
}

export function ChatInterface({ kind, onSwitch, onClose }: ChatInterfaceProps = {}) {
    // The Conversation's id and participant are read from `ChatProvider`, so
    // the view stays mounted while a first message creates the Conversation.
    if (kind) return <AgentConversation />;
    return <AssistantChatInterface onSwitch={onSwitch} onClose={onClose} />;
}

function AssistantChatInterface({
    onSwitch,
    onClose,
}: {
    onSwitch?: () => void;
    onClose?: () => void;
}) {
    const {
        messages,
        status,
        error,
        sendMessage,
        resetChat,
        stop,
        providers,
        selectedProvider,
        setSelectedProvider,
        conversations,
        conversationId,
        loadConversation,
        deleteConv,
        refreshConversations,
    } = useChatContext();

    const demoErrorMessage = useDemoErrorMessage();
    const [showHistory, setShowHistory] = useState(false);
    const isStreaming = status === 'streaming' || status === 'submitted';

    if (showHistory) {
        return <ChatHistory onClose={() => setShowHistory(false)} />;
    }

    return (
        <CanvasProvider>
            <div className="flex flex-col h-full min-h-0">
                <ChatToolbar
                    isStreaming={isStreaming}
                    providers={providers}
                    selectedProvider={selectedProvider}
                    onSelectProvider={setSelectedProvider}
                    onNewChat={resetChat}
                    onOpenHistory={() => setShowHistory(true)}
                    onSwitch={onSwitch}
                    onClose={onClose}
                    history={{
                        conversations,
                        currentConversationId: conversationId,
                        hasMessages: messages.length > 0,
                        onDeleteConversation: (id) => void deleteConv(id),
                        onSelectConversation: (id) => void loadConversation(id),
                        onRefresh: refreshConversations,
                    }}
                />

                {messages.length === 0 ? (
                    <ChatWelcome onSuggestion={sendMessage} />
                ) : (
                    <ChatMessages messages={messages} isStreaming={isStreaming} />
                )}

                {error && (
                    <div className="px-4 py-2 text-xs text-danger bg-danger/5 border-t border-danger/10">
                        {demoErrorMessage(error) ?? error.message}
                    </div>
                )}

                <ChatInput isStreaming={isStreaming} onSubmit={sendMessage} onStop={stop} />
            </div>

            {/* Side canvas: opened by the agent's render_* tools (charts/tables/details). */}
            <CanvasBridge messages={messages} />
            <CanvasOverlay />
        </CanvasProvider>
    );
}
