'use client';

import { memo, useId } from 'react';
import { useTranslations } from 'next-intl';
import { MarkdownField } from '@/components/markdown/MarkdownField';

interface MarkdownBodyFieldProps {
    value: string;
    onChange: (value: string) => void;
    disabled?: boolean;
    rows?: number;
    label?: string;
    placeholder?: string;
    help?: string;
}

/**
 * An item's Markdown body (Add Item and Edit Item): the shared
 * `MarkdownField`, rich text or Markdown, saved as Markdown. The rich editor
 * is its own preview; a body with Markdown it cannot keep (a table, raw HTML…)
 * opens as Markdown.
 */
export const MarkdownBodyField = memo(function MarkdownBodyField({
    value,
    onChange,
    disabled,
    rows = 10,
    label,
    placeholder,
    help,
}: MarkdownBodyFieldProps) {
    const t = useTranslations('dashboard.workDetail.items.addModal');
    const id = useId();

    return (
        <MarkdownField
            id={`${id}-markdown-body`}
            label={label ?? t('markdown')}
            value={value}
            onChange={onChange}
            disabled={disabled}
            rows={rows}
            placeholder={placeholder ?? t('markdownPlaceholder')}
            hint={help ?? t('markdownHelp')}
            data-testid="item-markdown-body"
        />
    );
});
