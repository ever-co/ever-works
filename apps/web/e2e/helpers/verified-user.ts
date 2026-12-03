import type { APIRequestContext } from '@playwright/test';
import { API_BASE, authedHeaders, registerUserViaAPI, type RegisteredUser } from './api';
import { MAILHOG_URL, decodeQuotedPrintable, headerOf, type MailhogMessage } from './mailhog';

/**
 * Registered users whose email is verified, the way a real person verifies it:
 * register, open the "Confirm your … account" mail, follow its link.
 *
 * Why this exists. Since #3314/#3323 the API adds someone to a Work by email
 * (`POST /api/works/:id/members`) only when that account's email is verified;
 * otherwise it answers 400 `InviteeEmailNotVerified`, so a squatter who
 * registered someone else's address can't be handed their Work. A user from
 * {@link registerUserViaAPI} is unverified (the e2e API runs with
 * `REQUIRE_EMAIL_VERIFICATION=false`, so it still gets a session), which made
 * every spec that adds a freshly registered user as a member fail. Specs that
 * add members register them with {@link registerVerifiedUserViaAPI}.
 *
 * How. The e2e workflow runs a MailHog service (`MAILHOG_URL`). Registration
 * mails the raw verification token; the DB stores only its hash, so the mail is
 * the one place to read it. We search MailHog for mail to the user, try each
 * 64-hex token in it against `POST /api/auth/verify-email` (a token from any
 * other mail is simply refused with 400), and stop at the first 200. If no mail
 * arrived in time, `POST /api/auth/send-verification` (the signed-in resend)
 * mails a fresh token and we look once more. The product rule is untouched:
 * the account is verified through the same endpoint the mail link uses.
 */

/** The verification link ends in `token=<32 random bytes as hex>`. */
const TOKEN_IN_LINK_RE = /token=([a-f0-9]{64})/gi;
/** Subject of the verification mail (`Confirm your ${appName} account`). */
const VERIFICATION_SUBJECT_RE = /confirm your/i;

interface MailhogSearchResponse {
    items?: MailhogMessage[];
}

/**
 * Every 64-hex token in the verification mails sent to `email`, newest mail first.
 * Bodies are read both raw and quoted-printable decoded: a QP soft line break can
 * split the token in the raw body, and decoding a body that is not QP can corrupt
 * it, so both readings are kept (a wrong candidate only costs a refused verify).
 */
async function verificationTokensFor(request: APIRequestContext, email: string): Promise<string[]> {
    const res = await request.get(
        `${MAILHOG_URL}/api/v2/search?kind=to&query=${encodeURIComponent(email)}&limit=50`,
    );
    if (!res.ok()) return [];
    const items = ((await res.json()) as MailhogSearchResponse).items ?? [];
    const wanted = email.toLowerCase();
    const mine = items
        .filter((m) => m.To?.some((t) => `${t.Mailbox}@${t.Domain}`.toLowerCase() === wanted))
        .filter((m) => VERIFICATION_SUBJECT_RE.test(headerOf(m, 'Subject') ?? ''))
        .sort((a, b) => Date.parse(b.Created) - Date.parse(a.Created));
    const tokens: string[] = [];
    for (const message of mine) {
        const raw = message.Content?.Body ?? '';
        for (const body of [raw, decodeQuotedPrintable(raw)]) {
            for (const match of body.matchAll(TOKEN_IN_LINK_RE)) {
                const token = match[1].toLowerCase();
                if (!tokens.includes(token)) tokens.push(token);
            }
        }
    }
    return tokens;
}

/** Try each token until the API accepts one. Returns true once the email is verified. */
async function tryTokens(request: APIRequestContext, tokens: string[]): Promise<boolean> {
    for (const token of tokens) {
        const res = await request.post(`${API_BASE}/api/auth/verify-email`, { data: { token } });
        if (res.ok()) return true;
    }
    return false;
}

async function pollAndVerify(
    request: APIRequestContext,
    email: string,
    timeoutMs: number,
): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    const tried = new Set<string>();
    while (Date.now() < deadline) {
        const fresh = (await verificationTokensFor(request, email)).filter((t) => !tried.has(t));
        if (await tryTokens(request, fresh)) return true;
        fresh.forEach((t) => tried.add(t));
        await new Promise((r) => setTimeout(r, 300));
    }
    return false;
}

/**
 * Verify `user`'s email through its verification mail. Throws when MailHog is not
 * reachable or no working token arrives, so a spec fails at the setup step with
 * the reason instead of at a later 400.
 */
export async function verifyEmailViaMailbox(
    request: APIRequestContext,
    user: Pick<RegisteredUser, 'email' | 'access_token'>,
    options: { timeoutMs?: number } = {},
): Promise<void> {
    const timeoutMs = options.timeoutMs ?? 15_000;
    const probe = await request
        .get(`${MAILHOG_URL}/api/v2/messages?limit=1`)
        .then((r) => r.ok())
        .catch(() => false);
    if (!probe) {
        throw new Error(
            `verifyEmailViaMailbox: MailHog is not reachable at ${MAILHOG_URL}; it is needed to verify ${user.email} (set MAILHOG_URL, as e2e.yml does).`,
        );
    }
    if (await pollAndVerify(request, user.email, timeoutMs)) return;

    // The registration mail did not arrive (or its token was rotated): ask for a new one.
    const resend = await request.post(`${API_BASE}/api/auth/send-verification`, {
        headers: authedHeaders(user.access_token),
    });
    if (resend.ok() && (await pollAndVerify(request, user.email, timeoutMs))) return;
    throw new Error(
        `verifyEmailViaMailbox: no working verification token for ${user.email} in MailHog after ${
            (2 * timeoutMs) / 1000
        } s (send-verification answered ${resend.status()}).`,
    );
}

/**
 * {@link registerUserViaAPI}, then verify the new account's email. Use it for any
 * user a spec adds to a Work by email (direct add, `POST /api/works/:id/members`).
 * The returned session token is the registration one; verifying does not revoke it.
 */
export async function registerVerifiedUserViaAPI(
    request: APIRequestContext,
    overrides: Partial<{ name: string; email: string; password: string }> = {},
): Promise<RegisteredUser> {
    const user = await registerUserViaAPI(request, overrides);
    await verifyEmailViaMailbox(request, user);
    return user;
}
