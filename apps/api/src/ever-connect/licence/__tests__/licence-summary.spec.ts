// The summary's own rules are under test; the services it reads are doubles.
jest.mock('@ever-works/agent/database', () => ({
    OrganizationMemberRepository: class OrganizationMemberRepository {},
    TenantRepository: class TenantRepository {},
    UserRepository: class UserRepository {},
}));
jest.mock('@ever-works/agent/subscriptions', () => ({
    SeatsService: class SeatsService {},
}));
jest.mock('../../entitlements/ever-connect-entitlement.service', () => ({
    EverConnectEntitlementService: class EverConnectEntitlementService {},
}));
jest.mock('../../ever-connect.service', () => ({
    EverConnectService: class EverConnectService {},
}));
jest.mock('../../ever-ai/ever-ai.service', () => ({
    EverAiService: class EverAiService {},
}));

import { ForbiddenException, type ExecutionContext } from '@nestjs/common';
import {
    EVER_LICENCE_INCLUDED_MEMBERS,
    everLicenceNoticeOf,
    type EverAiSummaryView,
} from '@ever-works/contracts';
import type { EverConnectInstanceLicence } from '../../entitlements/ever-connect-entitlement.service';
import { LicenceAudienceGuard } from '../licence-audience.guard';
import { isEverOperatedInstall } from '../licence-install';
import { LicenceSummaryService } from '../licence-summary.service';

/**
 * The licence summary of a self-hosted installation
 * (`GET /api/ever-connect/licence-summary`): its five states, who may read
 * it, and that it is made of what the installation already holds, with no
 * request to anything.
 */
const TENANT = 'ten-1';
const SELF_HOSTED = {};

interface Person {
    id: string;
    tenantId: string | null;
    isPlatformAdmin?: boolean;
    isAnonymous?: boolean;
}

const PEOPLE: Record<string, Person> = {
    operator: { id: 'operator', tenantId: TENANT, isPlatformAdmin: true },
    owner: { id: 'owner', tenantId: TENANT },
    'org-admin': { id: 'org-admin', tenantId: TENANT },
    member: { id: 'member', tenantId: TENANT },
    solo: { id: 'solo', tenantId: null },
    visitor: { id: 'visitor', tenantId: null, isAnonymous: true },
};

function paid(overrides: Partial<EverConnectInstanceLicence> = {}): EverConnectInstanceLicence {
    return {
        status: 'valid',
        tier: 'paid',
        planCode: 'ever_works_selfhosted_small_business_lifetime',
        licenceIds: ['EVER-WORKS-SB-1A2B3C4D'],
        handle: 'acme-labs',
        membersLimit: 25,
        ...overrides,
    };
}

const COMMUNITY: EverConnectInstanceLicence = {
    status: 'valid',
    tier: 'free',
    planCode: 'community',
    licenceIds: [],
    handle: 'acme-labs',
    membersLimit: 25,
};

