import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { Task } from '@/lib/api/tasks';
import { TaskBranchChip } from './TaskBranchChip';

/**
 * C-12 (stored XSS): the kanban card's branch chip links its pull request from
 * `prUrl`, which an agent run / provider response writes. Only a plain `https:` URL
 * (`safePrUrl`) becomes a link; anything else keeps the number as inert text.
 */
const make = (prUrl: string | null) =>
    ({
        id: 't1',
        branchRef: 'task/t-1-add-field-x',
        branchState: 'pr-open',
        prNumber: 10,
        prUrl,
    }) as unknown as Task;

/**
 * A pull request closed without merging leaves `branchState` at `pr-open`; the
 * cached provider `prState` is what says it is no longer live.
 */
describe('TaskBranchChip - the cached prState decides how the pull request reads', () => {
    const PR_URL = 'https://github.com/acme/repo/pull/96';
    const withPr = (overrides: Record<string, unknown>) =>
        ({
            id: 't1',
            branchRef: 'task/t-1-add-field-x',
            branchState: 'pr-open',
            prNumber: 96,
            prUrl: PR_URL,
            ...overrides,
        }) as unknown as Task;
    const chip = () => screen.getByTestId('task-branch-chip');

    it('shows a closed (unmerged) pull request muted, with "closed" and a link that stays', () => {
        render(<TaskBranchChip task={withPr({ prState: 'closed' })} />);

        expect(chip().textContent).toContain('#96 closed');
        expect(chip().className).not.toContain('bg-blue-100');
        expect(chip().className).toContain('text-slate-500');
        expect(screen.getByTestId('task-branch-chip-pr-link').getAttribute('href')).toBe(PR_URL);
    });

    it('shows a merged prState as merged (green) though branchState never moved', () => {
        render(<TaskBranchChip task={withPr({ prState: 'merged' })} />);

        expect(chip().textContent).toContain('#96 merged');
        expect(chip().className).toContain('bg-emerald-100');
        expect(chip().className).not.toContain('bg-blue-100');
    });

    it('gives not_found its own muted state and never reads as open', () => {
        render(<TaskBranchChip task={withPr({ prState: 'not_found' })} />);

        expect(chip().textContent).toContain('#96 not found');
        expect(chip().className).not.toContain('bg-blue-100');
        expect(chip().className).toContain('text-slate-500');
    });

    it.each([null, undefined, 'open', 'draft'])(
        'keeps today\'s open reading for prState %s',
        (prState) => {
            render(<TaskBranchChip task={withPr({ prState })} />);

            expect(chip().className).toContain('bg-blue-100');
            expect(screen.getByTestId('task-branch-chip-pr-link').textContent).toBe('#96');
        },
    );

    it('does not turn a closed prState into a PR link on a branch that never opened one', () => {
        render(<TaskBranchChip task={withPr({ branchState: 'pushed', prState: 'closed' })} />);

        expect(screen.queryByTestId('task-branch-chip-pr-link')).toBeNull();
        expect(chip().textContent).not.toContain('#96');
    });

    it('keeps a conflict red even when a stale prState says closed', () => {
        render(<TaskBranchChip task={withPr({ branchState: 'conflict', prState: 'closed' })} />);

        expect(chip().className).toContain('bg-red-100');
    });

    it('keeps the text-only number for a closed pull request with a hostile URL', () => {
        const { container } = render(
            <TaskBranchChip task={withPr({ prState: 'closed', prUrl: 'javascript:alert(1)' })} />,
        );

        expect(container.querySelector('a')).toBeNull();
        expect(chip().textContent).toContain('#96 closed');
    });
});

describe('TaskBranchChip - C-12: a hostile prUrl never becomes a clickable link', () => {
    it.each([
        'javascript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'vbscript:msgbox(1)',
        'https://user:pw@evil.invalid/pull/1',
    ])('keeps #10 as text for %j', (prUrl) => {
        const { container } = render(<TaskBranchChip task={make(prUrl)} />);

        expect(screen.queryByTestId('task-branch-chip-pr-link')).toBeNull();
        expect(container.querySelector('a')).toBeNull();
        expect(screen.getByTestId('task-branch-chip').textContent).toContain('#10');
    });

    it('control: links a plain https pull request URL', () => {
        render(<TaskBranchChip task={make('https://github.com/acme/repo/pull/10')} />);

        expect(screen.getByTestId('task-branch-chip-pr-link').getAttribute('href')).toBe(
            'https://github.com/acme/repo/pull/10',
        );
    });
});
