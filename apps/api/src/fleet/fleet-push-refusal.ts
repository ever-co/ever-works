/**
 * Fleet runs — explain a push GitHub refused because the change edits a
 * GitHub Actions workflow file.
 *
 * GitHub refuses to let a GitHub App (or an OAuth token without the
 * `workflow` scope) create or update anything under `.github/workflows/`
 * unless the App was granted the `workflows` permission. The node reports
 * that as a raw git failure:
 *
 *   git finalize failed: Commit or push failed for branch 'task/…': git push
 *   failed: … ! [remote rejected] HEAD -> task/… (refusing to allow a GitHub
 *   App to create or update workflow `.github/workflows/ci.yml` without
 *   `workflows` permission)
 *
 * The owner then sees only "failed". This leaf module recognises the refusal
 * and returns a stable reason code plus a sentence they can act on. The code
 * rides at the front of the run's `errorMessage` (the same `<token>: <text>`
 * shape as `queued-max-age-exceeded`), so no new column is needed; the raw
 * git text stays after it.
 *
 * Deliberately narrow: only GitHub's own sentence matches, and only in the
 * git verdicts the node reported (`result.git.error`, `result.mountGit[].error`).
 * The run's `failureReason` is NOT read for the match: the node joins the
 * model's own words into it (`<provider> reported an error: <summary>`), and a
 * model that quotes GitHub's sentence must not get the owner told to grant
 * the App the Workflows permission. A push that fails for any other reason is
 * left exactly as the node reported it.
 */

/** Stable machine token for a push refused because the App may not write workflow files. */
export const FLEET_PUSH_REFUSED_WORKFLOWS_PERMISSION = 'push-refused-workflows-permission';

export interface FleetPushRefusal {
    code: typeof FLEET_PUSH_REFUSED_WORKFLOWS_PERMISSION;
    /** The owner-facing sentence (no raw git text). */
    message: string;
}

/**
 * `refusing to allow a GitHub App to create or update workflow `<path>` without
 * `workflows` permission` and the OAuth variant `refusing to allow an OAuth App
 * to create or update workflow `<path>` without `workflow` scope`.
 */
const WORKFLOW_REFUSAL =
    /refusing to allow (?:a|an) (GitHub|OAuth) App to create or update workflow\b/i;

/** A repository-relative path as GitHub prints it, in backticks; bounded, no spaces. */
const WORKFLOW_PATH = /create or update workflow\s+`([A-Za-z0-9_./@+-]{1,200})`/i;

const APP_SENTENCE =
    'The change edits a GitHub Actions workflow, and the Ever Works GitHub App is not allowed to push workflow files. ' +
    'Grant the App the Workflows permission in GitHub, or make the workflow change yourself.';

const OAUTH_SENTENCE =
    'The change edits a GitHub Actions workflow, and the GitHub token used to push is not allowed to push workflow files. ' +
    'Grant it the workflow scope in GitHub, or make the workflow change yourself.';

/** Recognise the workflow-permission push refusal in a run's failure text, or null. */
export function classifyFleetPushRefusal(text: unknown): FleetPushRefusal | null {
    if (typeof text !== 'string' || text.length === 0) return null;
    const match = WORKFLOW_REFUSAL.exec(text);
    if (!match) return null;
    const base = match[1].toLowerCase() === 'oauth' ? OAUTH_SENTENCE : APP_SENTENCE;
    const file = WORKFLOW_PATH.exec(text)?.[1];
    return {
        code: FLEET_PUSH_REFUSED_WORKFLOWS_PERMISSION,
        message: file ? `${base} The refused file: ${file}.` : base,
    };
}

/** The git verdicts of a run's result: the primary's and every mount's. */
export interface FleetGitVerdicts {
    git?: { error?: unknown } | null;
    mountGit?: ReadonlyArray<{ error?: unknown } | null | undefined> | null;
}

/**
 * The workflow-permission refusal in the git errors the node reported for a
 * run (the primary first, then each mount), or null. Only these texts carry
 * Git's remote output; nothing the model wrote is read.
 */
export function classifyFleetGitRefusal(
    result: FleetGitVerdicts | null | undefined,
): FleetPushRefusal | null {
    if (!result) return null;
    const errors: unknown[] = [result.git?.error];
    if (Array.isArray(result.mountGit)) {
        for (const entry of result.mountGit) errors.push(entry?.error);
    }
    for (const error of errors) {
        const refusal = classifyFleetPushRefusal(error);
        if (refusal) return refusal;
    }
    return null;
}

/**
 * The run failure text the owner reads: `<code>: <sentence>` followed by the
 * raw failure text under "Details". Classified from the run's git verdicts
 * only (see {@link classifyFleetGitRefusal}); anything else comes back unchanged.
 */
export function explainFleetFailureReason(
    reason: string,
    result: FleetGitVerdicts | null | undefined,
): string {
    const refusal = classifyFleetGitRefusal(result);
    if (!refusal) return reason;
    return `${refusal.code}: ${refusal.message}\n\nDetails: ${reason}`;
}
