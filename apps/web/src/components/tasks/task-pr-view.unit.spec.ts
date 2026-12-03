import { describe, expect, it } from 'vitest';
import type { Task } from '@/lib/api/tasks';
import { resolveBranchPrView } from './task-pr-view';

const view = (branchState: Task['branchState'], prState: Task['prState'], prNumber = 96) =>
    resolveBranchPrView({ branchState, prState, prNumber });

describe('resolveBranchPrView', () => {
    it('reads a closed pull request on a pr-open branch as closed, keeping the number', () => {
        expect(view('pr-open', 'closed')).toEqual({
            state: 'pr-closed',
            suffix: 'closed',
            showPr: true,
        });
    });

    it('reads a merged pull request as merged unless the branch is conflicted or finished', () => {
        for (const branchState of ['pr-open', 'pushed', 'created', null] as const) {
            expect(view(branchState, 'merged').state).toBe('merged');
        }
        for (const branchState of ['conflict', 'discarded', 'cleaned'] as const) {
            expect(view(branchState, 'merged').state).toBe(branchState);
        }
    });

    it('reads not_found as its own state on a pr-open branch', () => {
        expect(view('pr-open', 'not_found')).toEqual({
            state: 'pr-not-found',
            suffix: 'not found',
            showPr: true,
        });
    });

    it.each([null, 'open', 'draft'] as const)(
        'keeps the branchState reading for prState %s',
        (prState) => {
            expect(view('pr-open', prState)).toEqual({
                state: 'pr-open',
                suffix: null,
                showPr: true,
            });
            expect(view('pushed', prState)).toEqual({
                state: 'pushed',
                suffix: null,
                showPr: false,
            });
        },
    );

    it('shows no pull request without a number', () => {
        const result = resolveBranchPrView({
            branchState: 'pr-open',
            prState: 'closed',
            prNumber: null,
        });
        expect(result.showPr).toBe(false);
    });
});
