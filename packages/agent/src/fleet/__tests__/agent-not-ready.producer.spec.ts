import {
    normalizeNeedsALookItem,
    type FleetAgentReadinessEntry,
    type FleetNodeAgentReadinessView,
    type FleetNodeView,
} from '@ever-works/contracts';
import {
    AgentNotReadyProducer,
    agentNotReadyItems,
} from '../needs-a-look/producers/agent-not-ready.producer';

const NOW = new Date('2026-12-01T23:40:00.000Z');
const CONTEXT = { now: NOW };
const RECENT_BEAT = '2026-12-01T23:39:30.000Z';

function agent(overrides: Partial<FleetAgentReadinessEntry> = {}): FleetAgentReadinessEntry {
    return {
        provider: 'claude-code',
        installed: false,
        version: null,
        signedIn: null,
        authMethod: 'none',
        account: null,
        status: 'not_installed',
        reasonCode: null,
        reason: null,
        checkedAt: RECENT_BEAT,
        ...overrides,
    };
}

function readiness(
    agents: FleetAgentReadinessEntry[],
    anyReady: boolean | null = false,
): FleetNodeAgentReadinessView {
    return { at: RECENT_BEAT, checkedAt: RECENT_BEAT, agents, anyReady };
}

function node(overrides: Partial<FleetNodeView> & Record<string, unknown> = {}): FleetNodeView {
    return {
        id: 'n1',
        name: 'everserv1-vm',
        kind: 'node',
        status: 'online',
        platform: 'linux/x64',
        version: '0.2.13',
        capabilities: ['claude-code'],
        lastHeartbeatAt: RECENT_BEAT,
        createdAt: '2026-11-20T08:00:00.000Z',
        persisted: true,
        agentReadiness: readiness([agent(), agent({ provider: 'codex' })]),
        ...overrides,
    } as FleetNodeView;
}

