jest.mock('@ever-works/agent/services', () => ({
    OrganizationInvitationService: class OrganizationInvitationService {
        static normaliseEmail(email: string): string {
            return email.trim().toLowerCase();
        }
    },
}));
jest.mock('@ever-works/agent/database', () => ({
    OrganizationMemberRepository: class OrganizationMemberRepository {},
    OrganizationRepository: class OrganizationRepository {},
    TenantRepository: class TenantRepository {},
    UserRepository: class UserRepository {},
}));
jest.mock('@ever-works/agent/entities', () => ({}));
jest.mock('../../scope/tenant-bootstrap.service', () => ({
    TenantBootstrapService: class TenantBootstrapService {},
}));
jest.mock('../../mail/mail.service', () => ({ MailService: class MailService {} }));
jest.mock('../../config/constants', () => ({
    config: { webAppUrl: () => 'https://app.test' },
}));
jest.mock('../organization-membership.service', () => ({
    OrganizationMembershipService: class OrganizationMembershipService {},
}));

// The seat guard itself, not a double: the agent package's own file (this
// app has no `subscriptions/billing`, so the alias resolves there).
import { SeatLimitExceededError, SeatsService } from '@src/subscriptions/billing/seats.service';
import { OrganizationInvitationFlowService } from '../organization-invitation-flow.service';

/**
 * A self-hosted installation is never refused a member.
 *
 * Inviting a person, accepting an invitation and a membership Ever Platform
 * sends all ask the seat guard first. With subscriptions off (the default of
 * every self-hosted installation) the guard must admit them all, however far
 * above 25 members the workspace already is. The installation only suggests a
 * licence (the licence summary and the members notice); it holds nobody back.
 *
 * The REAL `SeatsService` is bound as the guard, over a plan with 25 seats
 * included: the row Ever Works cloud refuses on. The last test turns
 * subscriptions on to show the same workspace IS refused there, so this spec
 * would fail if the guard stopped being consulted.
 */
const TENANT = 'ten-1';
const OWNER = 'owner-1';
const ORG = { id: 'org-1', tenantId: TENANT, slug: 'acme', displayName: 'Acme' };
const PLAN_WITH_25_SEATS = {
    code: 'standard',
    displayName: 'Pro',
    hosting: 'cloud',
    seatsIncluded: 25,
    seatMonthlyPrice: '5',
};

function build(usage: { members: number; agents: number }) {
    const people = new Map<string, { id: string; email: string; tenantId: string | null }>([
        [OWNER, { id: OWNER, email: 'owner@acme.test', tenantId: TENANT }],
    ]);
    const roster: Array<{ organizationId: string; userId: string; role: string }> = [];
    const issued: Array<{ id: string; email: string }> = [];

    const userRepository = {
        findById: jest.fn(async (id: string) => people.get(id) ?? null),
        findByEmail: jest.fn(
            async (email: string) => [...people.values()].find((p) => p.email === email) ?? null,
        ),
    };
    const tenants = {
        findById: jest.fn(async () => ({ id: TENANT, ownerUserId: OWNER })),
    };
    const seats = new SeatsService(
        { isConfigured: () => true } as never,
        {
            findActiveByUser: jest.fn(async () => ({
                id: 'sub-row-1',
                planCode: 'standard',
                status: 'active',
                providerSubscriptionId: 'sub_stripe',
                seats: 0,
                plan: PLAN_WITH_25_SEATS,
            })),
        } as never,
        { findByCode: jest.fn(async () => PLAN_WITH_25_SEATS) } as never,
        { countDistinctUsersForTenant: jest.fn(async () => usage.members) } as never,
        {
            countActiveForTenant: jest.fn(async () => usage.agents),
            countActiveForUser: jest.fn(async () => usage.agents),
        } as never,
        userRepository as never,
        tenants as never,
    );
    const invitations = {
        issue: jest.fn(async (input: { email: string }) => {
            const invitation = {
                id: `inv-${issued.length + 1}`,
                organizationId: ORG.id,
                tenantId: TENANT,
                invitedById: OWNER,
                email: input.email.trim().toLowerCase(),
                tokenExpiresAt: new Date('2027-01-01T00:00:00Z'),
            };
            issued.push(invitation);
            return { invitation, token: `token-${invitation.id}` };
        }),
        findConsumable: jest.fn(async (token: string) => {
            const invitation = issued.find((i) => `token-${i.id}` === token);
            if (!invitation) throw new Error('invitation_not_found');
            return invitation;
        }),
        tryAccept: jest.fn(async () => true),
        findById: jest.fn(async (id: string) => issued.find((i) => i.id === id) ?? null),
    };
    const members = {
        findByOrgAndUser: jest.fn(
            async (organizationId: string, userId: string) =>
                roster.find((r) => r.organizationId === organizationId && r.userId === userId) ??
                null,
        ),
        create: jest.fn(async (row: { organizationId: string; userId: string; role: string }) => {
            roster.push(row);
            return { id: `m-${roster.length}`, ...row };
        }),
        updateRole: jest.fn(),
    };
    const tenantBootstrap = {
        joinTenant: jest.fn(async (userId: string, tenantId: string) => {
            const person = people.get(userId);
            if (!person) throw new Error('no user');
            person.tenantId = tenantId;
            return 'joined';
        }),
    };
    const service = new OrganizationInvitationFlowService(
        invitations as never,
        members as never,
        { findById: jest.fn(async () => ORG) } as never,
        userRepository as never,
        tenants as never,
        tenantBootstrap as never,
        { ensureMember: jest.fn(async () => ORG) } as never,
        { sendOrganizationInvitation: jest.fn(async () => undefined) } as never,
        seats as never,
    );
    return { service, people, roster, issued, invitations, tenantBootstrap };
}

