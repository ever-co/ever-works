import { AgentsService } from '@src/agents/agents.service';
import { AgentScope } from '@src/entities/agent.entity';
import { SubscriptionStatus } from '@src/entities/user-subscription.entity';
import { SeatLimitExceededError, SeatsService } from './seats.service';

/**
 * A self-hosted installation is never refused a member or an agent.
 *
 * Subscriptions are off there (`SUBSCRIPTIONS_ENABLED` unset: the default of
 * every self-hosting file), so the seat guard that Ever Works cloud enforces
 * must admit everything, however far above 25 the installation is. The
 * installation only suggests a licence (`GET /api/ever-connect/licence-summary`
 * and the members notice); it never holds anyone back.
 *
 * The plan row below is the one cloud refuses on: 25 seats included. Each
 * test runs the REAL `SeatsService`, and the last ones the REAL
 * `AgentsService.create` with it bound as the seat guard, exactly as the API
 * binds it (`SEAT_GUARD`).
 */
const PLAN_WITH_25_SEATS = {
    code: 'standard',
    displayName: 'Pro',
    hosting: 'cloud',
    seatsIncluded: 25,
    seatMonthlyPrice: '5',
};

function seatsWith(usage: { members: number; agents: number }) {
    const userSubscriptionRepository = {
        findActiveByUser: jest.fn(async () => ({
            id: 'sub-row-1',
            userId: 'owner-1',
            planCode: 'standard',
            status: SubscriptionStatus.ACTIVE,
            providerSubscriptionId: 'sub_stripe',
            seats: 0,
            plan: PLAN_WITH_25_SEATS,
        })),
    };
    const service = new SeatsService(
        { isConfigured: jest.fn(() => true) } as any,
        userSubscriptionRepository as any,
        { findByCode: jest.fn(async () => PLAN_WITH_25_SEATS) } as any,
        { countDistinctUsersForTenant: jest.fn(async () => usage.members) } as any,
        {
            countActiveForTenant: jest.fn(async () => usage.agents),
            countActiveForUser: jest.fn(async () => usage.agents),
        } as any,
        { findById: jest.fn(async () => ({ id: 'owner-1', tenantId: 'tenant-1' })) } as any,
        { findById: jest.fn(async () => ({ id: 'tenant-1', ownerUserId: 'owner-1' })) } as any,
    );
    return { service, userSubscriptionRepository };
}

/** The three repositories `AgentsService.create` writes through, as the service's own spec doubles them. */
function agentsServiceWith(seatGuard: SeatsService) {
    let created = 0;
    const agents = {
        findByUserIdAndSlug: jest.fn(async () => null),
        create: jest.fn(async (row: Record<string, unknown>) => ({
            id: `agent-${++created}`,
            targets: null,
            createdAt: new Date('2026-12-05T00:00:00Z'),
            updatedAt: new Date('2026-12-05T00:00:00Z'),
            ...row,
        })),
        withTransaction: jest.fn(<R>(fn: (manager: unknown) => Promise<R>) => fn({})),
    };
    const memberships = { replaceForAgent: jest.fn(), findByAgent: jest.fn(async () => []) };
    const service = new AgentsService(
        agents as any,
        memberships as any,
        {} as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        seatGuard,
    );
    return { service, agents };
}

const FAR_ABOVE_25 = [
    { members: 26, agents: 0 },
    { members: 25, agents: 75 },
    { members: 400, agents: 600 },
    { members: 5000, agents: 5000 },
];

describe('self-hosted: the seat guard never refuses', () => {
    const saved = { ...process.env };

    beforeEach(() => {
        // The self-hosted default: the variable is not set at all.
        delete process.env.SUBSCRIPTIONS_ENABLED;
        delete process.env.E2E_BYPASS_SEAT_LIMITS;
    });

    afterEach(() => {
        process.env = { ...saved };
    });

    it.each(FAR_ABOVE_25)(
        'admits a member and an agent with $members people and $agents agents',
        async (usage) => {
            const { service, userSubscriptionRepository } = seatsWith(usage);

            // One seat (an invitation, an accepted invitation, an agent) and many at once.
            await expect(service.assertSeatAvailable('owner-1')).resolves.toBeUndefined();
            await expect(service.assertSeatAvailable('owner-1', 1)).resolves.toBeUndefined();
            await expect(service.assertSeatAvailable('owner-1', 500)).resolves.toBeUndefined();

            // No plan is even looked up: there is nothing to be over.
            expect(userSubscriptionRepository.findActiveByUser).not.toHaveBeenCalled();
        },
    );

    it.each(['false', '', '0', 'no', 'TRUE', 'yes', '1'])(
        'SUBSCRIPTIONS_ENABLED=%j is still off: nothing is refused',
        async (value) => {
            process.env.SUBSCRIPTIONS_ENABLED = value;
            const { service } = seatsWith({ members: 5000, agents: 5000 });
            await expect(service.assertSeatAvailable('owner-1')).resolves.toBeUndefined();
        },
    );

    it('the count is still answered, so the installation can show it', async () => {
        const { service } = seatsWith({ members: 400, agents: 600 });
        await expect(service.countUsage('owner-1')).resolves.toEqual({ members: 400, agents: 600 });
    });

    it('creating agents far above 25 succeeds, one after another', async () => {
        const { service: seats } = seatsWith({ members: 400, agents: 600 });
        const { service, agents } = agentsServiceWith(seats);

        for (let index = 1; index <= 40; index += 1) {
            const agent = await service.create('member-9', {
                scope: AgentScope.TENANT,
                name: `Researcher ${index}`,
            });
            expect(agent.id).toBe(`agent-${index}`);
        }
        expect(agents.create).toHaveBeenCalledTimes(40);
    });
});

describe('cloud keeps its seats (SUBSCRIPTIONS_ENABLED=true): unchanged', () => {
    const saved = { ...process.env };

    beforeEach(() => {
        process.env.SUBSCRIPTIONS_ENABLED = 'true';
        delete process.env.E2E_BYPASS_SEAT_LIMITS;
    });

    afterEach(() => {
        process.env = { ...saved };
    });

    it('the same installation is refused the 26th seat', async () => {
        const { service } = seatsWith({ members: 25, agents: 0 });
        await expect(service.assertSeatAvailable('owner-1')).rejects.toBeInstanceOf(
            SeatLimitExceededError,
        );
    });

    it('and creating an agent writes nothing', async () => {
        const { service: seats } = seatsWith({ members: 400, agents: 600 });
        const { service, agents } = agentsServiceWith(seats);
        await expect(
            service.create('member-9', { scope: AgentScope.TENANT, name: 'Researcher' }),
        ).rejects.toBeInstanceOf(SeatLimitExceededError);
        expect(agents.create).not.toHaveBeenCalled();
    });
});