describe('agent-not-ready producer', () => {
    it('raises one warn item when neither Agent CLI is installed', () => {
        const items = agentNotReadyItems([node()], CONTEXT);
        expect(items).toEqual([
            {
                id: 'agent-not-ready:n1',
                nodeId: 'n1',
                severity: 'warn',
                kind: 'agent-not-ready',
                title: "everserv1-vm can't run Agents: Claude Code and Codex are not installed",
                detail: 'Install an Agent CLI on this computer; until then it takes no Agent tasks.',
                action: { label: 'Open', route: '/fleet/computers/n1?tab=overview' },
                since: '2026-11-20T08:00:00.000Z',
            },
        ]);
        expect(normalizeNeedsALookItem(items[0])).toEqual(items[0]);
    });

    it('stays quiet when one Agent is ready', () => {
        const ready = node({
            agentReadiness: readiness(
                [
                    agent(),
                    agent({
                        provider: 'codex',
                        installed: true,
                        status: 'ready',
                        signedIn: true,
                        authMethod: 'subscription',
                    }),
                ],
                true,
            ),
        });
        expect(agentNotReadyItems([ready], CONTEXT)).toEqual([]);
    });

    it('stays quiet when the node does not report readiness, or could not tell', () => {
        expect(agentNotReadyItems([node({ agentReadiness: null })], CONTEXT)).toEqual([]);
        expect(agentNotReadyItems([node({ agentReadiness: undefined })], CONTEXT)).toEqual([]);
        const unknown = node({
            agentReadiness: readiness([agent({ status: 'unknown', installed: null })], null),
        });
        expect(agentNotReadyItems([unknown], CONTEXT)).toEqual([]);
    });

    it('stays quiet for a local-AI node with no Agent CLI installed', () => {
        const gpu = node({ capabilities: ['local-ai', 'local-ai-completions'] });
        expect(agentNotReadyItems([gpu], CONTEXT)).toEqual([]);
    });

    it('still flags a local-AI node whose installed CLI is signed out', () => {
        const gpu = node({
            capabilities: ['local-ai-completions'],
            agentReadiness: readiness([
                agent({
                    installed: true,
                    status: 'not_signed_in',
                    reasonCode: 'status_signed_out',
                }),
            ]),
        });
        expect(agentNotReadyItems([gpu], CONTEXT)).toHaveLength(1);
    });

    it('says "signed out" for an expired session, and keeps since stable from the proving run', () => {
        const expired = node({
            agentReadiness: readiness([
                agent({
                    installed: true,
                    version: '2.1.319',
                    signedIn: false,
                    status: 'not_signed_in',
                    reasonCode: 'session_expired',
                    lastFailureAt: '2026-11-28T10:00:00.000Z',
                    lastFailureCode: 'session_expired',
                }),
            ]),
        });
        const [item] = agentNotReadyItems([expired], CONTEXT);
        expect(item?.title).toBe(
            "everserv1-vm can't run Agents: Claude Code is signed out (session expired)",
        );
        expect(item?.detail).toContain('Sign an Agent CLI in again');
        expect(item?.since).toBe('2026-11-28T10:00:00.000Z');

        // A later heartbeat re-stamps the report; the item does not move (FR-17).
        const later = node({
            lastHeartbeatAt: '2026-12-01T23:45:00.000Z',
            agentReadiness: {
                ...expired.agentReadiness!,
                at: '2026-12-01T23:45:00.000Z',
                checkedAt: '2026-12-01T23:44:50.000Z',
            },
        });
        expect(
            agentNotReadyItems([later], { now: new Date('2026-12-01T23:46:00.000Z') })[0]?.since,
        ).toBe(item?.since);
    });

    it('stays quiet for a local-AI node whose only installed CLI is one the node cannot run', () => {
        const gpu = node({
            capabilities: ['local-ai', 'local-ai-completions'],
            agentReadiness: readiness([
                agent(),
                agent({ provider: 'codex' }),
                agent({
                    provider: 'opencode',
                    installed: true,
                    status: 'unsupported',
                    reasonCode: 'no_executor',
                }),
            ]),
        });
        expect(agentNotReadyItems([gpu], CONTEXT)).toEqual([]);
    });

    it('leaves a usage limit to node-throttled, but still names it beside another cause', () => {
        const limit = agent({
            installed: true,
            signedIn: true,
            status: 'limit_reached',
            reasonCode: 'usage_limit',
            limitWindow: 'weekly',
            limitResetsAt: '2026-12-03T00:00:00.000Z',
        });
        expect(agentNotReadyItems([node({ agentReadiness: readiness([limit]) })], CONTEXT)).toEqual(
            [],
        );
        const [item] = agentNotReadyItems(
            [node({ agentReadiness: readiness([limit, agent({ provider: 'codex' })]) })],
            CONTEXT,
        );
        expect(item?.title).toBe(
            "everserv1-vm can't run Agents: Codex is not installed; Claude Code has reached its usage limit",
        );
        expect(item?.detail).not.toContain('Sign');
    });

    it('says an old CLI is too old, and gives no sign-in advice for it', () => {
        const old = node({
            agentReadiness: readiness([
                agent({ installed: true, status: 'unsupported', reasonCode: 'cli_too_old' }),
            ]),
        });
        const [item] = agentNotReadyItems([old], CONTEXT);
        expect(item?.title).toBe(
            "everserv1-vm can't run Agents: Claude Code is too old for this node",
        );
        expect(item?.detail).not.toContain('Sign');
    });

    it('names each cause once, mixing not installed and signed out', () => {
        const mixed = node({
            agentReadiness: readiness([
                agent({
                    installed: true,
                    status: 'not_signed_in',
                    reasonCode: 'status_signed_out',
                }),
                agent({ provider: 'codex' }),
            ]),
        });
        expect(agentNotReadyItems([mixed], CONTEXT)[0]?.title).toBe(
            "everserv1-vm can't run Agents: Codex is not installed; Claude Code is signed out",
        );
    });

    it('never puts CLI text or an account email in the item', () => {
        const leaky = node({
            agentReadiness: readiness([
                agent({
                    installed: true,
                    status: 'not_signed_in',
                    reasonCode: 'session_expired',
                    account: 'someone@example.com (Acme, max)',
                    reason: 'Failed to authenticate: OAuth token revoked',
                }),
            ]),
        });
        const [item] = agentNotReadyItems([leaky], CONTEXT);
        const text = JSON.stringify(item);
        expect(text).not.toContain('someone@example.com');
        expect(text).not.toContain('Acme');
        expect(text).not.toContain('OAuth');
        expect(text).not.toContain('Failed to authenticate');
    });

    it('skips offline, enrolling and cluster rows', () => {
        expect(agentNotReadyItems([node({ status: 'offline' })], CONTEXT)).toEqual([]);
        expect(
            agentNotReadyItems([node({ lastHeartbeatAt: '2026-12-01T22:00:00.000Z' })], CONTEXT),
        ).toEqual([]);
        expect(agentNotReadyItems([node({ status: 'enrolling' })], CONTEXT)).toEqual([]);
        expect(agentNotReadyItems([node({ kind: 'k8s', persisted: false })], CONTEXT)).toEqual([]);
    });

    it('the injectable producer delegates to the pure function', () => {
        const producer = new AgentNotReadyProducer();
        expect(producer.id).toBe('fl-03.agent-not-ready');
        expect(producer.produce([node()], { userId: 'u1', now: NOW })).toEqual(
            agentNotReadyItems([node()], CONTEXT),
        );
    });
});
