import { AppDeployRequestModule } from '@ever-works/agent/app-runtime';
import { Module, forwardRef } from '@nestjs/common';
import { FacadesModule } from '@ever-works/agent/facades';
import { DatabaseModule } from '@ever-works/agent/database';
import { WebsiteGeneratorModule } from '@ever-works/agent/generators';
import { WorkModule } from '@ever-works/agent/services';
import { AuthModule } from '../../auth/auth.module';
import { ActivityLogModule } from '@ever-works/agent/activity-log';
import { DistributedTaskLockService } from '@ever-works/agent/cache';
import {
    EverWorksDnsService,
    EverWorksK8sDeployProvider,
    SubdomainAllocator,
    EverWorksDbProvisionService,
} from '@ever-works/agent/ever-works-providers';
import { DeployController } from './deploy.controller';
import { DeployService } from './deploy.service';
import { DeploymentVerifierService } from './tasks/deployment-verifier.service';
import { WorkDeploymentOrphanReportCronService } from './tasks/work-deployment-orphan-report-cron.service';
import { ManagedSubdomainService } from './managed-subdomain.service';
import { SiteGitTokenController } from './site-git-token.controller';
import { SiteGitTokenService } from './site-git-token.service';
import { SiteRebuildService } from './site-rebuild.service';
import { SiteImageWaitService } from './site-image-wait.service';
import { ReadPackagesTokenScopeModule } from '../oauth/read-packages-token-scope.module';

@Module({
    imports: [
        FacadesModule,
        // APW-06 §2.2 — `AppDeployRequestService`, so `DeployService.deploy()`
        // can route a Work of kind `app` to the App path. Same module instance
        // `WorksModule` imports (Nest caches a static module per class), so the
        // route, the batch and the scheduler share one deploy lock.
        AppDeployRequestModule,
        DatabaseModule,
        WebsiteGeneratorModule,
        WorkModule,
        ActivityLogModule,
        // Skips a stored read-packages token GitHub reports broader than
        // read:packages (`DeployService.usableReadPackagesToken`).
        ReadPackagesTokenScopeModule,
        forwardRef(() => AuthModule),
    ],
    controllers: [DeployController, SiteGitTokenController],
    providers: [
        DeployService,
        // Per-site, one-repo git tokens for deployed directory sites (the
        // broker behind `POST /api/sites/:workId/git-token`).
        SiteGitTokenService,
        DeploymentVerifierService,
        // Redeploys a live site that builds from its data repository when the
        // data changes (a generation, a merged data pull request).
        SiteRebuildService,
        // A managed (digest-pinned) site after a data change: waits for the
        // in-cluster image rebuild with that data, then redeploys it.
        SiteImageWaitService,
        // The daily REPORT of website deployments no Work accounts for (what a
        // skipped or failed Work-delete teardown left running). Logs only;
        // one replica per day under the task lock.
        WorkDeploymentOrphanReportCronService,
        DistributedTaskLockService,
        EverWorksDnsService,
        // Task 10 / Path A — dedicated managed-deploy provider, registered so
        // it is part of the deploy module's DI graph (it was registered
        // nowhere). The facade resolves `deployProvider === 'ever-works'`
        // credentials through it (reading `EVER_WORKS_DEPLOY_*`).
        EverWorksK8sDeployProvider,
        SubdomainAllocator,
        ManagedSubdomainService,
        EverWorksDbProvisionService,
    ],
    exports: [DeployService, DeploymentVerifierService, ManagedSubdomainService],
})
export class DeployModule {}
