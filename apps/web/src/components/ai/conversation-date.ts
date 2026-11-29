/** The words the history lists use for when a conversation last moved. */
export interface ConversationDateLabels {
    today: string;
    yesterday: string;
    daysAgo: (days: number) => string;
}

/**
 * When a conversation last moved, the way the history lists say it: today,
 * yesterday, a few days ago, else its date. Shared by the full History list
 * and the panel header's History menu, so both read alike.
 */
export function formatConversationDate(
    dateStr: string,
    labels: ConversationDateLabels,
    now: Date = new Date(),
): string {
    const date = new Date(dateStr);
    const diffMs = now.getTime() - date.getTime();
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

    if (diffDays <= 0) return labels.today;
    if (diffDays === 1) return labels.yesterday;
    if (diffDays < 7) return labels.daysAgo(diffDays);
    return date.toLocaleDateString();
}
