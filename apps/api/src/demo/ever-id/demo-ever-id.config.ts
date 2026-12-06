/**
 * Platform demo mode — "Continue with your demo.ever.co visitor": the demo's Ever ID sign-in
 * (docs/guides/demo-mode.md, "Sign in a demo.ever.co visitor").
 *
 * A visitor of the Ever platform demo (demo.ever.co) holds a throwaway Ever ID user in the
 * `ever-demo` organization. This sign-in gives that user a sandbox of this demo, through the
 * demo portal's door: the browser goes to `https://demo.ever.co/auth/demo/login` with the usual
 * authorization parameters, never to Ever ID's own sign-in pages (a demo visitor has no password).
 * Tokens, keys and the issuer stay Ever ID's.
 *
 * It is ONE MORE way into a demo: `POST /api/auth/demo` ("Start the demo") and the operators'
 * password sign-in are unchanged. It exists only when `DEMO` is on AND `DEMO_EVER_ID_ENABLED` is
 * `true`; with the switch off (the default) no route, provider or variable of it is read.
 */

type Env = Readonly<Record<string, string | undefined>>;

/** The demo-only switch. Off unless exactly `true` (any case, trimmed). */
export const DEMO_EVER_ID_SWITCH = 'DEMO_EVER_ID_ENABLED';

/** The variables the sign-in reads when the switch is on. */
export const DEMO_EVER_ID_ENV = Object.freeze({
    /** Ever ID's issuer, exactly as its tokens spell `iss` (stage: `https://auth-stage.ever.co`). */
    issuer: 'DEMO_EVER_ID_ISSUER',
    /** The demo's own Ever ID client (`ever-works-demo`, project `ever-demo-products`). */
    clientId: 'DEMO_EVER_ID_CLIENT_ID',
    /** Its secret (`client_secret_basic`). Never logged, never sent to the browser. */
    clientSecret: 'DEMO_EVER_ID_CLIENT_SECRET',
    /** The id of the `ever-demo` organization: the one organization whose people get in. */
    demoOrgId: 'DEMO_EVER_ID_ORG_ID',
    /** The door: where the browser starts the sign-in. Optional, see the default below. */
    doorUrl: 'DEMO_EVER_ID_DOOR_URL',
});

/**
 * The production Ever ID's host. Its people are real people, so a demo never trusts it: the
 * `ever-demo` organization lives in the demo's own Ever ID (stage), and the platform demo refuses
 * to boot against production too.
 */
export const PRODUCTION_EVER_ID_HOST = 'auth.ever.co';

/** The door of the platform demo, and the one path a door URL may have. */
export const DEMO_EVER_ID_DEFAULT_DOOR_URL = 'https://demo.ever.co/auth/demo/login';
export const DEMO_EVER_ID_DOOR_PATH = '/auth/demo/login';

/**
 * The redirect URI's path, on the web host: the web's Ever ID callback route, which hands a
 * demo transaction to `POST /api/auth/demo/ever-id/callback` (the address registered for the
 * demo client is `https://demo.ever.works/api/auth/ever-id/callback`). Same value as
 * `EVER_ID_CALLBACK_PATH` of the regular Ever ID sign-in.
 */
export const DEMO_EVER_ID_CALLBACK_PATH = '/api/auth/ever-id/callback';

/**
 * Exactly the scopes the door allows (it refuses any other): no `offline_access`, so Ever ID
 * never issues a refresh token, and none of Ever ID's reserved audience or role scopes.
 * `urn:zitadel:iam:user:resourceowner` makes the ID token name the person's organization.
 */
export const DEMO_EVER_ID_SCOPES = Object.freeze([
    'openid',
    'profile',
    'email',
    'urn:zitadel:iam:user:resourceowner',
] as const);
export const DEMO_EVER_ID_SCOPE = DEMO_EVER_ID_SCOPES.join(' ');

/**
 * The ID token claim naming the person's organization. Ever ID's project check admits the
 * project owner's organization (`ever-system`: service users, break-glass people) as well as
 * `ever-demo`; this claim, compared with `DEMO_EVER_ID_ORG_ID`, is what keeps everyone but
 * demo visitors out.
 */
export const DEMO_EVER_ID_ORG_CLAIM = 'urn:zitadel:iam:user:resourceowner:id';