function build(
    options: {
        members?: number;
        agents?: number;
        /** `undefined`: the Ever Connect module is not loaded. */
        connection?: 'active' | 'pending_approval' | 'disconnected' | 'revoked';
        document?: EverConnectInstanceLicence | null;
        seatsFail?: boolean;
        /** What the Ever AI service answers; `undefined`: no Ever AI service. */
        everAi?: EverAiSummaryView | null | 'fails';
    } = {},
) {
    const seats = {
        resolveBillingOwner: jest.fn(async () => 'owner'),
        countUsage: jest.fn(async () => {
            if (options.seatsFail) throw new Error('database is down');
            return { members: options.members ?? 3, agents: options.agents ?? 2 };
        }),
        assertSeatAvailable: jest.fn(),
    };
    const users = { findById: jest.fn(async (id: string) => PEOPLE[id] ?? null) };
    const tenants = { findById: jest.fn(async () => ({ id: TENANT, ownerUserId: 'owner' })) };
    const members = {
        listAdministeredOrganizationIds: jest.fn(async (userId: string) =>
            userId === 'org-admin' ? ['org-1'] : [],
        ),
    };
    const connection =
        options.connection === undefined
            ? undefined
            : {
                  connection: jest.fn(async () => ({
                      status: options.connection,
                      platformInstanceId: options.connection === 'disconnected' ? null : 'ins-1',
                  })),
                  // Anything that would talk to Ever Platform fails the test.
                  client: jest.fn(() => {
                      throw new Error('the summary must not use the client');
                  }),
              };
    const entitlements =
        options.connection === undefined
            ? undefined
            : {
                  instanceLicence: jest.fn(async () => options.document ?? null),
                  refreshInstance: jest.fn(() => {
                      throw new Error('the summary must not refresh a document');
                  }),
              };
    const everAi =
        options.everAi === undefined
            ? undefined
            : {
                  view: jest.fn(async () => {
                      if (options.everAi === 'fails') throw new Error('unreadable');
                      return options.everAi;
                  }),
                  // Anything that would talk to Ever Platform fails the test.
                  send: jest.fn(() => {
                      throw new Error('the summary must not send anything');
                  }),
              };
    const service = new LicenceSummaryService(
        seats as never,
        users as never,
        tenants as never,
        members as never,
        connection as never,
        entitlements as never,
        everAi as never,
    );
    return { service, seats, users, tenants, members, connection, entitlements, everAi };
}

describe('isEverOperatedInstall — an installation operated by Ever', () => {
    it('a self-hosted installation declares nothing', () => {
        expect(isEverOperatedInstall({})).toBe(false);
        expect(isEverOperatedInstall({ EVER_INSTALL_SOURCE: 'self-hosted' })).toBe(false);
        expect(isEverOperatedInstall({ EVER_INSTALL_SOURCE: 'desktop' })).toBe(false);
        expect(isEverOperatedInstall({ EVER_INSTALL_SOURCE: 'partner:acme-hosting' })).toBe(false);
        expect(isEverOperatedInstall({ SUBSCRIPTIONS_ENABLED: 'false', DEMO: 'false' })).toBe(
            false,
        );
    });

    it('the declared install source, the plan system or demo mode: any one is enough', () => {
        expect(isEverOperatedInstall({ EVER_INSTALL_SOURCE: 'cloud' })).toBe(true);
        expect(isEverOperatedInstall({ EVER_INSTALL_SOURCE: ' Cloud ' })).toBe(true);
        expect(isEverOperatedInstall({ SUBSCRIPTIONS_ENABLED: 'true' })).toBe(true);
        expect(isEverOperatedInstall({ DEMO: 'true' })).toBe(true);
    });
});

