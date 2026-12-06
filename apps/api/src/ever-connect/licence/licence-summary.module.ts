import { Module } from '@nestjs/common';
import { DatabaseModule } from '@ever-works/agent/database';
import { SubscriptionsModule as AgentSubscriptionsModule } from '@ever-works/agent/subscriptions';
import { everConnectModuleImports } from '../ever-connect.module';
import { LicenceAudienceGuard } from './licence-audience.guard';
import { LicenceSummaryController } from './licence-summary.controller';
import { LicenceSummaryService } from './licence-summary.service';

/**
 * The licence summary of a self-hosted installation
 * (`GET /api/ever-connect/licence-summary`).
 *
 * **Always loaded**, unlike the rest of this folder: an installation that never
 * turned Ever Connect on still shows its owners the optional "Connect to Ever
 * Platform" card and how many members it has. It has no timer, no listener and
 * no client, and makes no request. With `EVER_CONNECT_ENABLED=true` it also
 * reads the connection and the stored entitlement document through the Ever
 * Connect module's own services; without it those are absent and the
 * installation reads as not connected.
 */
@Module({
    imports: [DatabaseModule, AgentSubscriptionsModule, ...everConnectModuleImports()],
    controllers: [LicenceSummaryController],
    providers: [LicenceSummaryService, LicenceAudienceGuard],
})
export class LicenceSummaryModule {}
