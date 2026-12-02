import {
    classifyFleetPushRefusal,
    explainFleetFailureReason,
    FLEET_PUSH_REFUSED_WORKFLOWS_PERMISSION,
} from '../fleet-push-refusal';

const APP_REFUSAL =
    "git finalize failed: Commit or push failed for branch 'task/t-3078-abc': git push failed: To https://github.com/acme/app.git\n" +
    ' ! [remote rejected] HEAD -> task/t-3078-abc (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission)';

const OAUTH_REFUSAL =
    "git finalize failed: Commit or push failed for branch 'task/t-1': git push failed: ! [remote rejected] HEAD -> task/t-1 (refusing to allow an OAuth App to create or update workflow `.github/workflows/deploy.yml` without `workflow` scope)";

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
                "git finalize failed: Commit or push failed: git push failed: ! [remote rejected] HEAD -> main (protected branch hook declined)",
            ),
        ).toBeNull();
        expect(classifyFleetPushRefusal('remote: Permission to acme/app.git denied (403)')).toBeNull();
        expect(classifyFleetPushRefusal('workflow `ci` failed its required check')).toBeNull();
    });

    it('is null for non-text input', () => {
        expect(classifyFleetPushRefusal(undefined)).toBeNull();
        expect(classifyFleetPushRefusal(null)).toBeNull();
        expect(classifyFleetPushRefusal('')).toBeNull();
        expect(classifyFleetPushRefusal(42)).toBeNull();
    });
});

describe('explainFleetFailureReason', () => {
    it('puts the code and sentence first and keeps the raw git text in the details', () => {
        const explained = explainFleetFailureReason(APP_REFUSAL);

        expect(explained.startsWith('push-refused-workflows-permission: The change edits')).toBe(true);
        expect(explained.endsWith(`Details: ${APP_REFUSAL}`)).toBe(true);
    });

    it('returns an unrelated failure unchanged', () => {
        const other = 'a required acceptance check did not pass';
        expect(explainFleetFailureReason(other)).toBe(other);
    });
});
