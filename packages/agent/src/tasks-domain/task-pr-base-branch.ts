/**
 * Whether a pull request's base branch is the branch a Work's pull requests
 * land on: the Work's configured base (`taskIsolationBaseBranch`) or the
 * repository's default branch. Fails closed — an unknown (empty) base, or no
 * candidate to compare with, is not the base.
 *
 * One rule shared by the webhook link service and the PR-status sweep, so both
 * decide whether a merge completes a Task the same way.
 */
export function isWorkBaseBranch(
    base: string | null | undefined,
    candidates: { configured?: string | null; defaultBranch?: string | null },
): boolean {
    const merged = base?.trim();
    if (!merged) return false;
    const configured = candidates.configured?.trim();
    if (configured && merged === configured) return true;
    const defaultBranch = candidates.defaultBranch?.trim();
    return !!defaultBranch && merged === defaultBranch;
}
