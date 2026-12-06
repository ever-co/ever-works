import { Body, Controller, HttpCode, HttpStatus, Post, Request, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../../auth/decorators/public.decorator';
import { EverIdCallbackDto } from '../../auth/dto/ever-id.dto';
import { NoTokenInQueryGuard } from '../../auth/guards/no-token-in-query.guard';
import { IntegrationForbiddenGuard } from '../../auth/integration/integration-forbidden.guard';
import { trustedClientIp } from '../../config/trust-proxy';
import { DemoEverIdSignInService } from './demo-ever-id-sign-in.service';

/**
 * `POST /api/auth/demo/ever-id/authorize` and `/callback`: the demo's Ever ID sign-in for a
 * demo.ever.co visitor. Registered by `DemoModule` only when `DEMO` is on and
 * `DEMO_EVER_ID_ENABLED` is `true` (404 otherwise, as any unknown path). The web's
 * `/api/auth/demo/ever-id/start` and `/api/auth/ever-id/callback` routes are the only callers.
 *
 * No captcha here: the door checks the human before it creates a visitor, and admits a few
 * visitors per address an hour. A sandbox is made once per visitor, within the demo's cap
 * (`DEMO_MAX_ACTIVE_SANDBOXES`, `503 DEMO_FULL`).
 */
@ApiTags('auth')
@Controller('api/auth/demo/ever-id')
@UseGuards(NoTokenInQueryGuard)
@UseGuards(IntegrationForbiddenGuard)
export class DemoEverIdController {
    constructor(private readonly signIn: DemoEverIdSignInService) {}

    @Public()
    @Post('authorize')
    @HttpCode(HttpStatus.OK)
    @Throttle({ long: { limit: 20, ttl: 60_000 } })
    @ApiOperation({
        summary: 'Start a demo sign-in with a demo.ever.co visitor (through the demo door)',
    })
    @ApiResponse({ status: 200, description: '`{ authorizationUrl, transaction }`' })
    @ApiResponse({ status: 429, description: 'Rate limit exceeded' })
    authorize(): { authorizationUrl: string; transaction: string } {
        return this.signIn.start();
    }

    @Public()
    @Post('callback')
    @HttpCode(HttpStatus.OK)
    @Throttle({ long: { limit: 20, ttl: 60_000 } })
    @ApiOperation({
        summary: "Finish a demo sign-in: a session of the visitor's own demo sandbox",
    })
    @ApiResponse({ status: 200, description: '`{ access_token, user, expiresAt }`' })
    @ApiResponse({ status: 400, description: '`transaction_invalid`, `token_in_query`' })
    @ApiResponse({
        status: 401,
        description: '`transaction_invalid`: the code or token was refused',
    })
    @ApiResponse({
        status: 403,
        description:
            '`transaction_invalid`: not a demo.ever.co visitor; `account_disabled`: not a sandbox',
    })
    @ApiResponse({ status: 429, description: 'Rate limit exceeded' })
    @ApiResponse({ status: 503, description: '`provider_unavailable`, `DEMO_FULL`' })
    async callback(@Body() body: EverIdCallbackDto, @Request() req) {
        const userAgent = req.headers?.['user-agent'];
        return this.signIn.complete(body, {
            ipAddress: trustedClientIp(req),
            userAgent: typeof userAgent === 'string' ? userAgent : null,
        });
    }
}
