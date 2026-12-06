import { Controller, Get, Header, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { EverLicenceSummaryView } from '@ever-works/contracts';
import { CurrentUser } from '../../auth/decorators/user.decorator';
import type { AuthenticatedUser } from '../../auth/types/auth.types';
import { LicenceAudienceGuard } from './licence-audience.guard';
import { LicenceSummaryService } from './licence-summary.service';

/**
 * The licence and the members of a self-hosted installation:
 *
 *   GET /api/ever-connect/licence-summary   owners and administrators only
 *
 * Read-only, and a suggestion only: nothing in Ever Works refuses or holds
 * anything because of what it answers. It makes no request to Ever Platform
 * and answers the same way while `EVER_CONNECT_ENABLED` is off (the
 * installation then reads as not connected). On an installation operated by
 * Ever the state is `cloud` and the web app shows nothing. Never cached.
 */
@ApiTags('ever-connect')
@ApiBearerAuth('JWT-auth')
@Controller('api/ever-connect')
export class LicenceSummaryController {
    constructor(private readonly licence: LicenceSummaryService) {}

    @Get('licence-summary')
    @UseGuards(LicenceAudienceGuard)
    @Header('Cache-Control', 'no-store')
    @ApiOperation({
        summary:
            'Whether this installation is connected to Ever Platform, the licence it has, and its members next to the members the licence covers. A suggestion only: nothing is refused because of it.',
    })
    @ApiResponse({
        status: 403,
        description: 'Caller is not an owner or administrator of the installation',
    })
    async summary(@CurrentUser() auth: AuthenticatedUser): Promise<EverLicenceSummaryView> {
        return this.licence.summary(auth.userId);
    }
}
