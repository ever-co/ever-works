import 'server-only';
import { demoEverIdAPI } from '@/lib/api/demo-ever-id';
import { toEverIdFailure } from '@/lib/api/ever-id';
import { getLoginDefaultWorkspaceHref } from '@/lib/api/server-api';
import { setAuthCookies } from '@/lib/auth';
import { ROUTES } from '@/lib/constants';
import { everIdErrorPageHref } from './ever-id';

/**
 * Demo mode — finish a demo.ever.co visitor's sign-in (`lib/auth/demo-ever-id.ts`): the Ever ID
 * callback route hands over what the provider returned and the transaction this browser kept,
 * and gets back where to send the browser.
 *
 * | What happened                               | Where the browser goes                     |
 * | ------------------------------------------- | ------------------------------------------ |
 * | the visitor declined at the door            | the sign-in page, quietly                  |
 * | any other provider error, no code or state  | the auth error page, `transaction_invalid` |
 * | the API refused (not ever-demo, replay, …)  | the auth error page, with its code         |
 * | signed in to the visitor's own sandbox      | the sandbox's landing scope, or `/`        |
 *
 * The API does every check (the transaction, the state, the issuer, the ID token, the
 * `ever-demo` organization) and picks the sandbox; this side only keeps the session it answers,
 * as "Start the demo" keeps it (`app/actions/demo/start-demo.ts`). No address built here carries
 * the code, the state, the transaction or the session.
 */
export async function completeDemoEverIdCallback(
    params: URLSearchParams,
    transaction: string,
): Promise<string> {
    const providerError = params.get('error');
    if (providerError) {
        return providerError === 'access_denied'
            ? ROUTES.AUTH_LOGIN
            : everIdErrorPageHref('transaction_invalid');
    }

    const code = params.get('code');
    const state = params.get('state');
    if (!code || !state) {
        return everIdErrorPageHref('transaction_invalid');
    }

    const body: { code: string; state: string; iss?: string; transaction: string } = {
        code,
        state,
        transaction,
    };
    const iss = params.get('iss');
    if (iss) {
        body.iss = iss;
    }

    let accessToken: string;
    try {
        const result = await demoEverIdAPI.callback(body);
        if (typeof result?.access_token !== 'string' || result.access_token.length === 0) {
            throw new Error('Demo Ever ID sign-in answered without a session');
        }
        accessToken = result.access_token;
    } catch (error) {
        // Logged as its status and code only (the message of an `EverIdRequestError`).
        console.error(
            'Demo Ever ID sign-in was refused:',
            error instanceof Error ? error.message : error,
        );
        const failure = toEverIdFailure(error);
        return everIdErrorPageHref(failure.code, failure.retryAfterSeconds);
    }

    await setAuthCookies(accessToken);
    return landingHref();
}

/**
 * Where the visitor lands: the sandbox's Organization, as "Start the demo" resolves it; the
 * dashboard when it cannot be read (the session is already kept, so this never fails the
 * sign-in).
 */
async function landingHref(): Promise<string> {
    try {
        return await getLoginDefaultWorkspaceHref();
    } catch (error) {
        console.error('Unable to resolve the demo landing workspace', error);
        return ROUTES.DASHBOARD;
    }
}
