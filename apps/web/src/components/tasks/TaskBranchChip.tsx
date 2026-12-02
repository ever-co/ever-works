'use client';

import { cn } from '@/lib/utils/cn';
import type { Task } from '@/lib/api/tasks';
import { safePrUrl } from './TaskPrPill';
import { branchViewTone, resolveBranchPrView } from './task-pr-view';

/**
 * Wave 2 M7 — compact branch chip for Task kanban cards.
 *
 * Rendered only when `task.branchRef` is set. Colour tracks
 * `branchState`: gray = created/pushed (and terminal
 * discarded/cleaned), blue = pr-open (links to the PR when known),
 * red = conflict, green = merged. A `pr-open` branch whose cached
 * `prState` says closed / not_found is muted ("#96 closed"), and a merged
 * `prState` reads green (see `task-pr-view`).
 */

/** "task/t-42-9f3c1a2b" → "t-42-9f3c1a2b" (last path segment). */
export function branchShortName(branchRef: string): string {
    const segments = branchRef.split('/').filter(Boolean);
    return segments.length > 0 ? segments[segments.length - 1] : branchRef;
}

export function TaskBranchChip({ task }: { task: Task }) {
    if (!task.branchRef) return null;

    const view = resolveBranchPrView(task);
    const tone = branchViewTone(view.state);
    const showPr = view.showPr;
    const prLabel = `#${task.prNumber}${view.suffix ? ` ${view.suffix}` : ''}`;
    // C-12: agent / provider-written, so only a plain `https:` URL becomes a link.
    const prHref = safePrUrl(task.prUrl);

    return (
        <span
            data-testid="task-branch-chip"
            title={task.branchRef}
            className={cn(
                'inline-flex items-center gap-1 max-w-full text-[10px] font-mono px-1.5 py-0.5 rounded',
                tone,
            )}
        >
            <span className="truncate">⎇ {branchShortName(task.branchRef)}</span>
            {showPr &&
                (prHref ? (
                    <a
                        href={prHref}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        className="shrink-0 underline hover:opacity-80"
                        data-testid="task-branch-chip-pr-link"
                    >
                        {prLabel}
                    </a>
                ) : (
                    <span className="shrink-0">{prLabel}</span>
                ))}
        </span>
    );
}
