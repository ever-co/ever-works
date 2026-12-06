import {
    Inject,
    Injectable,
    Logger,
    type OnModuleDestroy,
    type OnModuleInit,
    Optional,
} from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { CONSTANTS, isLocalHost, SDK_VERSION, signClientAssertion } from '@ever-co/connect-sdk';
import {
    EVER_AI_FREE_DAILY_LIMIT_CODE,
    EVER_AI_INTEGRATION_KEY,
    EVER_AI_PLUGIN_ID,
    everAiMonthlyCreditsOf,
    type EverAiFreeLimitView,
    type EverAiNotAnsweredView,
    type EverAiSummaryView,
    type EverAiUnavailableReason,
} from '@ever-works/contracts';
import type {
    EverAiNotAnswered,
    EverAiRefusalDetail,
    EverAiSendRequest,
    EverAiServiceRef,
    EverAiStatus,
} from '@ever-works/plugin';
import { UserRepository } from '@ever-works/agent/database';
import {
    PluginContextFactoryService,
    setPluginEnableGate,
    setPluginListingGate,
} from '@ever-works/agent/plugins';
import { getBuildInfo } from '../../health/build-info';
import { versionAndChannel } from '../../instance-stats/instance-stats.mapping';
import { EVER_CONNECT_CONFIG, type EverConnectConfig } from '../ever-connect.config';
import {
    EverConnectConnectionChangedEvent,
    EverConnectIntegrationChangedEvent,
    EverConnectLinkChangedEvent,
} from '../ever-connect.events';
import { EverConnectIntegrationService } from '../ever-connect-integration.service';
import { EverConnectKeyService } from '../ever-connect-key.service';
import { EverConnectService } from '../ever-connect.service';
import { isEverAiEnabled } from '../ever-connect.switches';
import { platformFailure } from '../identity/platform-answer';
import { IntegrationHandlerRegistry } from '../integrations/integration-handler.registry';

/** The path of Ever Platform's hosted chat completions. */
export const EVER_AI_COMPLETIONS_PATH = '/v1/ai/chat/completions';

/**
 * How long a refusal keeps Ever AI unavailable: the next requests go to the
 * installation's own keys without a round trip, and the settings say why.
 * Ever Platform not answering is retried soonest. A daily allowance of free
 * credits used up (`free_daily_limit`) holds until the allowances start again:
 * the time Ever Platform named, else the next midnight UTC; the value here is
 * only its upper bound. Without any reset (free credits do not pay there) it
 * holds as long as `credits_exhausted`.
 */
export const EVER_AI_REMEMBER_MS: Readonly<Record<EverAiUnavailableReason, number>> = Object.freeze(
    {
        switched_off: 0,
        not_connected: 10 * 60_000,
        not_offered: 15 * 60_000,
        // The consent is read from the state Ever Platform reports; a refusal for it is only
        // a race with a revoke, held briefly.
        not_consented: 60_000,
        // Read from the states and the installation's links, never remembered.
        no_payer_link: 0,
        credits_exhausted: 15 * 60_000,
        free_daily_limit: 26 * 60 * 60_000,
        // A 429 or 503 holds until its Retry-After, at most this long (1 minute without one).
        cooling_down: 5 * 60_000,
        busy: 5 * 60_000,
        // A credential refused again after one new token: not tried on every call.
        credential_refused: 10 * 60_000,
        refused: 10 * 60_000,
        unreachable: 60_000,
    },
);

/** How long the connection row read is trusted (a connection change clears it at once). */
const CONNECTION_TTL_MS = 30_000;

/**
 * How long the paying organization's tenant links, read from Ever Platform
 * (`GET /v1/instances/me`), are trusted: a link or connection change clears
 * them at once on this replica. A link that ends is off in the consent states
 * at the next state read anyway.
 */
const PAYER_LINKS_TTL_MS = 5 * 60_000;
/** How long the paying organization's links are not asked again after Ever Platform did not say them. */
const PAYER_LINKS_RETRY_MS = 60_000;

