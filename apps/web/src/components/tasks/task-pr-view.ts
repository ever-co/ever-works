import type { Task, TaskBranchState } from '@/lib/api/tasks';

/**
 * What the board chip and the Task page's branch panel say about a Task's
 * pull request.
 *
 * `branchState` only ever moves to `merged` (a close without merging leaves it
 * at `pr-open`), while the cached provider state `prState` also knows about
 * `closed`, `merged` and `not_found`. A branch that claims `pr-open` is
 * therefore checked against `prState` — the same reading the server uses for
 * "open means open" — so a closed pull request no longer looks live.
 *
 * Nothing here writes or changes `branchState`; this is display only.
 * `prState` null / `open` / `draft` keep the `branchState` reading as it was.
 */

/** The display states: every `branchState`, plus the two a `prState` adds. */
export type BranchPrViewState = TaskBranchState | 'pr-closed' | 'pr-not-found';

export interface BranchPrView {
    /** The state to name in the panel's state pill; null when the Task has none. */
    state: BranchPrViewState | null;
    /** Short word after the PR number (`#96 closed`); null when the PR reads as live or absent. */
    suffix: 'closed' | 'merged' | 'not found' | null;
    /** The PR number should be shown (and linked) beside the branch. */
    showPr: boolean;
}

/** A merged pull request overrides a branch that is still on its way to one. */
const MERGE_OVERRIDABLE: ReadonlySet<TaskBranchState> = new Set<TaskBranchState>([
    'created',
    'pushed',
    'pr-open',
]);

export function resolveBranchPrView(
    task: Pick<Task, 'branchState' | 'prState' | 'prNumber'>,
): BranchPrView {
    const branchState = task.branchState ?? null;
    const hasNumber = task.prNumber != null;

    if (task.prState === 'merged' && (branchState === null || MERGE_OVERRIDABLE.has(branchState))) {
        return { state: 'merged', suffix: 'merged', showPr: hasNumber };
    }
    if (branchState === 'pr-open') {
        if (task.prState === 'closed') {
            return { state: 'pr-closed', suffix: 'closed', showPr: hasNumber };
        }
        if (task.prState === 'not_found') {
            return { state: 'pr-not-found', suffix: 'not found', showPr: hasNumber };
        }
    }
    return { state: branchState, suffix: null, showPr: branchState === 'pr-open' && hasNumber };
}

const NEUTRAL_TONE = 'bg-slate-100 dark:bg-slate-800/40 text-slate-600 dark:text-slate-300';
const MUTED_TONE = 'bg-slate-100 dark:bg-slate-800/40 text-slate-500 dark:text-slate-400';

/** Pill / chip colours, shared by the board chip and the branch panel. */
export const BRANCH_VIEW_TONES: Record<BranchPrViewState, string> = {
    created: NEUTRAL_TONE,
    pushed: NEUTRAL_TONE,
    'pr-open': 'bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300',
    conflict: 'bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-300',
    merged: 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300',
    discarded: MUTED_TONE,
    cleaned: MUTED_TONE,
    'pr-closed': MUTED_TONE,
    'pr-not-found': MUTED_TONE,
};

export function branchViewTone(state: BranchPrViewState | null): string {
    return (state && BRANCH_VIEW_TONES[state]) || NEUTRAL_TONE;
}
