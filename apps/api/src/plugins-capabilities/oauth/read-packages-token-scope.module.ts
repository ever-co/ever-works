import { Module } from '@nestjs/common';
import { ReadPackagesTokenScopeService } from './read-packages-token-scope.service';

/**
 * One {@link ReadPackagesTokenScopeService} for the API: the GitHub plugin
 * settings (`OAuthModule`), the plugin settings writes (`PluginsModule`) and
 * the deploys (`DeployModule`) share its cache.
 */
@Module({
    providers: [ReadPackagesTokenScopeService],
    exports: [ReadPackagesTokenScopeService],
})
export class ReadPackagesTokenScopeModule {}
