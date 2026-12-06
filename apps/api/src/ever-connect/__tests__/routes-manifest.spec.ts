// The Organization module pulls in the whole auth stack; the manifest needs the
// link controller and its guards only.
jest.mock('../../organizations/organizations.module', () => ({
    OrganizationsModule: class OrganizationsModule {},
}));
// The apps-write module composes the Work, App and deploy modules; the manifest
// needs its controller and that controller's guards only.
jest.mock('@ever-works/agent/app-runtime', () => ({
    AppDeployRequestModule: class AppDeployRequestModule {},
    AppDeployRequestService: class AppDeployRequestService {},
    AppTargetService: class AppTargetService {},
    APPS_TIER_POLICY: Symbol('APPS_TIER_POLICY'),
}));
jest.mock('@ever-works/agent/app-works', () => ({
    AppWorksModule: class AppWorksModule {},
    AppSourceInspectorService: class AppSourceInspectorService {},
}));
jest.mock('@ever-works/agent/services', () => ({
    WorkModule: class WorkModule {},
    WorkLifecycleService: class WorkLifecycleService {},
    WorkOwnershipService: class WorkOwnershipService {},
    WorkQueryService: class WorkQueryService {},
}));
jest.mock('@ever-works/agent/facades', () => ({
    FacadesModule: class FacadesModule {},
    GitFacadeService: class GitFacadeService {},
}));
jest.mock('@ever-works/agent/activity-log', () => ({
    ActivityLogModule: class ActivityLogModule {},
    ActivityLogService: class ActivityLogService {},
}));
jest.mock('@ever-works/agent/integrations-api', () => ({
    IntegrationsApiFoundationModule: class IntegrationsApiFoundationModule {},
    IntegrationIdempotencyService: class IntegrationIdempotencyService {},
    IdempotencyConflictError: class IdempotencyConflictError extends Error {},
    IDEMPOTENCY_KEY_MAX_LENGTH: 128,
    idempotencyRequestHash: () => '',
}));
jest.mock('../../organizations/organization-membership.service', () => ({
    OrganizationMembershipService: class OrganizationMembershipService {},
}));
// The licence summary reads the seat count; the manifest needs its controller
// and that controller's guard only.
jest.mock('@ever-works/agent/subscriptions', () => ({
    SubscriptionsModule: class SubscriptionsModule {},
    SeatsService: class SeatsService {},
}));

import 'reflect-metadata';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { Controller, Get, RequestMethod, type Type } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { DELEGATED_READ_SCOPE } from '../../auth/decorators/delegated-read.decorator';
import { DELEGATED_WRITE } from '../../auth/decorators/delegated-write.decorator';
import { IS_PUBLIC_KEY, Public } from '../../auth/decorators/public.decorator';
import { DelegatedPrincipalGuard } from '../../auth/guards/delegated-principal.guard';
import { IsPlatformAdminGuard } from '../../auth/guards/platform-admin.guard';
import { SessionOnlyGuard } from '../../auth/guards/session-only.guard';
import { OrganizationOwnershipGuard } from '../../organizations/guards/organization-ownership.guard';
import { EverConnectAppsController } from '../apps-write/ever-connect-apps.controller';
import { EverConnectAppsModule } from '../apps-write/ever-connect-apps.module';
import { EverConnectAdminController } from '../ever-connect-admin.controller';
import { EverConnectModule } from '../ever-connect.module';
import { EverConnectWellKnownController } from '../well-known.controller';
import { InstallRequestsController } from '../installs/install-requests.controller';
import { LicenceAudienceGuard } from '../licence/licence-audience.guard';
import { LicenceSummaryController } from '../licence/licence-summary.controller';
import { LicenceSummaryModule } from '../licence/licence-summary.module';
import { EverConnectLinkController } from '../links/ever-connect-link.controller';
import { EverConnectLinkModule } from '../links/ever-connect-link.module';
import { OrganizationLinkAdminGuard } from '../links/organization-link-admin.guard';
import { PersonDataExportController } from '../person-data/person-data-export.controller';
import { EverConnectPersonDataModule } from '../person-data/person-data.module';