/** Everything the sign-in needs, read once at boot. */
export interface DemoEverIdSettings {
    readonly issuer: string;
    readonly clientId: string;
    readonly clientSecret: string;
    readonly demoOrgId: string;
    readonly doorUrl: string;
    readonly redirectUri: string;
}

/** DI token of {@link DemoEverIdSettings}. */
export const DEMO_EVER_ID_SETTINGS = Symbol('DEMO_EVER_ID_SETTINGS');

/** A refused value: names the variable and the rule, never the value (it may be a secret). */
export class DemoEverIdConfigError extends Error {
    constructor(variable: string, rule: string) {
        super(`${DEMO_EVER_ID_SWITCH}=true requires ${variable} ${rule}.`);
        this.name = 'DemoEverIdConfigError';
    }
}

/** Whether the demo-only switch is on. `DEMO` must be on as well for anything to happen. */
export function isDemoEverIdEnabled(env: Env = process.env): boolean {
    return (env[DEMO_EVER_ID_SWITCH] ?? '').trim().toLowerCase() === 'true';
}

const CLIENT_ID = /^[\x21-\x7e]{1,255}$/;
const ORG_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Read and check the settings. Throws {@link DemoEverIdConfigError} on the first variable that
 * is missing or malformed, so a demo with the switch on and a broken setup fails to boot rather
 * than offering a sign-in that cannot work. `webAppUrl` is the web's public origin (`WEB_URL`).
 */
export function readDemoEverIdSettings(env: Env, webAppUrl: string): DemoEverIdSettings {
    const issuer = (env[DEMO_EVER_ID_ENV.issuer] ?? '').trim();
    if (!isHttpsUrl(issuer) || issuer.endsWith('/')) {
        throw new DemoEverIdConfigError(
            DEMO_EVER_ID_ENV.issuer,
            "to be Ever ID's https issuer, exactly as `iss` (no query, no trailing slash)",
        );
    }
    // The host name, port aside (and a trailing root dot): no port of production Ever ID will do.
    if (new URL(issuer).hostname.replace(/\.$/, '') === PRODUCTION_EVER_ID_HOST) {
        throw new DemoEverIdConfigError(
            DEMO_EVER_ID_ENV.issuer,
            `to be the demo's Ever ID, never the production one (${PRODUCTION_EVER_ID_HOST})`,
        );
    }

    const clientId = (env[DEMO_EVER_ID_ENV.clientId] ?? '').trim();
    if (!CLIENT_ID.test(clientId)) {
        throw new DemoEverIdConfigError(DEMO_EVER_ID_ENV.clientId, 'to be the demo client id');
    }

    const clientSecret = (env[DEMO_EVER_ID_ENV.clientSecret] ?? '').trim();
    if (!clientSecret) {
        throw new DemoEverIdConfigError(DEMO_EVER_ID_ENV.clientSecret, 'to be set');
    }

    const demoOrgId = (env[DEMO_EVER_ID_ENV.demoOrgId] ?? '').trim();
    if (!ORG_ID.test(demoOrgId)) {
        throw new DemoEverIdConfigError(
            DEMO_EVER_ID_ENV.demoOrgId,
            'to be the id of the ever-demo organization',
        );
    }

    const doorUrl = (env[DEMO_EVER_ID_ENV.doorUrl] ?? '').trim() || DEMO_EVER_ID_DEFAULT_DOOR_URL;
    if (!isHttpsUrl(doorUrl) || new URL(doorUrl).pathname !== DEMO_EVER_ID_DOOR_PATH) {
        throw new DemoEverIdConfigError(
            DEMO_EVER_ID_ENV.doorUrl,
            `to be an https address whose path is ${DEMO_EVER_ID_DOOR_PATH} (no query)`,
        );
    }

    const web = (webAppUrl ?? '').trim().replace(/\/+$/, '');
    if (!isHttpsUrl(web)) {
        throw new DemoEverIdConfigError('WEB_URL', 'to be the https origin of the demo web');
    }

    return {
        issuer,
        clientId,
        clientSecret,
        demoOrgId,
        doorUrl,
        redirectUri: `${web}${DEMO_EVER_ID_CALLBACK_PATH}`,
    };
}

/** An absolute `https:` URL with no credentials, query or fragment. */
function isHttpsUrl(value: string): boolean {
    if (!value) return false;
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return false;
    }
    return (
        url.protocol === 'https:' &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        !value.includes('?') &&
        !value.includes('#')
    );
}
