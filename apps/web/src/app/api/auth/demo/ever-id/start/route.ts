import { NextRequest, NextResponse } from 'next/server';
import { getLocale } from 'next-intl/server';
import { getPathname } from '@/i18n/navigation';
import { demoEverIdAPI } from '@/lib/api/demo-ever-id';
import { EverIdRequestError, toEverIdFailure } from '@/lib/api/ever-id';
import { getAuthFromCookie } from '@/lib/auth';
import { isDemoEverIdEnabled, setDemoEverIdTransaction } from '@/lib/auth/demo-ever-id';
import { everIdErrorPageHref } from '@/lib/auth/ever-id';
import { isEverIdStartNavigation } from '@/lib/auth/ever-id-start';
import { ROUTES } from '@/lib/constants';
import { getDemoConfig } from '@/lib/feature-flags/demo';

/**
 * Demo mode — the link a demo.ever.co visitor follows into this demo with their throwaway
 * Ever ID user ("Open Ever Works" on the Ever platform demo):
 *
 *     GET /api/auth/demo/ever-id/start
 *
 * The API mints the `state`, the nonce and the PKCE pair (`POST /auth/demo/ever-id/authorize`),
 * the sealed transaction is kept in this browser's demo cookie, and the browser goes to the
 * demo portal's door (`https://demo.ever.co/auth/demo/login`), which signs the visitor in at
 * Ever ID and sends the code back to the Ever ID callback route. One more way into the demo:
 * "Start the demo" and the operators' sign-in are unchanged.
 *
 * | Request                                      | Answer                                   |
 * | -------------------------------------------- | ---------------------------------------- |
 * | switch off (`DEMO_EVER_ID_ENABLED`, default) | `404`, nothing read, nothing called      |
 * | not a top-level `GET` navigation             | `404`, nothing called                    |
 * | any other method                             | `404`, nothing called                    |
 * | this web is not a demo                       | `404`                                    |
 * | already signed in                            | the dashboard, no new authorization      |
 * | signed out                                   | the door, with the authorization request |
 * | the API has no demo sign-in (`404`)          | `404`                                    |
 * | the sign-in cannot start (limit, outage)     | the auth error page, with a code only    |
 *
 * Safe as a cross-site link, as the regular start address is (`app/api/auth/ever-id/start`):
 * it signs nobody in by itself (that takes the visitor's own sign-in at the door and the
 * callback's checks against this browser's cookie), nothing loaded in the background starts a
 * transaction, and every answer is `Cache-Control: no-store` with the sign-in page's
 * Referrer-Policy.
 */

export const dynamic = 'force-dynamic';

const RESPONSE_HEADERS = {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
} as const;

function notFound(): NextResponse {
    return new NextResponse(null, { status: 404, headers: RESPONSE_HEADERS });
}

function redirectTo(location: string): NextResponse {
    return new NextResponse(null, {
        status: 307,
        headers: { ...RESPONSE_HEADERS, Location: location },
    });
}

/** The door's address the API returned: always https (the API refuses any other door). */
function toDoorUrl(value: unknown): string {
    if (typeof value === 'string') {
        try {
            const url = new URL(value);
            if (url.protocol === 'https:') {
                return url.href;
            }
        } catch {
            // fall through
        }
    }
    throw new Error('Demo Ever ID answered without a usable door address');
}

export async function GET(request: NextRequest) {
    if (!isDemoEverIdEnabled() || !isEverIdStartNavigation(request)) {
        return notFound();
    }
    if (!(await getDemoConfig()).enabled) {
        return notFound();
    }

    const locale = await getLocale();

    // Already signed in: to the dashboard, and no authorization is started. A check that
    // fails outright reads as signed out, so the visitor signs in, which is always safe.
    if (await getAuthFromCookie().catch(() => null)) {
        return redirectTo(getPathname({ locale, href: ROUTES.DASHBOARD }));
    }

    let doorUrl: string;
    try {
        const response = await demoEverIdAPI.authorize();
        doorUrl = toDoorUrl(response.authorizationUrl);
        await setDemoEverIdTransaction(response.transaction);
    } catch (error) {
        // The API's demo sign-in is off (its own switch, or not a demo): no address here either.
        if (error instanceof EverIdRequestError && error.status === 404) {
            return notFound();
        }
        console.error(
            'Demo Ever ID sign-in could not start:',
            error instanceof EverIdRequestError ? error.message : error,
        );
        const failure = toEverIdFailure(error, 'provider_unavailable');
        return redirectTo(
            getPathname({
                locale,
                href: everIdErrorPageHref(failure.code, failure.retryAfterSeconds),
            }),
        );
    }

    return redirectTo(doorUrl);
}

/** A link: a `GET` and nothing else. Every other method gets the `404` of an unknown path. */
async function notALink(): Promise<NextResponse> {
    return notFound();
}

export const POST = notALink;
export const PUT = notALink;
export const PATCH = notALink;
export const DELETE = notALink;
export const OPTIONS = notALink;
