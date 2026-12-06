/**
 * The switches of what runs over the connection beyond the connection itself.
 * Each defaults off; only the exact value `true` (any case) turns one on, and
 * none does anything without `EVER_CONNECT_ENABLED=true`.
 *
 * - `EVER_CONNECT_LINK_CODES_ENABLED`: an Organization's admin can link it to
 *   an Ever organization with a link code (`EVL-…`) and remove the link. Off,
 *   every `/api/ever-connect/organizations/*` route answers 404 like any
 *   unknown address.
 * - `EVER_CONNECT_HEARTBEAT_ENABLED`: the installation tells Ever Platform that
 *   it is alive, with its version, shortly after it starts and then once a day.
 * - `EVER_CONNECT_ENTITLEMENTS_ENABLED`: the installation reads the signed
 *   entitlement documents (its own and each linked Organization's), verifies
 *   and keeps them, and shows what they say. Nothing in Ever Works depends on
 *   them unless the next switch is on too.
 * - `EVER_CONNECT_ENTITLEMENT_GATES_ENABLED`: the Ever Platform integrations
 *   whose feature a plan decides run for a linked Organization only while its
 *   document grants that feature (in date or in its grace period): the apps
 *   mirror (`app_sync`) and install requests from apps.ever.co (`listings`).
 *   Needs `EVER_CONNECT_ENTITLEMENTS_ENABLED=true`: without the documents it
 *   does nothing. Ever Works' own features never depend on a document.
 * - `EVER_CONNECT_APP_SYNC_ENABLED`: the apps mirror. For an Organization whose
 *   link has the `app_sync` integration enabled in app.ever.co, the
 *   identifiers and status of its Works and their deployments are sent to Ever
 *   Platform. Off, nothing is queued and nothing is sent, whatever was
 *   consented.
 * - `EVER_CONNECT_APPS_WRITE_ENABLED`: another Ever app may, for a person who
 *   allowed it there (an Ever ID access token carrying `apps:write`), create an
 *   App in an Organization linked to an Ever organization and start a
 *   deployment of one. The person must be a member of that Organization, and
 *   everything a signed-in person's own request is checked against applies. Off,
 *   every `/api/ever-connect/apps*` route answers 404 like any unknown address.
 *   **It needs a list of the apps that may write** (`EVER_ID_TRUSTED_CLIENT_IDS`,
 *   at least one client id): with the switch on and no such list the routes
 *   stay off, and the start says so ({@link isAppsWriteEnabled}).
 * - `EVER_CONNECT_APPS_REPOSITORY_ENABLED`: with the part above on, that app may
 *   also create an App from a repository the person names (`repository_url`,
 *   any repository their connected GitHub account can reach, as "run any
 *   repository" on the create form), not only from a Blueprint of the Apps
 *   catalog. Off, a create or a preview naming a repository is refused as a
 *   field the route does not know (`400 validation`, `repository_url`), exactly
 *   as before the switch existed, and `POST /api/ever-connect/apps/sources`
 *   answers `blueprint` only. Does nothing without
 *   `EVER_CONNECT_APPS_WRITE_ENABLED` ({@link isAppsRepositoryEnabled}).
 * - `EVER_CONNECT_BLUEPRINT_HANDOFF_ENABLED`: a person sent here from Ever
 *   Platform's marketplace to create an App from a Blueprint may bring the id
 *   of the install it is for, and it is kept on that App. Off, an install id
 *   in a create request is ignored and nothing is stored. (The web app has a
 *   switch of the same name for reading the address that carries it.)
 * - `EVER_CONNECT_PERSON_EXPORT_ENABLED`: Ever Platform's export request for a
 *   person is answered `exported` with an address where the person, signed in
 *   here, downloads what Ever Works holds about their own account. Off, the
 *   answer stays `failed` with `export_not_available` and the download route
 *   answers 404.
 * - `EVER_CONNECT_PERSON_DELETION_ENABLED`: Ever Platform's deletion request for
 *   a person deletes the matching accounts through the account deletion of
 *   Settings → Danger Zone, when that is safe for everyone else. Off, nothing is
 *   deleted beyond the connected identities, and the answer stays `failed` with
 *   `account_deletion_pending`.
 * - `EVER_CONNECT_MEMBERSHIP_SYNC_ENABLED`: the membership changes Ever Platform
 *   sends on the feed for an organization linked to an Organization here (a person
 *   added, their role changed, removed) are applied to that Organization's
 *   members. Off, those events are read past and nothing changes.
 * - `EVER_CONNECT_EVER_AI_ENABLED`: Ever AI, the AI Ever pays for with the
 *   plan of this installation. The Ever AI provider is listed among the AI
 *   providers while the installation is connected and the paying organization
 *   consented on Ever Platform; only an admin of the installation (a platform
 *   admin) can enable it, since that consent covers every request the
 *   installation sends, whatever the tenant or user. Its chat completions go
 *   to Ever Platform with the installation's own credential; the credits are Ever Platform's, so nothing
 *   is debited here. Whenever Ever Platform does not serve a request (no
 *   consent, credits used up, not offered, unreachable), it is answered with
 *   the installation's own AI keys and Settings → Ever Platform says why. Off,
 *   the provider is not listed and no request goes to Ever Platform's AI.
 */
