import { Injectable, Optional } from '@nestjs/common';
import {
    EVER_PLATFORM_SETTINGS_PATH,
    EVER_WORKS_LICENCES_URL,
    everLicenceCoveredMembers,
    everLicenceStateOf,
    everPlatformBillingUrl,
    type EverAiSummaryView,
    type EverLicenceConnectAction,
    type EverLicenceSummaryView,
    type EverLicenceView,
} from '@ever-works/contracts';
import {
    OrganizationMemberRepository,
    TenantRepository,
    UserRepository,
} from '@ever-works/agent/database';
import { SeatsService } from '@ever-works/agent/subscriptions';
import { EverConnectEntitlementService } from '../entitlements/ever-connect-entitlement.service';
import { EverAiService } from '../ever-ai/ever-ai.service';
import { EverConnectService } from '../ever-connect.service';
import { isEverOperatedInstall } from './licence-install';

type Env = Readonly<Record<string, string | undefined>>;

/** The whole answer on an installation operated by Ever: the web app shows nothing for it. */
const CLOUD_SUMMARY: EverLicenceSummaryView = Object.freeze({
    selfHosted: false,
    connected: false,
    licence: null,
    members: Object.freeze({ used: 0, covered: null }),
    state: 'cloud',
    connectAction: 'none',
    links: Object.freeze({
        connect: EVER_PLATFORM_SETTINGS_PATH,
        addMembers: everPlatformBillingUrl(null),
        pricing: EVER_WORKS_LICENCES_URL,
    }),
});

/** The tiers of an entitlement document that are a licence (`free` is the community floor). */
const LICENSED_TIERS: ReadonlySet<string> = new Set(['paid', 'bundle', 'included']);

/**
 * The licence summary of a self-hosted installation: whether it is connected
 * to Ever Platform, the licence its verified entitlement document names, and
 * how many members it has next to how many the licence covers.
 *
 * **It only reports.** Nothing reads the answer to refuse, hold or slow down
 * anything: inviting a person, accepting an invitation and creating an agent
 * never depend on it (`SeatsService.assertSeatAvailable` is a no-op while
 * subscriptions are off, which is every self-hosted installation). The web
 * app shows the answer to owners and administrators as a card in Settings and
 * as one notice they can dismiss.
 *
 * - **No request leaves the installation.** Every value is read from the
 *   database: the seat count, the connection row and the stored document. The
 *   two Ever Connect services are optional; while `EVER_CONNECT_ENABLED` is
 *   off they are absent and the installation reads as not connected.
 * - **The members counted** are the people and the active agents of the
 *   caller's workspace (Tenant): `SeatsService.countUsage`, the number the
 *   Billing page calls seats. A person in three Organizations is one member.
 * - **The members covered** are `limits.members` of the stored document.
 *   `-1`, no document, and a document past its grace period are unknown
 *   (`null`), and with an unknown number nobody is told they are over it.
 * - **Ever AI** (`everAi`, only while `EVER_CONNECT_EVER_AI_ENABLED` is on):
 *   the monthly credits of the stored document's plan and why Ever AI is not
 *   used right now. The balance is not known here (`null`): Ever Platform has
 *   no balance read for an installation yet.
 */
@Injectable()
export class LicenceSummaryService {
    constructor(
        private readonly seats: SeatsService,
        private readonly users: UserRepository,
        private readonly tenants: TenantRepository,
        private readonly members: OrganizationMemberRepository,
        @Optional() private readonly connection?: EverConnectService,
        @Optional() private readonly entitlements?: EverConnectEntitlementService,
        @Optional() private readonly everAi?: EverAiService,
    ) {}

