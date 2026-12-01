import { Injectable } from '@nestjs/common';
import {
    FLEET_LOCAL_AI_COMPLETIONS_CAPABILITY,
    type FleetAgentReadinessEntry,
    type FleetNodeView,
    type NeedsALookItem,
} from '@ever-works/contracts';
import type { NeedsALookContext, NeedsALookProducer } from '../needs-a-look.producer';
import {
    cliDisplayName,
    computerRoute,
    firstInstant,
    isOfflineNow,
    reportingNodes,
} from './health-producer.shared';

/** "Claude Code", "Claude Code and Codex", "A, B and C". */
function joinNames(names: readonly string[]): string {
    if (names.length <= 1) return names[0] ?? '';
    return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** One clause per cause, e.g. `Codex is signed out (session expired)`. Names only — never the CLI's own text. */
function clause(names: readonly string[], singular: string, plural: string): string {
    return `${joinNames(names)} ${names.length > 1 ? plural : singular}`;
}

/**
 * The sentence for the per-agent rows. The wording comes from the row's
 * `status` and `reasonCode` (closed sets), never from the row's `reason`, the
 * account label or anything else the node sent, so no line of CLI output and
 * no account email can reach the feed.
 */
function agentNotReadyTitle(nodeName: string, agents: readonly FleetAgentReadinessEntry[]): string {
    const notInstalled: string[] = [];
    const expired: string[] = [];
    const signedOut: string[] = [];
    const denied: string[] = [];
    const limited: string[] = [];
    const unsupported: string[] = [];
    for (const agent of agents) {
        const name = cliDisplayName(agent.provider);
        switch (agent.status) {
            case 'not_installed':
                notInstalled.push(name);
                break;
            case 'not_signed_in':
                (agent.reasonCode === 'session_expired' ? expired : signedOut).push(name);
                break;
            case 'access_denied':
                denied.push(name);
                break;
            case 'limit_reached':
                limited.push(name);
                break;
            case 'unsupported':
                unsupported.push(name);
                break;
            default:
                break;
        }
    }
    const clauses: string[] = [];
    if (notInstalled.length) clauses.push(clause(notInstalled, 'is not installed', 'are not installed'));
    if (expired.length) clauses.push(clause(expired, 'is signed out (session expired)', 'are signed out (session expired)'));
    if (signedOut.length) clauses.push(clause(signedOut, 'is signed out', 'are signed out'));
    if (denied.length) clauses.push(clause(denied, 'has no access (access denied)', 'have no access (access denied)'));
    if (limited.length) clauses.push(clause(limited, 'has reached its usage limit', 'have reached their usage limit'));
    if (unsupported.length) clauses.push(clause(unsupported, 'is not supported by this node version', 'are not supported by this node version'));
    if (clauses.length === 0) clauses.push('no Agent CLI is installed');
    return `${nodeName} can't run Agents: ${clauses.join('; ')}`;
}

/**
 * `agent-not-ready` — one `warn` item for an online computer whose own Agent
 * report says it cannot run any Agent: every CLI it knows is not installed,
 * signed out, refused, out of quota or unsupported (`agentReadiness.anyReady`
 * is `false`). Such a computer reads `online` and takes no Agent task, and
 * without this item nothing on the hub says why.
 *
 * Stays quiet when:
 *   - `agentReadiness` is null or absent — an older node does not report it,
 *     and "unknown" is not "not ready" (`anyReady: null` is the same answer);
 *   - the computer serves local AI completions (capability
 *     `local-ai-completions`) and has no Agent CLI installed. That is a
 *     by-design GPU provider node: it answers completion jobs and was never
 *     meant to run an Agent, so flagging it would be a false alarm on every
 *     such machine. A local-AI node that DOES have a CLI installed (and
 *     signed out, say) is still flagged: its CLI is broken, not absent;
 *   - the computer reads offline (by status or by silence): its last report
 *     may be hours old (FR-30).
 *
 * `since` must not change from one heartbeat to the next (FR-17), and neither
 * `agentReadiness.at` (stamped on every accepted beat) nor a row's
 * `checkedAt` (the last probe) holds still. The one instant that does is the
 * run failure that proved a sign-in verdict (`lastFailureAt`, kept while its
 * code is still the row's reason), so the earliest such instant is used. A
 * missing CLI has no such instant, so the computer's own enrolment time
 * stands in: it is fixed, and the platform keeps no record of when the CLI
 * went missing. The report's receipt time is the last resort, only for a row
 * with no enrolment time.
 */
export function agentNotReadyItems(
    nodes: readonly FleetNodeView[],
    context: Pick<NeedsALookContext, 'now'>,
): NeedsALookItem[] {
    const items: NeedsALookItem[] = [];
    for (const node of reportingNodes(nodes)) {
        const readiness = node.agentReadiness;
        if (!readiness || readiness.anyReady !== false) continue;
        if (isOfflineNow(node, context.now)) continue;
        const agents = Array.isArray(readiness.agents) ? readiness.agents : [];
        const servesLocalAi = (node.capabilities ?? []).includes(
            FLEET_LOCAL_AI_COMPLETIONS_CAPABILITY,
        );
        if (servesLocalAi && !agents.some((agent) => agent.installed === true)) continue;

        const unready = agents.filter((agent) => agent.status !== 'ready');
        const proven = unready
            .filter((agent) => agent.lastFailureCode && agent.lastFailureCode === agent.reasonCode)
            .map((agent) => agent.lastFailureAt)
            .filter((at): at is string => typeof at === 'string' && Number.isFinite(Date.parse(at)))
            .sort((a, b) => Date.parse(a) - Date.parse(b));
        const onlyInstall = unready.every((agent) => agent.status === 'not_installed');
        items.push({
            id: `agent-not-ready:${node.id}`,
            nodeId: node.id,
            severity: 'warn',
            kind: 'agent-not-ready',
            title: agentNotReadyTitle(node.name || node.id, unready),
            detail: onlyInstall
                ? 'Install an Agent CLI on this computer; until then it takes no Agent tasks.'
                : 'Sign an Agent CLI in again, or install one, on this computer; until then it takes no Agent tasks.',
            action: { label: 'Open', route: computerRoute(node.id) },
            since: firstInstant(context.now, proven[0], node.createdAt, readiness.at),
        });
    }
    return items;
}

@Injectable()
export class AgentNotReadyProducer implements NeedsALookProducer {
    readonly id = 'fl-03.agent-not-ready';
    produce(nodes: readonly FleetNodeView[], context: NeedsALookContext): NeedsALookItem[] {
        return agentNotReadyItems(nodes, context);
    }
}
