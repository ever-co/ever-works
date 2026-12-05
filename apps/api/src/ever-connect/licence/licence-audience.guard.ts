import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import type { AuthenticatedUser } from '../../auth/types/auth.types';
import { LicenceSummaryService } from './licence-summary.service';

/**
 * Admits the owners and administrators of the installation only: a platform
 * administrator, the owner of a workspace, or a member whose role in one of
 * its Organizations is `admin` or `owner` (`LicenceSummaryService.isOwnerOrAdmin`).
 *
 * A regular member, a temporary (anonymous) account and a request with no
 * person behind it get `403`: a licence suggestion is never shown to them.
 * Composes after the global session guard, so `request.user` is set.
 */
@Injectable()
export class LicenceAudienceGuard implements CanActivate {
    constructor(private readonly licence: LicenceSummaryService) {}

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const request = context.switchToHttp().getRequest<{ user?: AuthenticatedUser }>();
        const auth = request.user;
        if (!auth?.userId || auth.isAnonymous === true) {
            throw new ForbiddenException('Owner or administrator access required');
        }
        if (!(await this.licence.isOwnerOrAdmin(auth.userId))) {
            throw new ForbiddenException('Owner or administrator access required');
        }
        return true;
    }
}