import { parseTrustedClientIds } from '../auth/ever-id-trusted-clients';

type Env = Readonly<Record<string, string | undefined>>;

function isOn(value: string | undefined): boolean {
    return value?.trim().toLowerCase() === 'true';
}

function withConnect(env: Env, name: string): boolean {
    return isOn(env.EVER_CONNECT_ENABLED) && isOn(env[name]);
}

export function isLinkCodesEnabled(env: Env = process.env): boolean {
    return withConnect(env, 'EVER_CONNECT_LINK_CODES_ENABLED');
}

export function isHeartbeatEnabled(env: Env = process.env): boolean {
    return withConnect(env, 'EVER_CONNECT_HEARTBEAT_ENABLED');
}

export function isEntitlementsEnabled(env: Env = process.env): boolean {
    return withConnect(env, 'EVER_CONNECT_ENTITLEMENTS_ENABLED');
}

/**
 * Whether the integrations a plan decides wait for the linked Organization's
 * document (`ENTITLEMENT_GATED_INTEGRATIONS`): the switch, **and** the
 * documents it reads. Without them every link would look ungranted, so the
 * switch alone does nothing.
 */
export function isEntitlementGatesEnabled(env: Env = process.env): boolean {
    return withConnect(env, 'EVER_CONNECT_ENTITLEMENT_GATES_ENABLED') && isEntitlementsEnabled(env);
}

export function isAppSyncEnabled(env: Env = process.env): boolean {
    return withConnect(env, 'EVER_CONNECT_APP_SYNC_ENABLED');
}

/** The switch itself: `EVER_CONNECT_APPS_WRITE_ENABLED=true` on an installation with Ever Connect on. */
export function isAppsWriteSwitchedOn(env: Env = process.env): boolean {
    return withConnect(env, 'EVER_CONNECT_APPS_WRITE_ENABLED');
}

/** Whether `EVER_ID_TRUSTED_CLIENT_IDS` names at least one app (a client id spelled like one). */
export function hasTrustedWriteClients(env: Env = process.env): boolean {
    return parseTrustedClientIds(env.EVER_ID_TRUSTED_CLIENT_IDS).clientIds.length > 0;
}

/**
 * Whether another Ever app may write for a person here: the switch, **and** a
 * list of the apps that may. A write changes things in a person's name (a
 * repository in their Git account, a deployment), so it is never open to every
 * client of the identity provider: without a list the part stays off, whatever
 * the switch says. Reading for a person keeps its own, older rule.
 */
export function isAppsWriteEnabled(env: Env = process.env): boolean {
    return isAppsWriteSwitchedOn(env) && hasTrustedWriteClients(env);
}

/**
 * Whether another Ever app may create an App for a person from a repository the
 * person names, not only from a Blueprint: its switch, **and** the writing part
 * it belongs to ({@link isAppsWriteEnabled}), without which no create route exists.
 */
export function isAppsRepositoryEnabled(env: Env = process.env): boolean {
    return isAppsWriteEnabled(env) && withConnect(env, 'EVER_CONNECT_APPS_REPOSITORY_ENABLED');
}

export function isBlueprintHandoffEnabled(env: Env = process.env): boolean {
    return withConnect(env, 'EVER_CONNECT_BLUEPRINT_HANDOFF_ENABLED');
}

export function isPersonExportEnabled(env: Env = process.env): boolean {
    return withConnect(env, 'EVER_CONNECT_PERSON_EXPORT_ENABLED');
}

export function isPersonDeletionEnabled(env: Env = process.env): boolean {
    return withConnect(env, 'EVER_CONNECT_PERSON_DELETION_ENABLED');
}

export function isMembershipSyncEnabled(env: Env = process.env): boolean {
    return withConnect(env, 'EVER_CONNECT_MEMBERSHIP_SYNC_ENABLED');
}

export function isEverAiEnabled(env: Env = process.env): boolean {
    return withConnect(env, 'EVER_CONNECT_EVER_AI_ENABLED');
}

/** Which of the switched parts this installation runs (shown to the operator). */
export interface EverConnectFeatures {
    readonly linkCodes: boolean;
    readonly heartbeat: boolean;
    readonly entitlements: boolean;
    /** The integrations a plan decides wait for the linked Organization's document. */
    readonly entitlementGates: boolean;
    readonly appSync: boolean;
    /** The routes exist: the switch is on and the list of trusted apps is not empty. */
    readonly appsWrite: boolean;
    /** That writing app may also start an App from a repository the person names. */
    readonly appsRepository: boolean;
    readonly blueprintHandoff: boolean;
    /** The Ever AI provider: chat completions paid by Ever Platform. */
    readonly everAi: boolean;
}

export function everConnectFeatures(env: Env = process.env): EverConnectFeatures {
    return {
        linkCodes: isLinkCodesEnabled(env),
        heartbeat: isHeartbeatEnabled(env),
        entitlements: isEntitlementsEnabled(env),
        entitlementGates: isEntitlementGatesEnabled(env),
        appSync: isAppSyncEnabled(env),
        appsWrite: isAppsWriteEnabled(env),
        appsRepository: isAppsRepositoryEnabled(env),
        blueprintHandoff: isBlueprintHandoffEnabled(env),
        everAi: isEverAiEnabled(env),
    };
}
