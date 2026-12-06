import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { EVER_ID_LIMITS } from '@ever-works/contracts';
import { everIdError } from '../../auth/services/ever-id-errors';
import { EverIdReplayService } from '../../auth/services/ever-id-replay.service';
import { EverIdSealError, EverIdSealService } from '../../auth/services/ever-id-seal.service';
import type { DemoSandboxRequestMeta, DemoSandboxResult } from '../demo-sandbox.service';
import { DEMO_EVER_ID_SETTINGS, type DemoEverIdSettings } from './demo-ever-id.config';
import { DemoEverIdOidcClient, DemoEverIdUnavailableError } from './demo-ever-id-oidc.client';
import { DemoEverIdSandboxService } from './demo-ever-id-sandbox.service';
import {
    DemoEverIdTokenError,
    buildDoorAuthorizationUrl,
    equalsInConstantTime,
    newAuthorizationSecrets,
} from './demo-ever-id-token';

/** The sealed browser transaction of one demo sign-in (seal kind `demoTxn`). */
export interface DemoEverIdTransaction {
    state: string;
    nonce: string;
    codeVerifier: string;
}

/** What the web's callback route hands back from the provider's redirect. */
export interface DemoEverIdCallbackInput {
    code: string;
    state: string;
    iss?: string;
    transaction: string;
}

/**
 * The demo Ever ID sign-in: `start` builds the request the browser takes to the door, and
 * `complete` finishes it on the web's callback.
 *
 * `complete` refuses, before Ever ID is asked anything, a transaction that does not unseal (a
 * forged, foreign or expired one: 10 minutes), a `state` that is not the transaction's, an `iss`
 * that is not the issuer (RFC 9207) and a transaction used before (single use, across replicas).
 * Then the code is exchanged and the ID token verified (`DemoEverIdOidcClient`): only a person
 * of the `ever-demo` organization gets past it. The visitor then gets their own sandbox, and
 * nothing else (`DemoEverIdSandboxService`).
 *
 * The answers reuse the Ever ID sign-in's error body (`{ status, code, message }`), so the
 * web's Ever ID error page words them: `400 transaction_invalid` for the browser's side,
 * `401 transaction_invalid` for a refused code or token, `403 transaction_invalid` for a person
 * outside `ever-demo`, `503 provider_unavailable` when Ever ID cannot be reached.
 */
@Injectable()
export class DemoEverIdSignInService {
    private readonly logger = new Logger(DemoEverIdSignInService.name);

    constructor(
        @Inject(DEMO_EVER_ID_SETTINGS) private readonly settings: DemoEverIdSettings,
        private readonly oidc: DemoEverIdOidcClient,
        private readonly seal: EverIdSealService,
        private readonly replay: EverIdReplayService,
        private readonly sandboxes: DemoEverIdSandboxService,
    ) {}

    /** `POST /api/auth/demo/ever-id/authorize`: the door's address and the sealed transaction. */
    start(): { authorizationUrl: string; transaction: string } {
        const secrets = newAuthorizationSecrets();
        const transaction = this.seal.seal<DemoEverIdTransaction>('demoTxn', {
            state: secrets.state,
            nonce: secrets.nonce,
            codeVerifier: secrets.codeVerifier,
        });
        return {
            authorizationUrl: buildDoorAuthorizationUrl(this.settings, secrets),
            transaction,
        };
    }

    /** `POST /api/auth/demo/ever-id/callback`: a session of the visitor's sandbox. */
    async complete(
        body: DemoEverIdCallbackInput,
        meta: DemoSandboxRequestMeta,
    ): Promise<DemoSandboxResult> {
        let txn: DemoEverIdTransaction;
        try {
            txn = this.seal.unseal<DemoEverIdTransaction>('demoTxn', body.transaction);
        } catch (error) {
            if (error instanceof EverIdSealError) throw everIdError('transactionInvalid');
            throw error;
        }
        if (!equalsInConstantTime(body.state, txn.state)) throw everIdError('transactionInvalid');
        if (body.iss !== undefined && body.iss !== this.settings.issuer) {
            throw everIdError('transactionInvalid');
        }
        if (
            !(await this.replay.consumeOnce(
                'demo-txn',
                txn.state,
                EVER_ID_LIMITS.transactionTtlSeconds,
            ))
        ) {
            throw everIdError('transactionInvalid');
        }

        let visitor: { issuer: string; subject: string };
        try {
            visitor = await this.oidc.redeem({
                code: body.code,
                codeVerifier: txn.codeVerifier,
                nonce: txn.nonce,
            });
        } catch (error) {
            if (error instanceof DemoEverIdTokenError) {
                this.logger.warn(`demo Ever ID sign-in refused: ${error.code}`);
                throw everIdError(
                    'transactionInvalid',
                    error.code === 'notDemoPerson' ? HttpStatus.FORBIDDEN : HttpStatus.UNAUTHORIZED,
                );
            }
            if (error instanceof DemoEverIdUnavailableError) {
                this.logger.warn(
                    `demo Ever ID sign-in failed: Ever ID unavailable (${error.step})`,
                );
                throw everIdError('providerUnavailable');
            }
            throw error;
        }

        return this.sandboxes.signIn({ issuer: visitor.issuer, subject: visitor.subject }, meta);
    }
}
