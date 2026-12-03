import {
    Body,
    Controller,
    ForbiddenException,
    HttpCode,
    HttpStatus,
    Logger,
    NotFoundException,
    Post,
    Request,
    ServiceUnavailableException,
    UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { ActivityLogService } from '@ever-works/agent/activity-log';
import { ActivityActionType, ActivityStatus } from '@ever-works/agent/entities';
import { trustedClientIp } from '../../config/trust-proxy';
import { IntegrationForbiddenGuard } from '../integration/integration-forbidden.guard';
import {
    isAiRelayedRequest,
    requireHumanSession,
    type MachinePrincipalRequest,
} from '../machine-principal';
import type { AuthenticatedUser } from '../types/auth.types';
import { CreateRelayTokenDto } from './relay-token.dto';
import { RelayTokenService } from './relay-token.service';
import { RelayTokenExchangeEnabledGuard } from './relay-token-enabled.guard';

/** What the handler reads of the request: the authenticated user, headers and the caller's address. */
type RelayTokenRequest = MachinePrincipalRequest & {
    user: AuthenticatedUser;
    ip?: string;
    socket?: { remoteAddress?: string } | null;
};

/**
 * AI-relay credential, slice (a): `POST /api/auth/relay-token` exchanges a person's interactive
 * session for a short-lived token the hosted MCP server or the in-app assistant can use instead
 * of the session itself (design note: `docs/specs/security/ai-relay-credential-design.md`).
 *
 * Off unless `AI_RELAY_TOKEN_EXCHANGE_ENABLED=true`, and then it answers 404 as if the route did
 * not exist. (The global `AuthSessionGuard` runs before any controller code, so a caller with no
 * credential at all still gets its usual 401 first, as on every other route.)
 */
@ApiTags('Auth')
@ApiBearerAuth()
@Controller('api/auth/relay-token')
// The switch first, so while off every request (bad body, integration key) gets the same 404.
// An integration key can never call an account route (defence in depth: the handler also refuses it).
@UseGuards(RelayTokenExchangeEnabledGuard, IntegrationForbiddenGuard)
export class RelayTokenController {
    private readonly logger = new Logger(RelayTokenController.name);

    constructor(
        private readonly relayTokens: RelayTokenService,
        private readonly activityLog: ActivityLogService,
    ) {}

    @Post()
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Exchange the caller’s own session for a short-lived AI-relay token',
        description:
            'Returns a token bound to the caller and to one relay name (`mcp` or `assistant`), valid for a few minutes. ' +
            'A request carrying it is classified as an AI acting for the person, never as the person: it cannot ' +
            'answer a parked owner question, approve, reject or resolve anything. Only a person’s own session may ' +
            'ask. Answers 404 unless the operator enabled the exchange.',
    })
    @ApiResponse({ status: 200, description: 'The relay token, its relay name and its expiry' })
    @ApiResponse({
        status: 403,
        description:
            'Not a person’s own session (API key, fleet-run token, relay token, or a request an AI relay made)',
    })
    @ApiResponse({ status: 404, description: 'The exchange is not enabled on this server' })
    @ApiResponse({
        status: 503,
        description: 'No signing secret is configured, or the audit row could not be written',
    })
    async exchange(@Request() req: RelayTokenRequest, @Body() dto: CreateRelayTokenDto) {
        if (!this.relayTokens.isEnabled()) {
            throw new NotFoundException('Cannot POST /api/auth/relay-token');
        }

        const auth = req.user;
        // A fleet-run token, a personal API key, an integration key and an already-issued relay
        // token all carry an `authMethod` other than `'session'`.
        requireHumanSession(auth, 'mint a relay token');
        // A session request an AI relay itself made (the header marker) may not mint a credential
        // either: that would let one relay obtain another's, or a longer-lived copy of its own.
        if (isAiRelayedRequest(req)) {
            throw new ForbiddenException(
                'A request made by an AI relay cannot mint a relay token; a person does that in their own session.',
            );
        }

        const issued = this.relayTokens.issue(auth.userId, dto.relay);

        // The audit row is part of the feature: what an assistant or MCP client did must be
        // attributable. A token that could not be recorded is not handed out.
        try {
            await this.activityLog.log({
                userId: auth.userId,
                actionType: ActivityActionType.RELAY_TOKEN_ISSUED,
                action: 'auth.relay_token.issued',
                status: ActivityStatus.COMPLETED,
                summary: `Relay token issued for the ${
                    issued.relay === 'mcp' ? 'MCP server' : 'in-app assistant'
                }`,
                details: {
                    relay: issued.relay,
                    expiresAt: new Date(issued.expiresAt).toISOString(),
                    ttlSeconds: issued.expiresInSeconds,
                    tokenId: issued.tokenId,
                },
                ipAddress: trustedClientIp(req) ?? undefined,
                userAgent:
                    typeof req.headers?.['user-agent'] === 'string'
                        ? (req.headers['user-agent'] as string)
                        : undefined,
            });
        } catch (error) {
            this.logger.error(
                `Could not record a relay token exchange for user ${auth.userId}: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
            throw new ServiceUnavailableException(
                'The relay token could not be recorded in the activity log, so none was issued. Try again.',
            );
        }

        return {
            token: issued.token,
            tokenType: 'Bearer',
            relay: issued.relay,
            expiresAt: new Date(issued.expiresAt).toISOString(),
            expiresIn: issued.expiresInSeconds,
        };
    }
}
