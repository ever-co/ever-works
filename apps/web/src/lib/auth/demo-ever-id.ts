import 'server-only';
import type { ResponseCookie } from 'next/dist/compiled/@edge-runtime/cookies';
import { cookies } from 'next/headers';
import { EVER_ID_LIMITS } from '@ever-works/contracts';
import { hostOnlyCookieName, isPublicUrlHttps } from './cookies';

/**
 * Demo mode — "Continue with your demo.ever.co visitor": a visitor of the Ever platform demo
 * signs in to this demo with their throwaway Ever ID user, through the demo portal's door
 * (the API's `demo/ever-id`, docs/guides/demo-mode.md).
 *
 * The web's part is two routes: `GET /api/auth/demo/ever-id/start` sends the browser to the
 * door, and the Ever ID callback route (`/api/auth/ever-id/callback`, the redirect URI of the
 * demo's Ever ID client) finishes a sign-in this browser started there. Both act only when the
 * switch below is on; off (the default), the start route answers 404 and the callback route is
 * exactly the regular Ever ID callback.
 *
 * One more way into a demo: "Start the demo" and the operators' sign-in are unchanged.
 */

type Env = Readonly<Record<string, string | undefined>>;

/** The web's switch (server-side only, never `NEXT_PUBLIC_`): `true`, any case, trimmed. */
export const DEMO_EVER_ID_SWITCH = 'DEMO_EVER_ID_ENABLED';

export function isDemoEverIdEnabled(env: Env = process.env): boolean {
    return env[DEMO_EVER_ID_SWITCH]?.trim().toLowerCase() === 'true';
}

/**
 * The API's sealed transaction of a demo sign-in, kept from the start route to the callback.
 * Its own cookie, apart from the regular sign-in's `ew_everid_txn`, so the callback knows
 * which sign-in it is finishing. HttpOnly, SameSite=Lax (the door's redirect back is a
 * top-level GET), `__Host-` on HTTPS, Path `/`, 600 seconds; cleared at the callback on every
 * path.
 */
export const DEMO_EVER_ID_TXN_COOKIE = 'ew_demo_everid_txn';

/** The largest value written: a browser silently drops a cookie over 4 KB. */
const MAX_VALUE_LENGTH = 4_000;

function cookieOptions(): Partial<ResponseCookie> {
    return {
        httpOnly: true,
        secure: isPublicUrlHttps(),
        sameSite: 'lax',
        path: '/',
        maxAge: EVER_ID_LIMITS.transactionTtlSeconds,
    };
}

/** Remember the transaction of a demo sign-in this browser starts. */
export async function setDemoEverIdTransaction(transaction: string): Promise<void> {
    if (!transaction || transaction.length > MAX_VALUE_LENGTH) {
        throw new Error('Demo Ever ID transaction does not fit a cookie');
    }
    const cookieStore = await cookies();
    cookieStore.set(hostOnlyCookieName(DEMO_EVER_ID_TXN_COOKIE), transaction, cookieOptions());
}

/** The transaction of a demo sign-in this browser started, or `null`; cleared either way. */
export async function takeDemoEverIdTransaction(): Promise<string | null> {
    const cookieStore = await cookies();
    const name = hostOnlyCookieName(DEMO_EVER_ID_TXN_COOKIE);
    const value = cookieStore.get(name)?.value || null;
    if (value !== null) {
        const { httpOnly, secure, sameSite, path } = cookieOptions();
        cookieStore.delete({ name, httpOnly, secure, sameSite, path });
    }
    return value;
}
