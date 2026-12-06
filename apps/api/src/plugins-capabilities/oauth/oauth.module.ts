import { Module } from '@nestjs/common';
import { FacadesModule } from '@ever-works/agent/facades';
import { DatabaseModule } from '@ever-works/agent/database';
import { AuthModule } from '../../auth/auth.module';
import { OAuthController } from './oauth.controller';
import { OAuthService } from './oauth.service';
import { ReadPackagesTokenScopeModule } from './read-packages-token-scope.module';
import { ReadPackagesTokenRevocationService } from './read-packages-token-revocation.service';

/**
 * OAuth module for plugin OAuth flow handling.
 *
 * Note: This module relies on PluginsModule being registered globally via forRoot()
 * at the application root level. Do not import PluginsModule directly here.
 */
@Module({
    imports: [FacadesModule, DatabaseModule, AuthModule, ReadPackagesTokenScopeModule],
    controllers: [OAuthController],
    providers: [OAuthService, ReadPackagesTokenRevocationService],
    exports: [OAuthService],
})
export class OAuthModule {}