describe('LicenceSummaryService.summary — the states', () => {
    it('cloud: nothing to show, whatever the installation holds', async () => {
        for (const env of [
            { EVER_INSTALL_SOURCE: 'cloud' },
            { SUBSCRIPTIONS_ENABLED: 'true' },
            { DEMO: 'true' },
        ]) {
            const built = build({ members: 400, connection: 'active', document: paid() });
            const summary = await built.service.summary('operator', env);
            expect(summary).toMatchObject({
                selfHosted: false,
                connected: false,
                licence: null,
                members: { used: 0, covered: null },
                state: 'cloud',
                connectAction: 'none',
            });
            expect(everLicenceNoticeOf(summary)).toBeNull();
            // The dashboard asks on every page: nothing is counted or read for it.
            expect(built.users.findById).not.toHaveBeenCalled();
            expect(built.seats.resolveBillingOwner).not.toHaveBeenCalled();
            expect(built.seats.countUsage).not.toHaveBeenCalled();
            expect(built.connection?.connection).not.toHaveBeenCalled();
            expect(built.entitlements?.instanceLicence).not.toHaveBeenCalled();
        }
    });

    it('not_connected: Ever Connect is switched off (the default)', async () => {
        const { service } = build({ members: 3, agents: 2 });
        expect(await service.summary('operator', SELF_HOSTED)).toEqual({
            selfHosted: true,
            connected: false,
            licence: null,
            members: { used: 5, covered: null },
            state: 'not_connected',
            connectAction: 'enable_module',
            links: {
                connect: '/settings/ever-platform',
                addMembers: 'https://app.ever.co',
                pricing: 'https://ever.works/pricing',
            },
        });
    });

    it('not_connected: the module is loaded and nobody connected it', async () => {
        for (const connection of ['disconnected', 'revoked', 'pending_approval'] as const) {
            // A document kept from an earlier connection says nothing now.
            const { service } = build({ connection, document: paid() });
            expect(await service.summary('operator', SELF_HOSTED)).toMatchObject({
                connected: false,
                licence: null,
                members: { covered: null },
                state: 'not_connected',
                connectAction: 'connect',
            });
        }
    });

    it('no_licence: connected, and no document is stored', async () => {
        const { service } = build({ connection: 'active', document: null });
        expect(await service.summary('operator', SELF_HOSTED)).toMatchObject({
            connected: true,
            licence: null,
            members: { used: 5, covered: null },
            state: 'no_licence',
            connectAction: 'none',
        });
    });

    it('no_licence: connected with the community document', async () => {
        const { service } = build({ connection: 'active', document: COMMUNITY });
        expect(await service.summary('operator', SELF_HOSTED)).toMatchObject({
            connected: true,
            licence: null,
            members: { used: 5, covered: 25 },
            state: 'no_licence',
        });
    });

    it('covered: a licence that covers every member', async () => {
        const { service } = build({
            members: 20,
            agents: 5,
            connection: 'active',
            document: paid(),
        });
        expect(await service.summary('operator', SELF_HOSTED)).toEqual({
            selfHosted: true,
            connected: true,
            licence: {
                ids: ['EVER-WORKS-SB-1A2B3C4D'],
                planCode: 'ever_works_selfhosted_small_business_lifetime',
                tier: 'paid',
            },
            members: { used: 25, covered: 25 },
            state: 'covered',
            connectAction: 'none',
            links: {
                connect: '/settings/ever-platform',
                addMembers: 'https://app.ever.co/o/acme-labs/billing',
                pricing: 'https://ever.works/pricing',
            },
        });
    });

    it('over: a licence that covers fewer members than there are', async () => {
        const { service } = build({
            members: 22,
            agents: 5,
            connection: 'active',
            document: paid(),
        });
        const summary = await service.summary('operator', SELF_HOSTED);
        expect(summary).toMatchObject({ members: { used: 27, covered: 25 }, state: 'over' });
        expect(everLicenceNoticeOf(summary)).toMatchObject({ kind: 'over_licence', gap: 2 });
    });

    it('a subscription is a licence with no certificate id', async () => {
        const { service } = build({
            connection: 'active',
            document: paid({ licenceIds: [], planCode: 'selfhosted:works:small_business' }),
        });
        expect(await service.summary('operator', SELF_HOSTED)).toMatchObject({
            licence: { ids: [], planCode: 'selfhosted:works:small_business', tier: 'paid' },
            state: 'covered',
        });
    });

    it('covered unknown (-1, or no number): never "over", however many members', async () => {
        for (const membersLimit of [-1, null]) {
            const { service } = build({
                members: 4000,
                agents: 1000,
                connection: 'active',
                document: paid({ membersLimit }),
            });
            const summary = await service.summary('operator', SELF_HOSTED);
            expect(summary).toMatchObject({
                members: { used: 5000, covered: null },
                state: 'covered',
            });
            expect(everLicenceNoticeOf(summary)).toBeNull();
        }
    });

    it('a document past its grace period: the licence is shown, its number is not relied on', async () => {
        const { service } = build({
            members: 90,
            connection: 'active',
            document: paid({ status: 'paused' }),
        });
        const summary = await service.summary('operator', SELF_HOSTED);
        expect(summary).toMatchObject({
            licence: { ids: ['EVER-WORKS-SB-1A2B3C4D'] },
            members: { covered: null },
            state: 'covered',
        });
        expect(everLicenceNoticeOf(summary)).toBeNull();
    });

    it('with no licence the notice starts above the number a licence includes', async () => {
        const at = build({ members: EVER_LICENCE_INCLUDED_MEMBERS, agents: 0 });
        expect(everLicenceNoticeOf(await at.service.summary('operator', SELF_HOSTED))).toBeNull();

        const above = build({ members: 20, agents: 11 });
        expect(everLicenceNoticeOf(await above.service.summary('operator', SELF_HOSTED))).toEqual({
            kind: 'no_licence',
            used: 31,
            included: 25,
            gap: 6,
            pricePerMemberUsd: 5,
        });
    });
});

