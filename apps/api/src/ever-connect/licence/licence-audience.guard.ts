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
 * The one exception is an installation operated by Ever, where every signed-in
 * person gets the same constant `cloud` answer and no role is read.
 * Composes after the global session guard, so `request.user` is set.
 */
@Injectable()
export class LicenceAudienceGuard implements CanActivate {
    constructor(private readonly licence: LicenceSummaryService) {}

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const request = context.switchToHttp().getRequest<{ user?: AuthenticatedUser }>();
        const auth = request.user;
        // On an installation operated by Ever the answer is the same for everyone
        // (`state: 'cloud'`, nothing about the installation), so nobody's role is
        // looked up for it: the dashboard asks on every page.
        if (auth?.userId && this.licence.isEverOperated()) return true;
        if (!auth?.userId || auth.isAnonymous === true) {
            throw new ForbiddenException('Owner or administrator access required');
        }
        if (!(await this.licence.isOwnerOrAdmin(auth.userId))) {
            throw new ForbiddenException('Owner or administrator access required');
        }
        return true;
    }
}