    /**
     * Whether the person is an owner or an administrator here: a platform
     * administrator, the owner of their workspace (a person with no workspace
     * yet owns their own account), or a member whose role in one of its
     * Organizations is `admin` or `owner`. A regular member and a temporary
     * (anonymous) account are not.
     */
    async isOwnerOrAdmin(userId: string): Promise<boolean> {
        const user = await this.users.findById(userId);
        if (!user || user.isAnonymous === true) return false;
        if (user.isPlatformAdmin === true) return true;
        if (!user.tenantId) return true;
        const tenant = await this.tenants.findById(user.tenantId);
        if (tenant?.ownerUserId === user.id) return true;
        const administered = await this.members.listAdministeredOrganizationIds(
            user.id,
            user.tenantId,
        );
        return administered.length > 0;
    }

    /** Whether Ever operates this installation: then the summary is `cloud` and nothing is read. */
    isEverOperated(env: Env = process.env): boolean {
        return isEverOperatedInstall(env);
    }

    async summary(userId: string, env: Env = process.env): Promise<EverLicenceSummaryView> {
        const cloud = isEverOperatedInstall(env);
        // The dashboard asks on every page: on an installation operated by Ever
        // the answer is always the same, so nothing is counted or read for it.
        if (cloud) return CLOUD_SUMMARY;
        const [user, used, connected, document] = await Promise.all([
            this.users.findById(userId),
            this.membersUsed(userId),
            this.isConnected(),
            // The document was this connection's: without one it says nothing.
            this.entitlements?.instanceLicence().catch(() => null) ?? null,
        ]);
        const stored = connected ? document : null;
        const licence: EverLicenceView | null =
            stored && (stored.licenceIds.length > 0 || LICENSED_TIERS.has(stored.tier ?? ''))
                ? {
                      ids: [...stored.licenceIds],
                      planCode: stored.planCode ?? '',
                      tier: stored.tier ?? '',
                  }
                : null;
        // A document past its grace period may no longer be true: the licence
        // it names is still shown, the number it covers is not relied on.
        const covered =
            stored && stored.status !== 'paused'
                ? everLicenceCoveredMembers(stored.membersLimit)
                : null;
        const everAi = await this.everAiView(stored?.planCode ?? null);
        const state = everLicenceStateOf({
            cloud,
            connected,
            hasLicence: licence !== null,
            used,
            covered,
        });
        return {
            selfHosted: !cloud,
            connected,
            licence,
            members: { used, covered },
            state,
            connectAction: this.connectAction(cloud, connected, user?.isPlatformAdmin === true),
            ...(everAi ? { everAi } : {}),
            links: {
                connect: EVER_PLATFORM_SETTINGS_PATH,
                addMembers: everPlatformBillingUrl(stored?.handle),
                pricing: EVER_WORKS_LICENCES_URL,
            },
        };
    }

    /**
     * What the person asking can do about the connection. Connecting is the
     * platform administrator's, and needs the Ever Connect module, which the
     * operator switches on (`EVER_CONNECT_ENABLED=true`).
     */
    private connectAction(
        cloud: boolean,
        connected: boolean,
        platformAdmin: boolean,
    ): EverLicenceConnectAction {
        if (cloud || connected) return 'none';
        if (!platformAdmin) return 'ask_admin';
        return this.connection ? 'connect' : 'enable_module';
    }

    /** People and active agents of the caller's workspace. Never less than the caller. */
    private async membersUsed(userId: string): Promise<number> {
        try {
            const owner = await this.seats.resolveBillingOwner(userId);
            const { members, agents } = await this.seats.countUsage(owner);
            return Math.max(1, members + agents);
        } catch {
            return 1;
        }
    }

    /**
     * Ever AI, while its switch is on: listed or not, the plan's monthly
     * credits (from the stored document), and why it is not used right now.
     * Read from memory and the stored document; nothing is asked of Ever Platform.
     */
    private async everAiView(planCode: string | null): Promise<EverAiSummaryView | null> {
        if (!this.everAi) return null;
        try {
            return await this.everAi.view(planCode);
        } catch {
            return null;
        }
    }

    private async isConnected(): Promise<boolean> {
        if (!this.connection) return false;
        try {
            const row = await this.connection.connection();
            return row.status === 'active' && Boolean(row.platformInstanceId);
        } catch {
            return false;
        }
    }
}