describe('LicenceSummaryService.summary — what it counts and what it never does', () => {
    it("counts the people and the active agents of the caller's workspace, charged to its owner", async () => {
        const { service, seats } = build({ members: 12, agents: 30 });
        const summary = await service.summary('member', SELF_HOSTED);
        expect(seats.resolveBillingOwner).toHaveBeenCalledWith('member');
        expect(seats.countUsage).toHaveBeenCalledWith('owner');
        expect(summary.members.used).toBe(42);
    });

    it('a count that cannot be read is one member, never an error', async () => {
        const { service } = build({ seatsFail: true });
        expect((await service.summary('operator', SELF_HOSTED)).members.used).toBe(1);
    });

    it('never asks the seat guard: the summary refuses nothing', async () => {
        const { service, seats } = build({ members: 4000, connection: 'active', document: paid() });
        await service.summary('operator', SELF_HOSTED);
        expect(seats.assertSeatAvailable).not.toHaveBeenCalled();
    });

    it('makes no request: not connected, connected, and with Ever Connect off', async () => {
        const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(() => {
            throw new Error('the summary must not make a request');
        });
        try {
            for (const options of [
                {},
                { connection: 'disconnected' as const },
                { connection: 'active' as const, document: paid() },
                { connection: 'active' as const, document: null },
            ]) {
                const { service, connection, entitlements } = build(options);
                await service.summary('operator', SELF_HOSTED);
                // With Ever Connect off there is no service to call at all.
                if (connection) expect(connection.client).not.toHaveBeenCalled();
                if (entitlements) expect(entitlements.refreshInstance).not.toHaveBeenCalled();
            }
            expect(fetchSpy).not.toHaveBeenCalled();
        } finally {
            fetchSpy.mockRestore();
        }
    });

    it('a document that cannot be read leaves the installation without a known licence', async () => {
        const { service, entitlements } = build({ connection: 'active' });
        entitlements?.instanceLicence.mockRejectedValue(new Error('unreadable'));
        expect(await service.summary('operator', SELF_HOSTED)).toMatchObject({
            connected: true,
            licence: null,
            state: 'no_licence',
        });
    });

    it("connecting is the platform administrator's: everyone else is told to ask", async () => {
        const { service } = build({ connection: 'disconnected' });
        expect((await service.summary('operator', SELF_HOSTED)).connectAction).toBe('connect');
        expect((await service.summary('owner', SELF_HOSTED)).connectAction).toBe('ask_admin');
        expect((await service.summary('org-admin', SELF_HOSTED)).connectAction).toBe('ask_admin');
    });
});

