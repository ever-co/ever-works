// The services the summary reads are doubles; what is under test is that Nest
// resolves the controller, the guard and the service with and without the
// Ever Connect module's providers.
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

import { ForbiddenException, type ExecutionContext, type Provider } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import {
    OrganizationMemberRepository,
    TenantRepository,
    UserRepository,
} from '@ever-works/agent/database';
import { SeatsService } from '@ever-works/agent/subscriptions';
import { EverConnectEntitlementService } from '../../entitlements/ever-connect-entitlement.service';
import { EverConnectService } from '../../ever-connect.service';
import { LicenceAudienceGuard } from '../licence-audience.guard';
import { LicenceSummaryController } from '../licence-summary.controller';
import { LicenceSummaryService } from '../licence-summary.service';

/**
 * `LicenceSummaryModule` is loaded on every installation, and the two Ever
 * Connect services it reads exist only with `EVER_CONNECT_ENABLED=true`. This
 * spec builds the same providers both ways, through Nest's own container, so a
 * missing `@Optional()` (which would stop the API from starting on every
 * installation that has Ever Connect off: the default) fails here.
 */
const PEOPLE: Record<string, { id: string; tenantId: string; isPlatformAdmin?: boolean }> = {
    operator: { id: 'operator', tenantId: 'ten-1', isPlatformAdmin: true },
    member: { id: 'member', tenantId: 'ten-1' },
};

function providers(everConnect: boolean): Provider[] {
    const always: Provider[] = [
        LicenceSummaryService,
        LicenceAudienceGuard,
        {
            provide: SeatsService,
            useValue: {
                resolveBillingOwner: async () => 'operator',
                countUsage: async () => ({ members: 30, agents: 1 }),
            },
        },
        { provide: UserRepository, useValue: { findById: async (id: string) => PEOPLE[id] } },
        {
            provide: TenantRepository,
            useValue: { findById: async () => ({ id: 'ten-1', ownerUserId: 'someone-else' }) },
        },
        {
            provide: OrganizationMemberRepository,
            useValue: { listAdministeredOrganizationIds: async () => [] },
        },
    ];
    if (!everConnect) return always;
    return [
        ...always,
        {
            provide: EverConnectService,
            useValue: {
                connection: async () => ({ status: 'active', platformInstanceId: 'ins-1' }),
            },
        },
        {
            provide: EverConnectEntitlementService,
            useValue: {
                instanceLicence: async () => ({
                    status: 'valid',
                    tier: 'paid',
                    planCode: 'business',
                    licenceIds: ['EVER-WORKS-SB-1A2B3C4D'],
                    handle: 'acme',
                    membersLimit: 25,
                }),
            },
        },
    ];
}

const built: TestingModule[] = [];

async function build(everConnect: boolean) {
    const moduleRef = await Test.createTestingModule({
        controllers: [LicenceSummaryController],
        providers: providers(everConnect),
    }).compile();
    built.push(moduleRef);
    return {
        controller: moduleRef.get(LicenceSummaryController),
        guard: moduleRef.get(LicenceAudienceGuard),
    };
}

const requestOf = (userId: string) =>
    ({
        switchToHttp: () => ({ getRequest: () => ({ user: { userId } }) }),
    }) as unknown as ExecutionContext;

describe('the licence summary, wired through Nest', () => {
    const saved = { ...process.env };

    beforeEach(() => {
        // A self-hosted installation: none of the signals of one operated by Ever.
        delete process.env.EVER_INSTALL_SOURCE;
        delete process.env.SUBSCRIPTIONS_ENABLED;
        delete process.env.DEMO;
    });

    afterEach(async () => {
        process.env = { ...saved };
        await Promise.all(built.splice(0).map((moduleRef) => moduleRef.close()));
    });

    it('with Ever Connect off (the default) it still resolves, and says "not connected"', async () => {
        const { controller } = await build(false);
        await expect(controller.summary({ userId: 'operator' } as never)).resolves.toMatchObject({
            selfHosted: true,
            connected: false,
            licence: null,
            members: { used: 31, covered: null },
            state: 'not_connected',
            connectAction: 'enable_module',
        });
    });

    it('with Ever Connect on it reads the connection and the stored document', async () => {
        const { controller } = await build(true);
        await expect(controller.summary({ userId: 'operator' } as never)).resolves.toMatchObject({
            connected: true,
            licence: { ids: ['EVER-WORKS-SB-1A2B3C4D'], planCode: 'business', tier: 'paid' },
            members: { used: 31, covered: 25 },
            state: 'over',
            connectAction: 'none',
            links: { addMembers: 'https://app.ever.co/o/acme/billing' },
        });
    });

    it('the guard lets an administrator through and answers a regular member 403, either way', async () => {
        for (const everConnect of [false, true]) {
            const { guard } = await build(everConnect);
            await expect(guard.canActivate(requestOf('operator'))).resolves.toBe(true);
            await expect(guard.canActivate(requestOf('member'))).rejects.toBeInstanceOf(
                ForbiddenException,
            );
        }
    });
});