/**
 * How long Ever Platform may take to start answering: the headers of a stream
 * (its first byte), the whole of an answer that is not one. These are this
 * installation's limits, not settings. The Ever AI plugin always asks for a
 * stream: Ever Platform starts it at once and keeps it open with keep-alives
 * for the call's whole budget (its `EVER_AI_TIMEOUT_S`, 120 s by default),
 * where a whole answer gets a shorter one (`EVER_AI_NONSTREAM_TIMEOUT_S`,
 * 85 s) and sends nothing until it is done. The plugin rebuilds a whole answer
 * from the stream for a caller that wants one, within 180 s. The limit for a
 * whole answer here stays longer than Ever Platform's own, so its answer (and
 * what it debited) arrives before this side gives up.
 */
const STREAM_HEADERS_TIMEOUT_MS = 60_000;
const ANSWER_TIMEOUT_MS = 180_000;

interface HeldToken {
    readonly value: string;
    /** Epoch ms after which a new one is asked for. */
    readonly refreshAt: number;
}

/**
 * EVER AI on the installation: the host side of the Ever AI provider plugin
 * (`packages/plugins/ever-ai`), handed to that plugin alone as
 * `PluginContext.services.everAi`, and then only as four bound functions
 * ({@link forThePlugin}): no token and no key signer is reachable from it.
 *
 * - **The credential stays here.** The plugin gives a request body; this
 *   service adds the installation's instance token (got with a client
 *   assertion signed by the connect key, like every Ever Connect call, and
 *   kept in memory only) and sends it to `<Ever Platform API>/v1/ai/chat/completions`.
 *   Nothing else is sent anywhere, no redirect is followed, and neither the
 *   request nor the answer is logged.
 * - **No prompt before the consent.** Prompts leave the installation, so
 *   Ever AI is used only while Ever Platform reports `hosted_models` enabled
 *   on a tenant link of the organization that pays (the one that connected
 *   the installation): the states it reports (`GET /v1/instances/me/integrations`,
 *   kept by {@link EverConnectIntegrationService} once this service registers
 *   the key's handler, and read again on every consent event). Nothing is
 *   learned by sending a prompt: no consent, no request; a revoke stops it at
 *   the next state read.
 * - **It never blocks the software.** Off (`EVER_CONNECT_EVER_AI_ENABLED`),
 *   not connected, not consented, or after Ever Platform refused (credits used
 *   up, not offered, unreachable) it says so ({@link status}); the AI facade
 *   then answers with the installation's own keys. A refusal is remembered for
 *   a while ({@link EVER_AI_REMEMBER_MS}), per replica, in memory.
 * - **Listed only while offered**: the switch is on, the installation is
 *   connected and the paying organization's link has the consent
 *   (`setPluginListingGate`). Without this service (Ever Connect off, the
 *   Trigger.dev worker) Ever AI is never listed.
 * - **Enabled by an admin only** (`setPluginEnableGate`): a platform admin of
 *   the installation. The consent covers every request the installation
 *   sends, whatever the tenant or user, so no other user turns it on.
 */