describe('LicenceSummaryService.summary — Ever AI', () => {
    const SMALL_BUSINESS = 'selfhosted:works:small_business';
    const OFFERED: EverAiSummaryView = {
        offered: true,
        monthlyCredits: 3000,
        balance: null,
        unavailableReason: null,
    };

    it('no line while Ever AI is switched off or its module is not loaded', async () => {
        for (const everAi of [undefined, null] as const) {
            const { service } = build({
                connection: 'active',
                document: paid({ planCode: SMALL_BUSINESS }),
                everAi,
            });
            expect(await service.summary('operator', SELF_HOSTED)).not.toHaveProperty('everAi');
        }
    });

    it("the line the service gives, asked with the stored document's plan", async () => {
        const { service, everAi } = build({
            connection: 'active',
            document: paid({ planCode: SMALL_BUSINESS }),
            everAi: OFFERED,
        });
        const summary = await service.summary('operator', SELF_HOSTED);
        expect(summary.everAi).toEqual(OFFERED);
        expect(everAi?.view).toHaveBeenCalledWith(SMALL_BUSINESS);
        expect(everAi?.send).not.toHaveBeenCalled();
    });

    it('not connected: asked with no plan (a kept document says nothing)', async () => {
        const unavailable: EverAiSummaryView = {
            offered: false,
            monthlyCredits: null,
            balance: null,
            unavailableReason: 'not_connected',
        };
        const { service, everAi } = build({
            connection: 'disconnected',
            document: paid({ planCode: SMALL_BUSINESS }),
            everAi: unavailable,
        });
        expect((await service.summary('operator', SELF_HOSTED)).everAi).toEqual(unavailable);
        expect(everAi?.view).toHaveBeenCalledWith(null);
    });

    it('a line that cannot be read is left out, never an error', async () => {
        const { service } = build({ connection: 'active', document: paid(), everAi: 'fails' });
        const summary = await service.summary('operator', SELF_HOSTED);
        expect(summary).not.toHaveProperty('everAi');
        expect(summary.state).not.toBe('cloud');
    });

    it('cloud: no line, and the service is not asked', async () => {
        const { service, everAi } = build({ connection: 'active', everAi: OFFERED });
        const summary = await service.summary('operator', { EVER_INSTALL_SOURCE: 'cloud' });
        expect(summary).not.toHaveProperty('everAi');
        expect(everAi?.view).not.toHaveBeenCalled();
    });
});

describe('who may read the summary — owners and administrators only', () => {
    function contextOf(user: unknown): ExecutionContext {
        return {
            switchToHttp: () => ({ getRequest: () => ({ user }) }),
        } as unknown as ExecutionContext;
    }

    it('a platform administrator, a workspace owner, an Organization administrator, a solo account', async () => {
        const { service } = build();
        for (const id of ['operator', 'owner', 'org-admin', 'solo']) {
            expect(await service.isOwnerOrAdmin(id)).toBe(true);
        }
    });

    it('never a regular member, a temporary account or an unknown one', async () => {
        const { service } = build();
        for (const id of ['member', 'visitor', 'nobody']) {
            expect(await service.isOwnerOrAdmin(id)).toBe(false);
        }
    });

    it("on an installation operated by Ever the guard reads nobody's role", async () => {
        const { service, users, tenants, members } = build();
        jest.spyOn(service, 'isEverOperated').mockReturnValue(true);
        const guard = new LicenceAudienceGuard(service);
        for (const user of [{ userId: 'member' }, { userId: 'owner' }, { userId: 'visitor' }]) {
            await expect(guard.canActivate(contextOf(user))).resolves.toBe(true);
        }
        expect(users.findById).not.toHaveBeenCalled();
        expect(tenants.findById).not.toHaveBeenCalled();
        expect(members.listAdministeredOrganizationIds).not.toHaveBeenCalled();
        // A request with no person behind it is still refused.
        for (const user of [{}, undefined]) {
            await expect(guard.canActivate(contextOf(user))).rejects.toBeInstanceOf(
                ForbiddenException,
            );
        }
    });

    it('the guard answers 403 to everyone else, and to a request with no person', async () => {
        const { service } = build();
        jest.spyOn(service, 'isEverOperated').mockReturnValue(false);
        const guard = new LicenceAudienceGuard(service);
        await expect(guard.canActivate(contextOf({ userId: 'operator' }))).resolves.toBe(true);
        await expect(guard.canActivate(contextOf({ userId: 'owner' }))).resolves.toBe(true);
        for (const user of [
            { userId: 'member' },
            { userId: 'visitor' },
            { userId: 'owner', isAnonymous: true },
            {},
            undefined,
        ]) {
            await expect(guard.canActivate(contextOf(user))).rejects.toBeInstanceOf(
                ForbiddenException,
            );
        }
    });
});
