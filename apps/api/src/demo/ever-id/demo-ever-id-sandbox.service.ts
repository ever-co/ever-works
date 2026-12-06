import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import {
    ExternalIdentityConflictError,
    ExternalIdentityRepository,
    UserRepository,
} from '@ever-works/agent/database';
import { DEMO_REGISTRATION_PROVIDER } from '@ever-works/agent/demo';
import { ExternalIdentity, type User } from '@ever-works/agent/entities';
import { everIdError } from '../../auth/services/ever-id-errors';
import {
    DemoSandboxService,
    type DemoSandboxRequestMeta,
    type DemoSandboxResult,
} from '../demo-sandbox.service';

/** The demo visitor, as Ever ID names them: the pair, never an e-mail address. */
export interface DemoEverIdVisitor {
    readonly issuer: string;
    readonly subject: string;
}

/** Another sign-in of the same visitor moved the link first. */
class DemoEverIdLinkMovedError extends Error {
    constructor() {
        super('demo Ever ID link moved');
        this.name = 'DemoEverIdLinkMovedError';
    }
}

/** How many times a sign-in that lost a race to its own twin looks again. */
const ATTEMPTS = 2;

/**
 * One sandbox per demo visitor. The visitor's (issuer, subject) pair is bound to their sandbox
 * with a row of the connected-identity table (`external_identities`), whose unique pair decides
 * a race: of two first sign-ins at once, one binds and the other rolls its sandbox back and
 * signs in to the winner's.
 *
 * - A known visitor whose sandbox is live gets a new session for it.
 * - A known visitor whose sandbox has ended (its time is up, or its seed failed) gets a new
 *   sandbox, and the link moves to it; the sweeper deletes the old one on its own clock.
 * - A link that leads to anything but a demo sandbox is refused (`403 account_disabled`):
 *   this sign-in never opens a real account, whatever the table says.
 *
 * The address Ever ID has for the visitor is never read: the link stores none (`emailAtLink`
 * is empty) and nothing is looked up by it. The link goes with the sandbox: the sweeper's purge
 * deletes every row of the sandbox user (`external_identities` cascades with the user too).
 */
@Injectable()
export class DemoEverIdSandboxService {
    private readonly logger = new Logger(DemoEverIdSandboxService.name);

    constructor(
        private readonly sandboxes: DemoSandboxService,
        private readonly identities: ExternalIdentityRepository,
        private readonly users: UserRepository,
        @InjectDataSource() private readonly dataSource: DataSource,
    ) {}

    async signIn(
        visitor: DemoEverIdVisitor,
        meta: DemoSandboxRequestMeta,
    ): Promise<DemoSandboxResult> {
        for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
            const link = await this.identities.findByIssuerSubject(visitor.issuer, visitor.subject);

            if (!link) {
                try {
                    return await this.sandboxes.createSandbox(meta, {
                        claim: (user) => this.bind(visitor, user),
                    });
                } catch (error) {
                    if (error instanceof ExternalIdentityConflictError) continue;
                    throw error;
                }
            }

            const user = await this.users.findById(link.userId);
            if (!isDemoSandbox(user)) {
                this.logger.warn(
                    `demo Ever ID sign-in refused: the visitor's link leads to an account that is not a demo sandbox (${link.userId})`,
                );
                throw everIdError('accountDisabled', 403);
            }
            if (isLive(user)) {
                return await this.sandboxes.openSession(user, meta);
            }

            try {
                return await this.sandboxes.createSandbox(meta, {
                    claim: (next) => this.move(link.id, link.userId, next.id),
                });
            } catch (error) {
                if (error instanceof DemoEverIdLinkMovedError) continue;
                throw error;
            }
        }
        // Lost the race to another sign-in of the same visitor twice in a row: let them retry.
        throw everIdError('providerUnavailable');
    }

    /** Bind the visitor to a new sandbox. A twin that bound first raises the conflict. */
    private async bind(visitor: DemoEverIdVisitor, user: User): Promise<void> {
        await this.identities.insertLink({
            userId: user.id,
            issuer: visitor.issuer,
            subject: visitor.subject,
            // Display only in the connected-identity table; this sign-in never reads an address.
            emailAtLink: '',
            emailVerifiedAtLink: false,
            // The account was created by this sign-in.
            linkedVia: 'sign-up',
        });
    }

    /** Move the link from the ended sandbox to the new one, unless a twin already moved it. */
    private async move(linkId: string, fromUserId: string, toUserId: string): Promise<void> {
        const result = await this.dataSource
            .getRepository(ExternalIdentity)
            .update({ id: linkId, userId: fromUserId }, { userId: toUserId });
        if (result.affected !== 1) throw new DemoEverIdLinkMovedError();
    }
}

/** A demo sandbox account (`POST /api/auth/demo` and this sign-in make them, nothing else). */
function isDemoSandbox(user: User | null | undefined): user is User {
    return (
        !!user &&
        user.isAnonymous === true &&
        user.registrationProvider === DEMO_REGISTRATION_PROVIDER
    );
}

/** Still the visitor's: active, and its time not up. */
function isLive(user: User): boolean {
    const expiresAt = user.anonymousExpiresAt;
    return user.isActive !== false && expiresAt instanceof Date && expiresAt.getTime() > Date.now();
}