@Injectable()
export class EverAiService implements EverAiServiceRef, OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(EverAiService.name);
    private remembered: {
        reason: EverAiUnavailableReason;
        until: number;
        detail?: EverAiRefusalDetail;
    } | null = null;
    private connected: { value: boolean; until: number } | null = null;
    private payer: { links: ReadonlySet<string>; until: number } | null = null;
    /** Until when the paying organization's links are not asked again after a failed read. */
    private payerUnreadableUntil = 0;
    /** The last request Ever AI did not answer, for Settings (in memory, this replica). */
    private lastNotAnswered: (EverAiNotAnswered & { readonly at: number }) | null = null;
    private token: HeldToken | null = null;
    private acquiring: Promise<string | null> | null = null;

    constructor(
        private readonly connection: EverConnectService,
        private readonly keys: EverConnectKeyService,
        @Inject(EVER_CONNECT_CONFIG) private readonly config: EverConnectConfig,
        @Optional() private readonly contexts?: PluginContextFactoryService,
        @Optional() private readonly integrations?: EverConnectIntegrationService,
        @Optional() private readonly handlers?: IntegrationHandlerRegistry,
        @Optional() private readonly users?: UserRepository,
    ) {}

    onModuleInit(): void {
        this.contexts?.injectServices({ everAi: this.forThePlugin() });
        setPluginListingGate(EVER_AI_PLUGIN_ID, () => this.offered());
        // Only an admin of the installation enables it: the consent covers every request it sends.
        setPluginEnableGate(EVER_AI_PLUGIN_ID, (userId) => this.isAdmin(userId));
        // The handler makes `hosted_models` offerable here: its per-link states are kept from then on.
        this.handlers?.register({
            key: EVER_AI_INTEGRATION_KEY,
            onDisabled: async () => this.forget(),
        });
    }

    onModuleDestroy(): void {
        setPluginListingGate(EVER_AI_PLUGIN_ID, null);
        setPluginEnableGate(EVER_AI_PLUGIN_ID, null);
    }

    /**
     * Whether a user is an admin of this installation (a platform admin): only
     * they enable Ever AI. The organization that connected the installation
     * pays, and its consent on Ever Platform covers every request of the
     * installation, whatever the tenant or user that sends it.
     */
    private async isAdmin(userId: string): Promise<boolean> {
        if (!this.users || !userId) return false;
        const user = await this.users.findById(userId);
        return user?.isPlatformAdmin === true;
    }

    /**
     * What the Ever AI plugin is given: four bound functions in a frozen
     * object, never this service. TypeScript's `private` does not hold at run
     * time, so handing over the instance would let plugin code read the
     * instance token (valid for every `/v1/instances/me/*` route) or call the
     * connect key's signer. Through these it can only ask the status, send one
     * chat completion body (the host adds the token), and report a refusal or
     * a request it did not answer.
     */
    private forThePlugin(): EverAiServiceRef {
        return Object.freeze({
            status: () => this.status(),
            send: (request: EverAiSendRequest) => this.send(request),
            refused: (
                reason: EverAiUnavailableReason,
                until?: number,
                detail?: EverAiRefusalDetail,
            ) => this.refused(reason, until, detail),
            notAnswered: (outcome: EverAiNotAnswered) => this.notAnswered(outcome),
        });
    }

    /**
     * The switch is on, the installation is connected and the paying
     * organization's link has the consent: Ever AI is listed among the AI providers.
     */
    async offered(): Promise<boolean> {
        return (
            isEverAiEnabled() && (await this.isConnected()) && (await this.consentReason()) === null
        );
    }

    async status(): Promise<EverAiStatus> {
        if (!isEverAiEnabled()) return { available: false, reason: 'switched_off' };
        if (!(await this.isConnected())) return { available: false, reason: 'not_connected' };
        const remembered = this.rememberedReason();
        if (remembered) return { available: false, reason: remembered };
        const unconsented = await this.consentReason();
        if (unconsented) return { available: false, reason: unconsented };
        return { available: true };
    }

    refused(reason: EverAiUnavailableReason, until?: number, detail?: EverAiRefusalDetail): void {
        const now = Date.now();
        const end = rememberedUntil(reason, until, now, detail);
        if (end <= now) return;
        if (this.remembered?.reason !== reason || this.remembered.until <= now) {
            this.logger.warn(
                `Ever AI is not used for now (${reason}): the installation's own AI keys answer instead`,
            );
        }
        this.remembered = { reason, until: end, detail };
        if (reason === 'not_connected') this.connected = null;
    }

    /**
     * One request Ever AI did not answer: kept for Settings. One that is not
     * sent to the own keys either (Ever Platform debits a call it started and
     * could not finish) is logged here, by its code only; a fallback is logged
     * by the AI facade, which names the provider that answers it.
     */
    notAnswered(outcome: EverAiNotAnswered): void {
        this.lastNotAnswered = { ...outcome, at: Date.now() };
        if (!outcome.ownKeys) {
            const debited =
                outcome.credits === undefined
                    ? 'Ever Platform charges what the call used'
                    : `Ever Platform debited ${outcome.credits} credits`;
            this.logger.warn(
                `Ever AI could not finish a request (${outcome.code ?? outcome.reason}); ${debited}, so it is not sent to the installation's own AI keys`,
            );
        }
    }

    /**
     * Ever AI as Settings → Ever Platform shows it, or `null` while it is
     * switched off (then nothing is shown). `planCode` is the plan of the
     * stored entitlement document, when there is one.
     */
    async view(planCode: string | null | undefined): Promise<EverAiSummaryView | null> {
        if (!isEverAiEnabled()) return null;
        const status = await this.status();
        return {
            offered: await this.offered(),
            monthlyCredits: everAiMonthlyCreditsOf(planCode),
            // Ever Platform has no balance read for an installation yet.
            balance: null,
            unavailableReason: status.available ? null : (status.reason ?? 'refused'),
            freeLimit:
                !status.available && status.reason === 'free_daily_limit' ? this.freeLimit() : null,
            lastNotAnswered: this.lastNotAnsweredView(),
        };
    }

    private lastNotAnsweredView(): EverAiNotAnsweredView | null {
        const last = this.lastNotAnswered;
        if (!last) return null;
        return {
            at: new Date(last.at).toISOString(),
            reason: last.reason,
            ownKeys: last.ownKeys,
            credits: last.ownKeys ? null : (last.credits ?? null),
        };
    }

    /** What the remembered `free_daily_limit` refusal said: whose allowance, and when it starts again. */
    private freeLimit(): EverAiFreeLimitView | null {
        const remembered = this.remembered;
        if (remembered?.reason !== 'free_daily_limit') return null;
        return {
            scope: remembered.detail?.freeLimitScope ?? null,
            resetsAt: remembered.detail?.noReset ? null : new Date(remembered.until).toISOString(),
        };
    }

    async send(request: EverAiSendRequest): Promise<Response> {
        const status = await this.status();
        if (!status.available) {
            return unavailable(status.reason ?? 'refused', this.remembered?.until);
        }
        const url = this.completionsUrl();
        if (!url) return unavailable('not_connected');

        let token = await this.bearer();
        if (!token) return unavailable('not_connected');
        let response = await this.post(url, token, request);
        if (response.status === 401) {
            // The token ended early (rotated key, restarted platform): one new one, once.
            await response.body?.cancel().catch(() => undefined);
            this.token = null;
            token = await this.bearer();
            if (!token) return unavailable('not_connected');
            response = await this.post(url, token, request);
            if (response.status === 401) {
                // Refused again with a new token (the instance revoked or its key rotated): held for
                // a while, so each prompt is not sent twice, plus a token request, on every call.
                await response.body?.cancel().catch(() => undefined);
                this.token = null;
                this.refused('credential_refused');
                return unavailable('credential_refused', this.remembered?.until);
            }
        }
        return response;
    }

    /** The connection changed: forget the token, the refusal and the connection read. */
    @OnEvent(EverConnectConnectionChangedEvent.EVENT_NAME)
    onConnectionChanged(): void {
        this.token = null;
        this.connected = null;
        this.payer = null;
        this.payerUnreadableUntil = 0;
        this.remembered = null;
    }

    /**
     * `hosted_models` changed on a tenant link (enabled, revoked, denied, the
     * link ended): what was remembered was learned under the other state, and
     * an integration that went off takes the token with it.
     */
    @OnEvent(EverConnectIntegrationChangedEvent.EVENT_NAME)
    onIntegrationChanged(event: EverConnectIntegrationChangedEvent): void {
        if (event.integrationKey !== EVER_AI_INTEGRATION_KEY) return;
        if (event.enabled) {
            this.remembered = null;
            this.payer = null;
            this.payerUnreadableUntil = 0;
        } else {
            this.forget();
        }
    }

    /** A tenant link was made or ended here: the paying organization's links are read again. */
    @OnEvent(EverConnectLinkChangedEvent.EVENT_NAME)
    onLinkChanged(): void {
        this.payer = null;
        this.payerUnreadableUntil = 0;
    }

    /** The consent went off: forget the token, the refusal and the paying organization's links. */
    private forget(): void {
        this.token = null;
        this.payer = null;
        this.payerUnreadableUntil = 0;
        this.remembered = null;
    }

    /**
     * Why prompts may not leave for want of the consent, read from the states
     * Ever Platform reported (never by sending a prompt); `null` when
     * `hosted_models` is enabled on a tenant link of the organization that pays.
     * Ever Platform's own view of the installation (no prompt, no AI request)
     * names the paying organization's links: none at all means there is nothing
     * to consent on yet (`no_payer_link`: an Organization must be linked to it
     * first).
     */
    private async consentReason(): Promise<EverAiUnavailableReason | null> {
        const integrations = this.integrations;
        if (!integrations) return 'not_consented';
        let states: Awaited<ReturnType<EverConnectIntegrationService['linkStates']>>;
        try {
            states = await integrations.linkStates(EVER_AI_INTEGRATION_KEY);
        } catch {
            return 'not_consented';
        }
        const enabled = states.filter((link) => link.enabled);
        if (enabled.length === 0) {
            if (states.some((link) => link.state === 'coming_soon')) return 'not_offered';
            // Nothing consented: whether the paying organization has a link here to consent on.
            // Not read, it stays "not consented" (nothing is sent either way).
            const payer = await this.payerLinks(false);
            return payer !== null && payer.size === 0 ? 'no_payer_link' : 'not_consented';
        }
        const payer = await this.payerLinks(true);
        if (payer === null) return 'unreachable';
        if (enabled.some((link) => payer.has(link.linkId))) return null;
        return payer.size === 0 ? 'no_payer_link' : 'not_consented';
    }

    /**
     * The tenant links of the organization that connected the installation (it
     * pays), from Ever Platform's view of the installation; `null` when it
     * could not be read: not asked again for a minute, and, with
     * `rememberFailure` (some link has the consent), remembered as
     * `unreachable`.
     */
    private async payerLinks(rememberFailure: boolean): Promise<ReadonlySet<string> | null> {
        if (this.payer && this.payer.until > Date.now()) return this.payer.links;
        if (this.payerUnreadableUntil > Date.now()) {
            if (rememberFailure) this.refused('unreachable');
            return null;
        }
        try {
            const client = await this.connection.client();
            if (!client) return null;
            const self = (await client.instances.self()) as unknown as {
                instance?: { owner_org_id?: unknown };
                tenant_links?: ReadonlyArray<{ id?: unknown; org_id?: unknown }>;
            };
            const owner = self?.instance?.owner_org_id;
            const links = new Set<string>();
            if (typeof owner === 'string' && owner !== '') {
                for (const link of self.tenant_links ?? []) {
                    if (link?.org_id === owner && typeof link.id === 'string') links.add(link.id);
                }
            }
            this.payer = { links, until: Date.now() + PAYER_LINKS_TTL_MS };
            this.payerUnreadableUntil = 0;
            return links;
        } catch {
            this.payerUnreadableUntil = Date.now() + PAYER_LINKS_RETRY_MS;
            if (rememberFailure) this.refused('unreachable');
            return null;
        }
    }

    private rememberedReason(): EverAiUnavailableReason | null {
        if (!this.remembered) return null;
        if (this.remembered.until > Date.now()) return this.remembered.reason;
        this.remembered = null;
        return null;
    }

    private async isConnected(): Promise<boolean> {
        if (this.connected && this.connected.until > Date.now()) return this.connected.value;
        let value = false;
        try {
            const row = await this.connection.connection();
            value = row.status === 'active' && Boolean(row.platformInstanceId);
        } catch {
            value = false;
        }
        this.connected = { value, until: Date.now() + CONNECTION_TTL_MS };
        return value;
    }

    /** `<Ever Platform API>/v1/ai/chat/completions`; plain `http` only to a local address, as the SDK. */
    private completionsUrl(): string | null {
        let base: URL;
        try {
            base = new URL(this.config.platformApiUrl);
        } catch {
            return null;
        }
        if (
            base.protocol !== 'https:' &&
            !(base.protocol === 'http:' && isLocalHost(base.hostname))
        ) {
            return null;
        }
        return `${this.config.platformApiUrl.replace(/\/+$/, '')}${EVER_AI_COMPLETIONS_PATH}`;
    }

    /** The audience of a client assertion: `<issuer>/v1/instances/token`, the issuer as the SDK reads it. */
    private assertionAudience(): string {
        const base = new URL(this.config.platformApiUrl);
        let issuer = base.origin;
        if (this.config.issuer && isLocalHost(base.hostname)) {
            try {
                issuer = new URL(this.config.issuer).origin;
            } catch {
                issuer = base.origin;
            }
        }
        return `${issuer}${CONSTANTS.assertion_audience_path}`;
    }

    /**
     * The instance token, got once and kept in memory until it is due for
     * refresh; `null` when the installation cannot get one (not connected, no
     * connect key, or Ever Platform refused the assertion). Ever Platform not
     * answering rejects.
     */
    private async bearer(): Promise<string | null> {
        const held = this.token;
        if (held && Date.now() < held.refreshAt) return held.value;
        if (!this.acquiring) {
            this.acquiring = this.acquire().finally(() => {
                this.acquiring = null;
            });
        }
        return this.acquiring;
    }

    private async acquire(): Promise<string | null> {
        const client = await this.connection.client();
        const row = await this.connection.connection();
        const signer = await this.keys.signer();
        if (!client || !signer || row.status !== 'active' || !row.platformInstanceId) return null;
        const assertion = await signClientAssertion({
            signer,
            registryInstanceId: row.platformInstanceId,
            audience: this.assertionAudience(),
        });
        let answer: { access_token?: unknown; expires_in?: unknown };
        try {
            answer = (await client.call('instanceToken', {
                body: {
                    grant_type: 'client_credentials',
                    client_assertion_type: CONSTANTS.client_assertion_type,
                    client_assertion: assertion,
                },
            })) as unknown as { access_token?: unknown; expires_in?: unknown };
        } catch (error) {
            const failure = platformFailure(error);
            if (failure.kind === 'problem' || failure.kind === 'refused') {
                const why =
                    failure.kind === 'problem' ? `${failure.status} ${failure.code}` : failure.code;
                this.logger.warn(
                    `Ever Platform refused the installation's token for Ever AI (${why})`,
                );
                return null;
            }
            throw error;
        }
        const value = answer?.access_token;
        if (typeof value !== 'string' || !value.startsWith(CONSTANTS.instance_token_prefix)) {
            return null;
        }
        const life =
            typeof answer.expires_in === 'number' &&
            Number.isInteger(answer.expires_in) &&
            answer.expires_in > 0
                ? answer.expires_in
                : CONSTANTS.token_ttl_s;
        const refreshAfterS = Math.min(CONSTANTS.token_refresh_after_s, Math.max(0, life - 60));
        this.token = { value, refreshAt: Date.now() + refreshAfterS * 1000 };
        return value;
    }

    /** The SDK's own user agent, so Ever Platform reads Ever AI requests like every other call. */
    private userAgent(): string {
        const version = versionAndChannel(getBuildInfo().version).version;
        return `ever-connect-sdk/${SDK_VERSION} (works/${version})`;
    }

    /** One request to Ever Platform. Rejects only when it did not answer (or the caller aborted). */
    private async post(url: string, token: string, request: EverAiSendRequest): Promise<Response> {
        const timeout = new AbortController();
        const timer = setTimeout(
            () => timeout.abort(),
            request.stream ? STREAM_HEADERS_TIMEOUT_MS : ANSWER_TIMEOUT_MS,
        );
        timer.unref?.();
        const signal = request.signal
            ? AbortSignal.any([request.signal, timeout.signal])
            : timeout.signal;
        try {
            return await fetch(url, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${token}`,
                    'content-type': 'application/json',
                    accept: request.stream
                        ? 'text/event-stream, application/json, application/problem+json'
                        : 'application/json, application/problem+json',
                    'user-agent': this.userAgent(),
                },
                body: request.body,
                // The token goes to Ever Platform's API and nowhere else.
                redirect: 'error',
                signal,
            });
        } catch (error) {
            if (request.signal?.aborted) throw error;
            // Our own time limit or the network: Ever Platform did not answer.
            throw new Error(
                timeout.signal.aborted
                    ? 'Ever Platform did not answer in time'
                    : 'Ever Platform could not be reached',
            );
        } finally {
            clearTimeout(timer);
        }
    }
}

/**
 * The answer a request this installation does not send gets: what Ever
 * Platform itself answers for the same reason, so the plugin reads the same
 * reason back (`refusal.ts`).
 */
const UNAVAILABLE_ANSWERS: Readonly<
    Record<EverAiUnavailableReason, { readonly status: number; readonly code: string }>
> = Object.freeze({
    switched_off: { status: 403, code: 'ever_ai_switched_off' },
    not_connected: { status: 403, code: 'installation_not_connected' },
    not_offered: { status: 404, code: 'module_disabled' },
    not_consented: { status: 403, code: 'integration_disabled' },
    no_payer_link: { status: 403, code: 'ever_ai_no_payer_link' },
    credits_exhausted: { status: 402, code: 'credits_exhausted' },
    free_daily_limit: { status: 402, code: EVER_AI_FREE_DAILY_LIMIT_CODE },
    cooling_down: { status: 429, code: 'ever_ai_cooling_down' },
    busy: { status: 503, code: 'ever_ai_busy' },
    credential_refused: { status: 401, code: 'ever_ai_credential_refused' },
    refused: { status: 403, code: 'ever_ai_refused' },
    unreachable: { status: 503, code: 'ever_ai_unreachable' },
});

/**
 * Until when a refusal keeps Ever AI unavailable (epoch ms; `now` or earlier:
 * not remembered). `until` is the time the refusal named, kept when it is
 * ahead and within the reason's bound; a daily allowance of free credits used
 * up without one holds until the next midnight UTC. With no reset at all (free
 * credits do not pay there), it holds as long as credits spent.
 */
export function rememberedUntil(
    reason: EverAiUnavailableReason,
    until: number | undefined,
    now: number,
    detail?: EverAiRefusalDetail,
): number {
    const bound = EVER_AI_REMEMBER_MS[reason] ?? 0;
    if (bound <= 0) return now;
    if (reason === 'free_daily_limit' && detail?.noReset) {
        return now + EVER_AI_REMEMBER_MS.credits_exhausted;
    }
    if (
        typeof until === 'number' &&
        Number.isFinite(until) &&
        until > now &&
        until <= now + bound
    ) {
        return until;
    }
    if (reason === 'free_daily_limit') {
        const date = new Date(now);
        return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
    }
    return now + bound;
}

/**
 * The host's own answer for a reason it holds. `until` (epoch ms), when the
 * reason is remembered, becomes `Retry-After`: the plugin reads back the same
 * end, not a new one.
 */
function unavailable(reason: EverAiUnavailableReason, until?: number): Response {
    const { status, code } = UNAVAILABLE_ANSWERS[reason];
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (typeof until === 'number' && until > Date.now()) {
        headers['retry-after'] = String(Math.ceil((until - Date.now()) / 1000));
    }
    return new Response(
        JSON.stringify({ error: { message: `Ever AI is not available (${reason})`, code } }),
        { status, headers },
    );
}
