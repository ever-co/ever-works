import {
    classifyFleetGitRefusal,
    classifyFleetPushRefusal,
    explainFleetFailureReason,
    FLEET_PUSH_REFUSED_WORKFLOWS_PERMISSION,
} from '../fleet-push-refusal';

const APP_GIT_ERROR =
    "Commit or push failed for branch 'task/t-3078-abc': git push failed: To https://github.com/acme/app.git\n" +
    ' ! [remote rejected] HEAD -> task/t-3078-abc (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission)';
const APP_REFUSAL = `git finalize failed: ${APP_GIT_ERROR}`;

const OAUTH_GIT_ERROR =
    "Commit or push failed for branch 'task/t-1': git push failed: ! [remote rejected] HEAD -> task/t-1 (refusing to allow an OAuth App to create or update workflow `.github/workflows/deploy.yml` without `workflow` scope)";
const OAUTH_REFUSAL = `git finalize failed: ${OAUTH_GIT_ERROR}`;

/** What the node writes when the model step fails with a summary: the model's own words. */
const MODEL_QUOTES_GITHUB =
    'claude-code reported an error: the last run failed with (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission)';

describe('classifyFleetPushRefusal', () => {
    it('maps the GitHub App refusal to the reason code and the owner sentence', () => {
        const refusal = classifyFleetPushRefusal(APP_REFUSAL);

        expect(refusal?.code).toBe('push-refused-workflows-permission');
        expect(refusal?.code).toBe(FLEET_PUSH_REFUSED_WORKFLOWS_PERMISSION);
        expect(refusal?.message).toContain(
            'The change edits a GitHub Actions workflow, and the Ever Works GitHub App is not allowed to push workflow files.',
        );
        expect(refusal?.message).toContain(
            'Grant the App the Workflows permission in GitHub, or make the workflow change yourself.',
        );
        expect(refusal?.message).toContain('.github/workflows/ci.yml');
    });

    it('maps the OAuth variant to the same code', () => {
        const refusal = classifyFleetPushRefusal(OAUTH_REFUSAL);

        expect(refusal?.code).toBe('push-refused-workflows-permission');
        expect(refusal?.message).toContain('workflow scope');
        expect(refusal?.message).toContain('.github/workflows/deploy.yml');
    });

    it('still maps when GitHub names no file', () => {
        const refusal = classifyFleetPushRefusal(
            'remote rejected (refusing to allow a GitHub App to create or update workflow without `workflows` permission)',
        );

        expect(refusal?.code).toBe('push-refused-workflows-permission');
        expect(refusal?.message).not.toContain('The refused file');
    });

    it('does not classify an unrelated push failure', () => {
        expect(
            classifyFleetPushRefusal(
                'git finalize failed: Commit or push failed: git push failed: ! [remote rejected] HEAD -> main (protected branch hook declined)',
            ),
        ).toBeNull();
        expect(
            classifyFleetPushRefusal('remote: Permission to acme/app.git denied (403)'),
        ).toBeNull();
        expect(classifyFleetPushRefusal('workflow `ci` failed its required check')).toBeNull();
    });

    it('is null for non-text input', () => {
        expect(classifyFleetPushRefusal(undefined)).toBeNull();
        expect(classifyFleetPushRefusal(null)).toBeNull();
        expect(classifyFleetPushRefusal('')).toBeNull();
        expect(classifyFleetPushRefusal(42)).toBeNull();
    });
});

describe('classifyFleetGitRefusal', () => {
    it('reads the primary git error', () => {
        expect(classifyFleetGitRefusal({ git: { error: APP_GIT_ERROR } })?.code).toBe(
            FLEET_PUSH_REFUSED_WORKFLOWS_PERMISSION,
        );
    });

    it('reads a mounted repository git error', () => {
        const refusal = classifyFleetGitRefusal({
            git: { error: undefined },
            mountGit: [{ error: 'push rejected (403)' }, { error: OAUTH_GIT_ERROR }],
        });

        expect(refusal?.code).toBe(FLEET_PUSH_REFUSED_WORKFLOWS_PERMISSION);
        expect(refusal?.message).toContain('workflow scope');
    });

    it('is null without a result, git verdicts or a matching error', () => {
        expect(classifyFleetGitRefusal(null)).toBeNull();
        expect(classifyFleetGitRefusal(undefined)).toBeNull();
        expect(classifyFleetGitRefusal({ git: null, mountGit: null })).toBeNull();
        expect(classifyFleetGitRefusal({ git: { error: 'push rejected (403)' } })).toBeNull();
    });
});

describe('explainFleetFailureReason', () => {
    it('puts the code and sentence first and keeps the raw git text in the details', () => {
        const explained = explainFleetFailureReason(APP_REFUSAL, { git: { error: APP_GIT_ERROR } });

        expect(explained.startsWith('push-refused-workflows-permission: The change edits')).toBe(
            true,
        );
        expect(explained.endsWith(`Details: ${APP_REFUSAL}`)).toBe(true);
    });

    it('returns an unrelated failure unchanged', () => {
        const other = 'a required acceptance check did not pass';
        expect(explainFleetFailureReason(other, { git: { error: undefined } })).toBe(other);
    });

    it("never classifies GitHub's sentence when only the model's own words carry it", () => {
        const reason = `${MODEL_QUOTES_GITHUB}; a required acceptance check did not pass`;

        expect(explainFleetFailureReason(reason, { git: { error: undefined } })).toBe(reason);
        expect(explainFleetFailureReason(reason, null)).toBe(reason);
    });
});
