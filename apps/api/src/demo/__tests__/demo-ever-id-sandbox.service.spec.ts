// The real seeder pulls the whole agent graph (and better-auth's ESM); this spec hands the
// sandbox service a seeder double, as `demo-sandbox.service.spec.ts` does.
jest.mock('../seed/demo-sandbox-seeder.service', () => ({
    DemoSandboxSeederService: class DemoSandboxSeederService {},
}));

import { HttpException, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DataSource } from 'typeorm';
import { ENTITIES, ExternalIdentityRepository, UserRepository } from '@ever-works/agent/database';
import { AuthSession, ExternalIdentity, User } from '@ever-works/agent/entities';
import { DemoSandboxService } from '../demo-sandbox.service';
import { DemoEverIdSandboxService } from '../ever-id/demo-ever-id-sandbox.service';

/**
 * One sandbox per demo visitor, and nothing but a sandbox: the visitor's (issuer, subject) pair
 * selects it, never an e-mail address; a returning visitor gets a new session for the same
 * sandbox; an ended sandbox is replaced; and a link that leads to a real account is refused.
 */
describe('DemoEverIdSandboxService', () => {
    const ISSUER = 'https://auth-stage.ever.co';
    const META = { ipAddress: '1.2.3.4', userAgent: 'jest' };

    let dataSource: DataSource;
    let users: UserRepository;
    let identities: ExternalIdentityRepository;
    let seeder: { seed: jest.Mock };
    let service: DemoEverIdSandboxService;

    beforeAll(async () => {
        dataSource = new DataSource({
            type: 'better-sqlite3',
            database: ':memory:',
            entities: ENTITIES,
            synchronize: true,
            logging: false,
        });
        await dataSource.initialize();
        users = new UserRepository(dataSource.getRepository(User));
        identities = new ExternalIdentityRepository(dataSource.getRepository(ExternalIdentity));
    });

    afterAll(async () => {
        await dataSource.destroy();
    });

    beforeEach(async () => {
        await dataSource.getRepository(ExternalIdentity).clear();
        await dataSource.getRepository(AuthSession).clear();
        await dataSource.getRepository(User).clear();
        seeder = { seed: jest.fn().mockResolvedValue({}) };
        const sandboxes = new DemoSandboxService(users, dataSource, seeder as never);
        service = new DemoEverIdSandboxService(sandboxes, identities, users, dataSource);
        jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
        jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => jest.restoreAllMocks());

    const visitor = (subject: string) => ({ issuer: ISSUER, subject });
    const hash = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

    it("a visitor's first sign-in makes a demo sandbox, bound to the pair with no address", async () => {
        const result = await service.signIn(visitor('v-1'), META);

        const all = await dataSource.getRepository(User).find();
        expect(all).toHaveLength(1);
        const [user] = all;
        expect(user.registrationProvider).toBe('demo');
        expect(user.isAnonymous).toBe(true);
        expect(user.email ?? null).toBeNull();
        expect(result.user).toEqual({ id: user.id, username: user.username, isDemo: true });

        const links = await dataSource.getRepository(ExternalIdentity).find();
        expect(links).toHaveLength(1);
        expect(links[0]).toMatchObject({
            userId: user.id,
            issuer: ISSUER,
            subject: 'v-1',
            emailAtLink: '',
        });

        const sessions = await dataSource.getRepository(AuthSession).find();
        expect(sessions).toHaveLength(1);
        expect(sessions[0].tokenHash).toBe(hash(result.access_token));
        expect(sessions[0].expiresAt.getTime()).toBe(user.anonymousExpiresAt!.getTime());
        expect(seeder.seed).toHaveBeenCalledTimes(1);
    });

    it('a returning visitor gets a new session for the same sandbox, ending with it, and no new seed', async () => {
        const first = await service.signIn(visitor('v-1'), META);
        const second = await service.signIn(visitor('v-1'), {
            ipAddress: '5.6.7.8',
            userAgent: null,
        });

        expect(second.user.id).toBe(first.user.id);
        expect(second.access_token).not.toBe(first.access_token);
        expect(second.expiresAt).toBe(first.expiresAt);
        expect(await dataSource.getRepository(User).count()).toBe(1);
        expect(seeder.seed).toHaveBeenCalledTimes(1);

        const sessions = await dataSource
            .getRepository(AuthSession)
            .find({ order: { createdAt: 'ASC' } });
        expect(sessions.map((session) => session.userId)).toEqual([first.user.id, first.user.id]);
        expect(sessions.map((session) => session.tokenHash).sort()).toEqual(
            [hash(first.access_token), hash(second.access_token)].sort(),
        );
    });

    it('two visitors get two sandboxes', async () => {
        const a = await service.signIn(visitor('v-1'), META);
        const b = await service.signIn(visitor('v-2'), META);
        expect(a.user.id).not.toBe(b.user.id);
        expect(await users.countActiveDemo(new Date())).toBe(2);
    });

    it('two sign-ins of one visitor at once leave one live sandbox', async () => {
        const [a, b] = await Promise.all([
            service.signIn(visitor('v-1'), META),
            service.signIn(visitor('v-1'), META),
        ]);
        expect(a.user.id).toBe(b.user.id);
        expect(await users.countActiveDemo(new Date())).toBe(1);
        const links = await dataSource.getRepository(ExternalIdentity).find();
        expect(links.map((link) => link.userId)).toEqual([a.user.id]);
    });

    it('never opens a real account, whatever the link says', async () => {
        const real = await users.create({
            username: 'operator',
            displayName: 'Operator',
            email: 'operator@example.com',
            password: null,
            isAnonymous: false,
            registrationProvider: 'local',
            emailVerified: true,
            isActive: true,
        });
        await identities.insertLink({
            userId: real.id,
            issuer: ISSUER,
            subject: 'v-1',
            emailAtLink: 'operator@example.com',
            emailVerifiedAtLink: true,
            linkedVia: 'settings',
        });

        const error = await service.signIn(visitor('v-1'), META).catch((e) => e);
        expect(error).toBeInstanceOf(HttpException);
        expect((error as HttpException).getStatus()).toBe(403);
        expect((error as HttpException).getResponse()).toMatchObject({ code: 'account_disabled' });

        expect(
            await dataSource.getRepository(AuthSession).count({ where: { userId: real.id } }),
        ).toBe(0);
        expect(await dataSource.getRepository(User).count()).toBe(1);
        expect(seeder.seed).not.toHaveBeenCalled();
    });

    it('a visitor whose sandbox ended gets a new one, and the link moves to it', async () => {
        const first = await service.signIn(visitor('v-1'), META);
        await users.update(first.user.id, { anonymousExpiresAt: new Date(Date.now() - 1_000) });

        const second = await service.signIn(visitor('v-1'), META);

        expect(second.user.id).not.toBe(first.user.id);
        const links = await dataSource.getRepository(ExternalIdentity).find();
        expect(links.map((link) => link.userId)).toEqual([second.user.id]);
        // The ended sandbox is left to the sweeper.
        expect((await users.findExpiredDemo(new Date(), 10)).map((user) => user.id)).toEqual([
            first.user.id,
        ]);
        expect(await users.countActiveDemo(new Date())).toBe(1);
    });

    it('a visitor whose first sandbox failed to seed gets a working one next time', async () => {
        seeder.seed.mockRejectedValueOnce(new Error('boom'));
        await expect(service.signIn(visitor('v-1'), META)).rejects.toThrow(
            'Could not start the demo',
        );
        expect(await users.countActiveDemo(new Date())).toBe(0);

        const result = await service.signIn(visitor('v-1'), META);

        expect(await users.countActiveDemo(new Date())).toBe(1);
        const links = await dataSource.getRepository(ExternalIdentity).find();
        expect(links.map((link) => link.userId)).toEqual([result.user.id]);
    });

    it('keeps the demo cap: a full demo makes no sandbox and no link', async () => {
        const sandboxes = new DemoSandboxService(users, dataSource, seeder as never);
        jest.spyOn(users, 'countActiveDemo').mockResolvedValue(1_000_000);
        service = new DemoEverIdSandboxService(sandboxes, identities, users, dataSource);

        await expect(service.signIn(visitor('v-1'), META)).rejects.toMatchObject({
            code: 'DEMO_FULL',
        });
        expect(await dataSource.getRepository(User).count()).toBe(0);
        expect(await dataSource.getRepository(ExternalIdentity).count()).toBe(0);
    });
});
