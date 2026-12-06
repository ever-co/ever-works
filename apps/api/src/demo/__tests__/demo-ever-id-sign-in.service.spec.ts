// The service's sandbox mapping is a fake here, but its module still loads the real seeder,
// which pulls the whole agent graph (and better-auth's ESM): hand it a seeder double, as
// `demo-ever-id-sandbox.service.spec.ts` does.
jest.mock('../seed/demo-sandbox-seeder.service', () => ({
    DemoSandboxSeederService: class DemoSandboxSeederService {},
}));

import { HttpException, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { EverIdSealService } from '../../auth/services/ever-id-seal.service';
import type { DemoEverIdSettings } from '../ever-id/demo-ever-id.config';
import { DemoEverIdUnavailableError } from '../ever-id/demo-ever-id-oidc.client';
import {
    DemoEverIdSignInService,
    type DemoEverIdTransaction,
} from '../ever-id/demo-ever-id-sign-in.service';
import { DemoEverIdTokenError } from '../ever-id/demo-ever-id-token';

/**
 * The demo Ever ID sign-in from end to end, around fakes of Ever ID and of the sandbox mapping:
 * what the browser takes to the door, and every refusal of the callback before a sandbox is
 * touched. The transaction is sealed for real (its own kind, never the regular sign-in's).
 */
describe('DemoEverIdSignInService', () => {
    const SAVED_SECRET = process.env.AUTH_SECRET;
    const SETTINGS: DemoEverIdSettings = {
        issuer: 'https://auth-stage.ever.co',
        clientId: '402700000000000001',
        clientSecret: 'the-secret',
        demoOrgId: '402521926712427906',
        doorUrl: 'https://demo.ever.co/auth/demo/login',
        redirectUri: 'https://demo.ever.works/api/auth/ever-id/callback',
    };
    const META = { ipAddress: '1.2.3.4', userAgent: 'jest' };
    const RESULT = {
        access_token: 'session-token',
        user: { id: 'u-1', username: 'demo-abcd1234', isDemo: true as const },
        expiresAt: '2026-12-07T00:00:00.000Z',
    };

    let seal: EverIdSealService;
    let oidc: { redeem: jest.Mock };
    let replay: { consumeOnce: jest.Mock };
    let sandboxes: { signIn: jest.Mock };
    let service: DemoEverIdSignInService;

    beforeAll(() => {
        process.env.AUTH_SECRET = 'a-test-secret-that-is-long-enough-for-hkdf-1234';
    });
    afterAll(() => {
        if (SAVED_SECRET === undefined) delete process.env.AUTH_SECRET;
        else process.env.AUTH_SECRET = SAVED_SECRET;
    });

    beforeEach(() => {
        seal = new EverIdSealService();
        oidc = {
            redeem: jest.fn().mockResolvedValue({
                issuer: SETTINGS.issuer,
                subject: 'visitor-1',
                organizationId: SETTINGS.demoOrgId,
            }),
        };
        replay = { consumeOnce: jest.fn().mockResolvedValue(true) };
        sandboxes = { signIn: jest.fn().mockResolvedValue(RESULT) };
        service = new DemoEverIdSignInService(
            SETTINGS,
            oidc as never,
            seal,
            replay as never,
            sandboxes as never,
        );
        jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => jest.restoreAllMocks());

    /** A started sign-in: its transaction and the parameters the door got. */
    function started() {
        const { authorizationUrl, transaction } = service.start();
        const url = new URL(authorizationUrl);
        return { url, transaction, state: url.searchParams.get('state')! };
    }

    async function status(promise: Promise<unknown>): Promise<[number, unknown]> {
        const error = await promise.then(
            () => null,
            (e) => e,
        );
        if (!(error instanceof HttpException)) throw error ?? new Error('expected a refusal');
        return [error.getStatus(), (error.getResponse() as { code?: unknown }).code];
    }

    describe('start', () => {
        it('sends the browser to the door with the demo client, the four scopes and PKCE S256', () => {
            const { url } = started();
            expect(`${url.origin}${url.pathname}`).toBe('https://demo.ever.co/auth/demo/login');
            expect(url.searchParams.get('client_id')).toBe(SETTINGS.clientId);
            expect(url.searchParams.get('redirect_uri')).toBe(SETTINGS.redirectUri);
            expect(url.searchParams.get('response_type')).toBe('code');
            expect(url.searchParams.get('scope')).toBe(
                'openid profile email urn:zitadel:iam:user:resourceowner',
            );
            expect(url.searchParams.get('code_challenge_method')).toBe('S256');
        });

        it('keeps the verifier and nonce in the sealed transaction, never in the address', () => {
            const { url, transaction } = started();
            const txn = seal.unseal<DemoEverIdTransaction>('demoTxn', transaction);

            expect(txn.state).toBe(url.searchParams.get('state'));
            expect(txn.nonce).toBe(url.searchParams.get('nonce'));
            expect(url.searchParams.get('code_challenge')).toBe(
                createHash('sha256').update(txn.codeVerifier).digest('base64url'),
            );
            expect(url.toString()).not.toContain(txn.codeVerifier);
            expect(transaction).not.toContain(txn.state);
        });

        it('seals a kind of its own: a demo transaction is no regular Ever ID transaction', () => {
            const { transaction } = started();
            expect(() => seal.unseal('txn', transaction)).toThrow();
        });
    });

    describe('complete', () => {
        it("finishes with the visitor's sandbox, from the verified issuer and subject only", async () => {
            const { transaction, state } = started();
            const txn = seal.unseal<DemoEverIdTransaction>('demoTxn', transaction);

            await expect(
                service.complete(
                    { code: 'the-code', state, iss: SETTINGS.issuer, transaction },
                    META,
                ),
            ).resolves.toEqual(RESULT);

            expect(oidc.redeem).toHaveBeenCalledWith({
                code: 'the-code',
                codeVerifier: txn.codeVerifier,
                nonce: txn.nonce,
            });
            expect(replay.consumeOnce).toHaveBeenCalledWith('demo-txn', state, 600);
            expect(sandboxes.signIn).toHaveBeenCalledWith(
                { issuer: SETTINGS.issuer, subject: 'visitor-1' },
                META,
            );
        });

        it('refuses a transaction that does not unseal, before Ever ID is asked', async () => {
            const { state } = started();
            expect(
                await status(service.complete({ code: 'c', state, transaction: 'forged' }, META)),
            ).toEqual([400, 'transaction_invalid']);
            expect(oidc.redeem).not.toHaveBeenCalled();
            expect(sandboxes.signIn).not.toHaveBeenCalled();
        });

        it('refuses a regular Ever ID transaction', async () => {
            const regular = seal.seal('txn', { state: 's', nonce: 'n', codeVerifier: 'v' });
            expect(
                await status(
                    service.complete({ code: 'c', state: 's', transaction: regular }, META),
                ),
            ).toEqual([400, 'transaction_invalid']);
            expect(oidc.redeem).not.toHaveBeenCalled();
        });

        it("refuses a state that is not the transaction's", async () => {
            const { transaction } = started();
            expect(
                await status(service.complete({ code: 'c', state: 'other', transaction }, META)),
            ).toEqual([400, 'transaction_invalid']);
            expect(oidc.redeem).not.toHaveBeenCalled();
        });

        it('refuses an iss that is not the issuer (RFC 9207)', async () => {
            const { transaction, state } = started();
            expect(
                await status(
                    service.complete(
                        { code: 'c', state, iss: 'https://auth.ever.co', transaction },
                        META,
                    ),
                ),
            ).toEqual([400, 'transaction_invalid']);
            expect(oidc.redeem).not.toHaveBeenCalled();
        });

        it('takes a callback without iss, as the regular Ever ID sign-in does: the token is still bound to the issuer', async () => {
            // One provider only (no mix-up to defend), the code is redeemed at the configured
            // issuer's token endpoint, and the ID token's own `iss` is verified there.
            const { transaction, state } = started();
            await expect(
                service.complete({ code: 'c', state, transaction }, META),
            ).resolves.toEqual(RESULT);
            expect(oidc.redeem).toHaveBeenCalledTimes(1);
        });

        it('refuses a transaction used before', async () => {
            replay.consumeOnce.mockResolvedValue(false);
            const { transaction, state } = started();
            expect(await status(service.complete({ code: 'c', state, transaction }, META))).toEqual(
                [400, 'transaction_invalid'],
            );
            expect(oidc.redeem).not.toHaveBeenCalled();
        });

        it('refuses anyone outside ever-demo with 403, and makes no sandbox', async () => {
            oidc.redeem.mockRejectedValue(new DemoEverIdTokenError('notDemoPerson'));
            const { transaction, state } = started();
            expect(await status(service.complete({ code: 'c', state, transaction }, META))).toEqual(
                [403, 'transaction_invalid'],
            );
            expect(sandboxes.signIn).not.toHaveBeenCalled();
        });

        it('refuses a code or token Ever ID did not back with 401', async () => {
            for (const code of [
                'codeRefused',
                'badSignature',
                'badNonce',
                'badAudience',
            ] as const) {
                oidc.redeem.mockRejectedValueOnce(new DemoEverIdTokenError(code));
                const { transaction, state } = started();
                expect([
                    code,
                    ...(await status(service.complete({ code: 'c', state, transaction }, META))),
                ]).toEqual([code, 401, 'transaction_invalid']);
            }
            expect(sandboxes.signIn).not.toHaveBeenCalled();
        });

        it('answers 503 when Ever ID cannot be reached', async () => {
            oidc.redeem.mockRejectedValue(new DemoEverIdUnavailableError('token'));
            const { transaction, state } = started();
            expect(await status(service.complete({ code: 'c', state, transaction }, META))).toEqual(
                [503, 'provider_unavailable'],
            );
            expect(sandboxes.signIn).not.toHaveBeenCalled();
        });
    });
});