/**
 * The module's route manifest (`ever-connect.routes.json`) is the controllers'
 * own registration, written down: every route with the authentication it
 * needs, `public` (answers without a session) and `inbound` (requests Ever
 * Platform makes to the installation). The only public route is the address
 * statement Ever Platform reads; every operator route is for platform
 * administrators; an Organization's link is read by the members of its account
 * and changed by its administrators only (the account's owner, or a member whose
 * role in the Organization is `admin` or `owner`, whatever
 * `ORG_ADMIN_ROLE_ENFORCED` says: `OrganizationLinkAdminGuard`). The link module
 * is loaded only with its own switch. So is the apps-write module, whose two
 * routes take a delegated Ever ID access token only (`delegated`:
 * `DelegatedPrincipalGuard` on the class, `@DelegatedWrite('apps:write')` on
 * each route). So is the person-data module, whose one route gives a signed-in
 * person their own export (`session`: `SessionOnlyGuard` on the class, the
 * caller's own account only). The licence summary is the one route that exists
 * while `EVER_CONNECT_ENABLED` is off (its module is always loaded): read-only,
 * for the installation's owners and administrators (`owner-or-admin`:
 * `LicenceAudienceGuard`).
 *
 * A route added without a guard, or made public, changes the generated
 * manifest and fails here until the committed file is updated on purpose
 * (`UPDATE_ROUTES_MANIFEST=1`).
 */
interface ManifestRoute {
    method: string;
    path: string;
    auth:
        | 'public'
        | 'session'
        | 'platform-admin'
        | 'organization-member'
        | 'organization-admin'
        | 'owner-or-admin'
        | 'delegated';
}

const MANIFEST_PATH = join(__dirname, '..', 'ever-connect.routes.json');

function routesOf(controller: Type): ManifestRoute[] {
    const base = String(Reflect.getMetadata(PATH_METADATA, controller) ?? '').replace(
        /^\/|\/$/g,
        '',
    );
    const classGuards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, controller) ?? [];
    const classPublic = Reflect.getMetadata(IS_PUBLIC_KEY, controller) === true;
    const proto = controller.prototype as Record<string, unknown>;
    const out: ManifestRoute[] = [];
    for (const name of Object.getOwnPropertyNames(proto)) {
        const handler = proto[name];
        if (name === 'constructor' || typeof handler !== 'function') continue;
        const path = Reflect.getMetadata(PATH_METADATA, handler);
        if (path === undefined) continue;
        const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as number];
        const guards: unknown[] = [
            ...classGuards,
            ...(Reflect.getMetadata(GUARDS_METADATA, handler) ?? []),
        ];
        const isPublic = classPublic || Reflect.getMetadata(IS_PUBLIC_KEY, handler) === true;
        out.push({
            method,
            path: `/${[base, String(path).replace(/^\/|\/$/g, '')].filter(Boolean).join('/')}`,
            auth: isPublic
                ? 'public'
                : guards.includes(IsPlatformAdminGuard)
                  ? 'platform-admin'
                  : guards.includes(DelegatedPrincipalGuard)
                    ? 'delegated'
                    : guards.includes(OrganizationLinkAdminGuard)
                      ? 'organization-admin'
                      : guards.includes(OrganizationOwnershipGuard)
                        ? 'organization-member'
                        : guards.includes(LicenceAudienceGuard)
                          ? 'owner-or-admin'
                          : 'session',
        });
    }
    return out.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}

function generate(controllers: Type[]) {
    const routes = controllers.flatMap(routesOf);
    return {
        public: routes
            .filter((route) => route.auth === 'public')
            .map(({ method, path }) => ({ method, path })),
        routes,
    };
}

