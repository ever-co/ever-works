import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomBytes, randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { config } from '@ever-works/agent/config';
import { UserRepository } from '@ever-works/agent/database';
import { DemoFullError } from '@ever-works/agent/demo';
import { AuthSession, type User } from '@ever-works/agent/entities';
import { ONBOARDING_DEFAULT_STATE } from '@ever-works/contracts/api';
import { hashSessionToken } from '../auth/providers/auth-provider.service';
import { DemoSandboxSeederService } from './seed/demo-sandbox-seeder.service';

export type DemoSandboxResult = {
    access_token: string;
    user: { id: string; username: string; isDemo: true };
    expiresAt: string;
};

/** The visitor a session is opened for: where it came from, recorded on the session. */
export type DemoSandboxRequestMeta = {
    ipAddress: string | null;
    userAgent: string | null;
};

export interface DemoSandboxOptions {
    /**
     * Runs once the sandbox user exists, before its session and its seed: the demo Ever ID
     * sign-in binds the visitor to the new sandbox here, so two sign-ins of one visitor at once
     * leave one sandbox. A throw rolls the sandbox back (as a failed seed does) and is rethrown
     * as it is. Without it (`POST /api/auth/demo`) nothing changes.
     */
    readonly claim?: (user: User) => Promise<void>;
}

/**
 * Platform demo mode — the one-click entry (design §5.2.2). Creates a private demo user
 * (`registrationProvider = 'demo'`, anonymous, TTL `DEMO_SANDBOX_TTL_HOURS`) with a session,
 * then seeds its workspace. The demo sweeper deletes it after the TTL; the nightly anonymous
 * cleanup skips it (`UserRepository.findExpiredAnonymous`).
 */
@Injectable()
export class DemoSandboxService {
    private readonly logger = new Logger(DemoSandboxService.name);

    constructor(
        private readonly userRepository: UserRepository,
        @InjectDataSource() private readonly dataSource: DataSource,
        private readonly seeder: DemoSandboxSeederService,
    ) {}

    async createSandbox(
        meta: DemoSandboxRequestMeta,
        options: DemoSandboxOptions = {},
    ): Promise<DemoSandboxResult> {
        const now = new Date();
        if ((await this.userRepository.countActiveDemo(now)) >= config.demo.maxActiveSandboxes()) {
            throw new DemoFullError();
        }

        const expiresAt = new Date(now.getTime() + config.demo.sandboxTtlHours() * 3_600_000);
        const user = await this.userRepository.create({
            username: `demo-${randomBytes(4).toString('hex')}`,
            displayName: 'Demo User',
            email: null,
            password: null,
            isAnonymous: true,
            anonymousExpiresAt: expiresAt,
            registrationProvider: 'demo',
            emailVerified: false,
            isActive: true,
            onboardingCompletedAt: now,
            onboardingState: {
                ...ONBOARDING_DEFAULT_STATE,
                storage: { choice: 'ever-works-git' },
                deploy: { choice: 'ever-works' },
            },
        });

        if (options.claim) {
            try {
                await options.claim(user);
            } catch (error) {
                await this.rollback(user.id);
                throw error;
            }
        }

        const rawToken = randomBytes(32).toString('base64url');
        const sessionId = randomUUID();
        try {
            await this.dataSource.getRepository(AuthSession).save({
                id: sessionId,
                userId: user.id,
                token: null,
                tokenHash: hashSessionToken(rawToken),
                expiresAt,
                ipAddress: meta.ipAddress,
                userAgent: meta.userAgent,
            });
            await this.seeder.seed(user);
        } catch (error) {
            this.logger.error(
                `demo sandbox seeding failed for ${user.username}: ${error instanceof Error ? error.message : String(error)}`,
            );
            await this.rollback(user.id);
            throw new InternalServerErrorException('Could not start the demo');
        }

        this.logger.log(`demo sandbox created id=${user.id} username=${user.username}`);
        return {
            access_token: rawToken,
            user: { id: user.id, username: user.username, isDemo: true },
            expiresAt: expiresAt.toISOString(),
        };
    }

    /**
     * A new session for a sandbox that is already there (a returning demo Ever ID visitor). It
     * ends with the sandbox, never later; the caller has checked that the sandbox is live. No
     * seed: the sandbox keeps what its visitor made in it.
     */
    async openSession(user: User, meta: DemoSandboxRequestMeta): Promise<DemoSandboxResult> {
        const expiresAt = user.anonymousExpiresAt;
        if (!(expiresAt instanceof Date) || expiresAt.getTime() <= Date.now()) {
            throw new InternalServerErrorException('Could not start the demo');
        }
        const rawToken = randomBytes(32).toString('base64url');
        await this.dataSource.getRepository(AuthSession).save({
            id: randomUUID(),
            userId: user.id,
            token: null,
            tokenHash: hashSessionToken(rawToken),
            expiresAt,
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
        });
        this.logger.log(`demo sandbox session opened id=${user.id} username=${user.username}`);
        return {
            access_token: rawToken,
            user: { id: user.id, username: user.username, isDemo: true },
            expiresAt: expiresAt.toISOString(),
        };
    }

    /**
     * A failed seed may already have written the sandbox's Organization, Tenant and Works, so
     * the user is not deleted here (that would orphan them): it is expired, which hands the
     * whole sandbox to the demo sweeper's one purge path, and its sessions end now. The
     * session table has no foreign key to the user, so its rows are removed explicitly.
     *
     * The user is expired FIRST: whatever stops the rollback after that (a crash, a failed
     * delete), the half-seeded sandbox is already the sweeper's, whose purge removes its
     * sessions too; the other order could leave it live, with a session, for its whole TTL.
     * Each step is tried even when the other failed.
     */
    private async rollback(userId: string): Promise<void> {
        try {
            await this.userRepository.update(userId, {
                anonymousExpiresAt: new Date(Date.now() - 1_000),
            });
        } catch (error) {
            this.logRollbackFailure(userId, 'expiring the user', error);
        }
        try {
            await this.dataSource.getRepository(AuthSession).delete({ userId });
        } catch (error) {
            this.logRollbackFailure(userId, 'ending its sessions', error);
        }
    }

    private logRollbackFailure(userId: string, step: string, error: unknown): void {
        this.logger.error(
            `demo sandbox rollback failed for user ${userId} (${step}): ${
                error instanceof Error ? error.message : String(error)
            }`,
        );
    }
}
