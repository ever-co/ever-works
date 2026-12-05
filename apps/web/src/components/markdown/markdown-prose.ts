import { cn } from '@/lib/utils/cn';

/**
 * The typography of rendered Markdown: what `MarkdownContent` puts around a
 * description on the detail pages, and what `MarkdownField`'s rich editor
 * uses, so the text looks the same while it is written as when it is read.
 */
export const MARKDOWN_BLOCK_CLASS = cn(
    'prose dark:prose-invert max-w-none break-words',
    'text-text-secondary dark:text-text-secondary-dark',
    'prose-p:my-2 prose-p:leading-relaxed',
    // No outer margin on the first / last block, so the text lines up with its container.
    '[&>:first-child]:mt-0 [&>:last-child]:mb-0',
    'prose-p:text-text-secondary dark:prose-p:text-text-secondary-dark',
    'prose-li:text-text-secondary dark:prose-li:text-text-secondary-dark',
    'prose-headings:text-text dark:prose-headings:text-text-dark prose-headings:font-semibold',
    'prose-headings:mt-4 prose-headings:mb-1.5',
    'prose-strong:text-text dark:prose-strong:text-text-dark prose-strong:font-semibold',
    'prose-ul:my-2 prose-ol:my-2 prose-li:my-0.5 prose-li:marker:text-text-muted',
    'prose-code:px-1 prose-code:py-0.5 prose-code:rounded prose-code:font-normal',
    'prose-code:bg-black/5 dark:prose-code:bg-white/10',
    'prose-code:text-text dark:prose-code:text-text-dark',
    'prose-code:before:content-none prose-code:after:content-none',
    'prose-pre:my-2 prose-pre:rounded-md prose-pre:border prose-pre:border-border/60 dark:prose-pre:border-border-dark/60',
    'prose-pre:bg-black/5 dark:prose-pre:bg-white/5',
    'prose-pre:text-text dark:prose-pre:text-text-dark',
    'prose-table:my-2',
    'prose-th:px-2 prose-th:py-1 prose-th:border prose-th:border-border dark:prose-th:border-border-dark',
    'prose-th:bg-surface-secondary dark:prose-th:bg-surface-secondary-dark',
    'prose-td:px-2 prose-td:py-1 prose-td:border prose-td:border-border dark:prose-td:border-border-dark',
    'prose-a:text-primary prose-a:font-medium prose-a:no-underline hover:prose-a:underline',
    'prose-blockquote:my-2 prose-blockquote:font-normal prose-blockquote:not-italic',
    'prose-blockquote:border-l-primary/30 prose-blockquote:text-text-muted dark:prose-blockquote:text-text-muted-dark',
    'prose-hr:my-3 prose-hr:border-border dark:prose-hr:border-border-dark',
    'prose-img:my-2 prose-img:rounded-md',
);
