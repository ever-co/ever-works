import {
    BadRequestException,
    Body,
    Controller,
    HttpCode,
    HttpStatus,
    Logger,
    Param,
    ParseUUIDPipe,
    Post,
    Req,
    UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiProperty, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { containsSecret } from '@ever-works/contracts';
import { WorkOwnershipService } from '@ever-works/agent/services';
import { ActivityLogService } from '@ever-works/agent/activity-log';
import { ActivityActionType, ActivityStatus } from '@ever-works/agent/entities';
import { AuthSessionGuard, CurrentUser } from '../auth';
import type { AuthenticatedUser } from '../auth/types/auth.types';
import {
    refuseMachinePrincipalAction,
    type MachinePrincipalRequest,
} from '../auth/machine-principal';
import {
    WORK_PAUSE_REASON_MAX,
    WorkPauseService,
    type WorkPauseResult,
} from './work-pause.service';

export class PauseWorkDto {
    /**
     * Why this Work is paused, in the owner's own words. Shown on the Work's
     * header. Secret-scanned on write: it is stored and rendered as plain text.
     */
    @ApiProperty({ required: false, maxLength: WORK_PAUSE_REASON_MAX })
    @IsOptional()
    @IsString()
    @MaxLength(WORK_PAUSE_REASON_MAX)
    reason?: string;
}

/**
 * Work pause — `POST /api/works/:id/pause` and `POST /api/works/:id/resume`.
 *
 * Pause lets what is running finish and starts nothing new for the Work until
 * a person resumes it. Editors and above may do either (the same bar as every
 * other Work setting); a fleet run may pause but never resume, because resuming
 * releases held runs and a fleet run never starts autonomous work.
 */
@ApiTags('Works')
@ApiBearerAuth('JWT-auth')
@Controller('api')
@UseGuards(AuthSessionGuard)
export class WorkPauseController {
    private readonly logger = new Logger(WorkPauseController.name);

    constructor(
        private readonly pauses: WorkPauseService,
        private readonly ownership: WorkOwnershipService,
        private readonly activityLog: ActivityLogService,
    ) {}

    @Post('works/:id/pause')
    @HttpCode(HttpStatus.OK)
    @Throttle({ long: { limit: 60, ttl: 60_000 } })
    @ApiOperation({
        summary:
            'Pause a Work: what is running finishes, nothing new starts (scheduled updates, syncs, validation, ' +
            'comparisons, community PRs, template updates, agent runs for its Tasks) until it is resumed.',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    async pause(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id', ParseUUIDPipe) id: string,
        @Body() body?: PauseWorkDto,
    ): Promise<WorkPauseResult> {
        await this.ownership.ensureCanEdit(id, auth.userId);
        const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
        if (reason && containsSecret(reason)) {
            // The value is never echoed back; nothing was stored.
            throw new BadRequestException(
                'That looks like a secret. Remove it from the pause note and try again.',
            );
        }
        const result = await this.pauses.pause(id, auth.userId, reason || null);
        if (result.changed) {
            this.log(auth.userId, id, 'work.paused', 'Paused the Work', {
                hasReason: Boolean(reason),
            });
        }
        return result;
    }

    @Post('works/:id/resume')
    @HttpCode(HttpStatus.OK)
    @Throttle({ long: { limit: 60, ttl: 60_000 } })
    @ApiOperation({
        summary:
            'Resume a paused Work: its schedules and syncs start again and runs held while it was paused are released.',
    })
    @ApiParam({ name: 'id', description: 'Work ID' })
    async resume(
        @CurrentUser() auth: AuthenticatedUser,
        @Param('id', ParseUUIDPipe) id: string,
        @Req() req?: MachinePrincipalRequest,
    ): Promise<WorkPauseResult> {
        refuseMachinePrincipalAction(
            auth,
            req,
            'resume a Work',
            'resuming releases held runs; a person resumes it in the app.',
            ['fleet-run'],
        );
        await this.ownership.ensureCanEdit(id, auth.userId);
        const result = await this.pauses.resume(id, auth.userId);
        if (result.changed) {
            this.log(auth.userId, id, 'work.resumed', 'Resumed the Work', {
                releasedCount: result.releasedCount ?? 0,
            });
        }
        return result;
    }

    private log(
        userId: string,
        workId: string,
        action: string,
        summary: string,
        details: Record<string, unknown>,
    ) {
        this.activityLog
            .log({
                userId,
                workId,
                actionType: ActivityActionType.WORK_UPDATED,
                action,
                status: ActivityStatus.COMPLETED,
                summary,
                details,
            })
            .catch((err: unknown) => {
                // The change itself stands; a missing audit row is worth a warning.
                this.logger.warn(`Activity log for ${action} on Work ${workId} failed: ${err}`);
            });
    }
}
