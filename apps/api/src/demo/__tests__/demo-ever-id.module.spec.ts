// The demo module's domain imports pull the whole agent graph (and better-auth's ESM through
// `OrganizationsModule`); this spec only reads what `register()` returns, so they stand in as
// empty modules, as in `demo.module.spec.ts`.
jest.mock('../../organizations/organizations.module', () => ({
    OrganizationsModule: class OrganizationsModule {},
}));
jest.mock('@ever-works/agent/agents', () => ({
    AgentsModule: class AgentsModule {},
    OnboardingRoleSeedingService: class OnboardingRoleSeedingService {},
}));
jest.mock('@ever-works/agent/teams', () => ({
    AgentTeamsModule: class AgentTeamsModule {},
    TeamsService: class TeamsService {},
}));
jest.mock('@ever-works/agent/services', () => ({
    WorkModule: class WorkModule {},
    KnowledgeBaseModule: class KnowledgeBaseModule {},
    WorkLifecycleService: class WorkLifecycleService {},
    KnowledgeBaseService: class KnowledgeBaseService {},
    AnonymousUserCleanupService: class AnonymousUserCleanupService {},
}));
jest.mock('@ever-works/agent/missions', () => ({
    MissionsModule: class MissionsModule {},
    MissionsService: class MissionsService {},
}));
jest.mock('@ever-works/agent/goals', () => ({
    GoalsModule: class GoalsModule {},
    GoalsService: class GoalsService {},
}));
jest.mock('@ever-works/agent/tasks-domain', () => ({
    TasksDomainModule: class TasksDomainModule {},
    TasksService: class TasksService {},
    TaskChatService: class TaskChatService {},
}));

import type { FactoryProvider, Provider } from '@nestjs/common';
import { DemoController } from '../demo.controller';
import { DemoModule } from '../demo.module';
import { DEMO_EVER_ID_SETTINGS } from '../ever-id/demo-ever-id.config';
import { DemoEverIdController } from '../ever-id/demo-ever-id.controller';
import { DemoEverIdSignInService } from '../ever-id/demo-ever-id-sign-in.service';

/**
 * The demo Ever ID sign-in exists only on a demo (`DEMO`) with its own switch on: off by
 * default, and with `DEMO` off the switch changes nothing at all.
 */
describe('DemoModule.register() and the demo Ever ID switch', () => {
    const KEYS = [
        'DEMO',
        'DEMO_EVER_ID_ENABLED',
        'DEMO_EVER_ID_ISSUER',
        'DEMO_EVER_ID_CLIENT_ID',
        'DEMO_EVER_ID_CLIENT_SECRET',
        'DEMO_EVER_ID_ORG_ID',
        'DEMO_EVER_ID_DOOR_URL',
        'WEB_URL',
    ];
    const saved: Record<string, string | undefined> = {};

    beforeEach(() => {
        for (const key of KEYS) {
            saved[key] = process.env[key];
            delete process.env[key];
        }
    });
    afterEach(() => {
        for (const key of KEYS) {
            if (saved[key] === undefined) delete process.env[key];
            else process.env[key] = saved[key];
        }
    });

    const providerTokens = (providers: Provider[] = []) =>
        providers.map((provider) =>
            typeof provider === 'function' ? provider : (provider as { provide: unknown }).provide,
        );

    it('a demo without the switch has no demo Ever ID sign-in', () => {
        process.env.DEMO = 'true';
        const module = DemoModule.register();
        expect(module.controllers).toEqual([DemoController]);
        expect(providerTokens(module.providers)).not.toContain(DemoEverIdSignInService);
        expect(providerTokens(module.providers)).not.toContain(DEMO_EVER_ID_SETTINGS);
    });

    it('the switch alone, without DEMO, registers nothing', () => {
        process.env.DEMO_EVER_ID_ENABLED = 'true';
        const module = DemoModule.register();
        expect(module.controllers ?? []).toEqual([]);
        expect(module.providers ?? []).toEqual([]);
    });

    it('a demo with the switch on has the sign-in, and reads its settings at boot', () => {
        process.env.DEMO = 'true';
        process.env.DEMO_EVER_ID_ENABLED = 'true';
        const module = DemoModule.register();
        expect(module.controllers).toEqual([DemoController, DemoEverIdController]);
        expect(providerTokens(module.providers)).toContain(DemoEverIdSignInService);

        const settings = (module.providers ?? []).find(
            (provider) =>
                typeof provider === 'object' &&
                (provider as { provide?: unknown }).provide === DEMO_EVER_ID_SETTINGS,
        ) as FactoryProvider;

        // A broken setup fails the boot, naming the variable.
        expect(() => settings.useFactory()).toThrow('DEMO_EVER_ID_ISSUER');

        process.env.DEMO_EVER_ID_ISSUER = 'https://auth-stage.ever.co';
        process.env.DEMO_EVER_ID_CLIENT_ID = '402700000000000001';
        process.env.DEMO_EVER_ID_CLIENT_SECRET = 'the-secret';
        process.env.DEMO_EVER_ID_ORG_ID = '402521926712427906';
        process.env.WEB_URL = 'https://demo.ever.works';
        expect(settings.useFactory()).toMatchObject({
            doorUrl: 'https://demo.ever.co/auth/demo/login',
            redirectUri: 'https://demo.ever.works/api/auth/ever-id/callback',
        });
    });
});
