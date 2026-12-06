import { CanActivate, Injectable, NotFoundException } from '@nestjs/common';
import { RelayTokenService } from './relay-token.service';

/**
 * AI-relay credential, slice (a) — while the exchange is off, `POST /api/auth/relay-token`
 * answers 404 whatever the request carries.
 *
 * A guard runs before the body is validated and before the route's other guards, so a
 * malformed body (400) or an integration key (422) learns exactly what a well-formed session
 * request does: that the route is not here. Same posture as `EverIdEnabledGuard`. (The global
 * `AuthSessionGuard` still runs first, so a caller with no credential at all gets its 401.)
 */
@Injectable()
export class RelayTokenExchangeEnabledGuard implements CanActivate {
    constructor(private readonly relayTokens: RelayTokenService) {}

    canActivate(): boolean {
        if (!this.relayTokens.isEnabled()) {
            throw new NotFoundException('Cannot POST /api/auth/relay-token');
        }
        return true;
    }
}