describe('self-hosted: inviting and joining are never refused for seats', () => {
    const saved = { ...process.env };

    beforeEach(() => {
        // The self-hosted default: the variable is not set at all.
        delete process.env.SUBSCRIPTIONS_ENABLED;
        delete process.env.E2E_BYPASS_SEAT_LIMITS;
    });

    afterEach(() => {
        process.env = { ...saved };
    });

    it.each([
        { members: 26, agents: 0 },
        { members: 400, agents: 600 },
        { members: 5000, agents: 5000 },
    ])(
        'with $members people and $agents agents: invite, accept and join all succeed',
        async (usage) => {
            const { service, people, roster, issued, tenantBootstrap } = build(usage);

            // Forty more people are invited and each accepts.
            for (let index = 1; index <= 40; index += 1) {
                const email = `person-${index}@acme.test`;
                const invitation = await service.invite(ORG.id, OWNER, email);
                expect(invitation.token).toBe(`token-inv-${index}`);

                const id = `person-${index}`;
                people.set(id, { id, email, tenantId: null });
                await expect(service.accept(invitation.token, id)).resolves.toMatchObject({
                    organizationId: ORG.id,
                    joined: true,
                });
            }
            expect(issued).toHaveLength(40);
            expect(roster).toHaveLength(40);
            expect(tenantBootstrap.joinTenant).toHaveBeenCalledTimes(40);

            // A membership Ever Platform sends for a linked Organization joins too.
            people.set('ada', { id: 'ada', email: 'ada@acme.test', tenantId: null });
            await expect(service.addMemberForPlatform(ORG.id, 'ada', 'member')).resolves.toBe(
                'added',
            );
            expect(roster).toHaveLength(41);
        },
    );

    it('on cloud (SUBSCRIPTIONS_ENABLED=true) the same workspace is refused: the guard is consulted', async () => {
        process.env.SUBSCRIPTIONS_ENABLED = 'true';
        const { service, people, issued, roster } = build({ members: 400, agents: 600 });

        await expect(service.invite(ORG.id, OWNER, 'late@acme.test')).rejects.toBeInstanceOf(
            SeatLimitExceededError,
        );
        expect(issued).toHaveLength(0);

        people.set('ada', { id: 'ada', email: 'ada@acme.test', tenantId: null });
        await expect(service.addMemberForPlatform(ORG.id, 'ada', 'member')).resolves.toBe(
            'no_seat',
        );
        expect(roster).toHaveLength(0);
    });
});
