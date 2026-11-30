import { Module } from '@nestjs/common';
import { FacadesModule } from '@ever-works/agent/facades';
import { DatabaseModule } from '@ever-works/agent/database';
import { AuthModule } from '../../auth/auth.module';
import { OAuthController } from './oauth.controller';
import { OAuthService } from './oauth.service';
import { ReadPackagesTokenScopeService } from './read-packages-token-scope.service';

/**
 * OAuth module for plugin OAuth flow handling.
 *
 * Note: This module relies on PluginsModule being registered globally via forRoot()
 * at the application root level. Do not import PluginsModule directly here.
 */
@Module({
    imports: [FacadesModule, DatabaseModule, AuthModule],
    controllers: [OAuthController],
    providers: [OAuthService, ReadPackagesTokenScopeService],
    exports: [OAuthService],
})
export class OAuthModule {}