describe('Ever Connect — route manifest', () => {
    const committed = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as {
        manifest: string;
        product: string;
        module: string;
        public: unknown[];
        inbound: unknown[];
        routes: ManifestRoute[];
    };
    const controllers: Type[] = [
        ...(Reflect.getMetadata('controllers', EverConnectModule) ?? []),
        ...(Reflect.getMetadata('controllers', EverConnectLinkModule) ?? []),
        ...(Reflect.getMetadata('controllers', EverConnectAppsModule) ?? []),
        ...(Reflect.getMetadata('controllers', EverConnectPersonDataModule) ?? []),
        ...(Reflect.getMetadata('controllers', LicenceSummaryModule) ?? []),
    ];

    it('is generated from every controller of the module', () => {
        expect(controllers).toEqual([
            EverConnectAdminController,
            EverConnectWellKnownController,
            InstallRequestsController,
            EverConnectLinkController,
            EverConnectAppsController,
            PersonDataExportController,
            LicenceSummaryController,
        ]);
        const generated = generate(controllers);
        if (process.env.UPDATE_ROUTES_MANIFEST === '1') {
            writeFileSync(
                MANIFEST_PATH,
                `${JSON.stringify({ ...committed, public: generated.public, routes: generated.routes }, null, 4)}\n`,
            );
            return;
        }
        expect(committed.routes).toEqual(generated.routes);
        expect(committed.public).toEqual(generated.public);
    });

    it('opens only the address statement, which is also the one request Ever Platform makes', () => {
        expect(committed).toMatchObject({
            manifest: 'ever-connect.routes.v1',
            product: 'works',
            module: 'ever-connect',
            public: [{ method: 'GET', path: '/.well-known/ever-connect' }],
            inbound: [{ method: 'GET', path: '/.well-known/ever-connect' }],
        });
        // Beside the platform admins' routes: an Organization's link, what another Ever
        // app may do for a person, a person's own export, the licence summary of the
        // installation's owners and administrators, and nothing else.
        expect(
            committed.routes.filter(
                (route) => route.auth !== 'platform-admin' && route.path.startsWith('/api/'),
            ),
        ).toEqual([
            {
                method: 'DELETE',
                path: '/api/ever-connect/organizations/:orgId/link',
                auth: 'organization-admin',
            },
            {
                method: 'GET',
                path: '/api/ever-connect/organizations/:orgId/link',
                auth: 'organization-member',
            },
            {
                method: 'POST',
                path: '/api/ever-connect/organizations/:orgId/link',
                auth: 'organization-admin',
            },
            { method: 'POST', path: '/api/ever-connect/apps', auth: 'delegated' },
            { method: 'POST', path: '/api/ever-connect/apps/:workId/deploy', auth: 'delegated' },
            { method: 'POST', path: '/api/ever-connect/apps/preview', auth: 'delegated' },
            { method: 'POST', path: '/api/ever-connect/apps/sources', auth: 'delegated' },
            {
                method: 'GET',
                path: '/api/ever-connect/person-exports/:jobId',
                auth: 'session',
            },
            {
                method: 'GET',
                path: '/api/ever-connect/licence-summary',
                auth: 'owner-or-admin',
            },
        ]);
    });

    it('a route another Ever app calls for a person takes a delegated write token, and only that', () => {
        const proto = EverConnectAppsController.prototype as unknown as Record<string, unknown>;
        // Every route of the class: nothing but a delegated principal is admitted.
        expect(Reflect.getMetadata(GUARDS_METADATA, EverConnectAppsController)).toEqual([
            DelegatedPrincipalGuard,
        ]);
        for (const name of ['create', 'deploy', 'preview', 'sources']) {
            const handler = proto[name] as object;
            // The write scope: a token that may only read is refused by the session guard.
            expect(Reflect.getMetadata(DELEGATED_READ_SCOPE, handler)).toBe('apps:write');
            expect(Reflect.getMetadata(DELEGATED_WRITE, handler)).toBe(true);
            expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined();
        }
        expect(Reflect.getMetadata(IS_PUBLIC_KEY, EverConnectAppsController)).toBeUndefined();
    });

    it("a route that changes a link needs the Organization's administrator and an interactive session", () => {
        const proto = EverConnectLinkController.prototype as unknown as Record<string, unknown>;
        const guardsOf = (name: string): unknown[] =>
            Reflect.getMetadata(GUARDS_METADATA, proto[name] as object) ?? [];
        for (const name of ['link', 'unlink']) {
            expect(guardsOf(name)).toContain(SessionOnlyGuard);
            // The link's own guard, not the general admin mark whose check is opt-in.
            expect(guardsOf(name)).toContain(OrganizationLinkAdminGuard);
        }
        expect(guardsOf('get')).toEqual([]);
        // Every route, reading included, is behind the account check of the class.
        expect(Reflect.getMetadata(GUARDS_METADATA, EverConnectLinkController)).toEqual([
            OrganizationOwnershipGuard,
        ]);
    });

    it("a person's export needs an interactive session and is never public", () => {
        expect(Reflect.getMetadata(GUARDS_METADATA, PersonDataExportController)).toEqual([
            SessionOnlyGuard,
        ]);
        expect(Reflect.getMetadata(IS_PUBLIC_KEY, PersonDataExportController)).toBeUndefined();
        const proto = PersonDataExportController.prototype as unknown as Record<string, unknown>;
        expect(Reflect.getMetadata(IS_PUBLIC_KEY, proto.download as object)).toBeUndefined();
    });

    it('control: a planted unguarded or public route changes the manifest', () => {
        @Controller('api/ever-connect')
        class Planted {
            @Get('debug')
            debug() {
                return 'x';
            }

            @Public()
            @Get('open')
            open() {
                return 'x';
            }
        }
        const generated = generate([...controllers, Planted]);
        expect(generated.routes).not.toEqual(committed.routes);
        expect(generated.public).toContainEqual({ method: 'GET', path: '/api/ever-connect/open' });
        expect(generated.routes).toContainEqual({
            method: 'GET',
            path: '/api/ever-connect/debug',
            auth: 'session',
        });
    });
});
