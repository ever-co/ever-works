import type { Page, Request } from '@playwright/test';

/**
 * A timeline of the server-action round trips a page makes, for failure messages.
 *
 * Next runs a page's server actions ONE AT A TIME: an action the test is waiting
 * for is only sent once every action queued before it has answered. A dashboard
 * page queues several on load (inbox and notification counts, runner status, the
 * chat's provider list and conversations, ...), and pollers add more every 30 s,
 * so a wait on one action's round trip is really a wait on the whole queue. When
 * such a wait times out, this says which action was still in flight, and for
 * how long, instead of only "Timeout exceeded".
 */
export function trackServerActions(page: Page): { summary: () => string } {
    const startedAt = Date.now();
    const rows: { request: Request; start: number; end?: number; outcome?: string }[] = [];

    page.on('request', (request) => {
        if (request.method() === 'POST' && request.headers()['next-action']) {
            rows.push({ request, start: Date.now() - startedAt });
        }
    });
    const settle = (request: Request, outcome: string) => {
        const row = rows.find((candidate) => candidate.request === request);
        if (row && row.end === undefined) {
            row.end = Date.now() - startedAt;
            row.outcome = outcome;
        }
    };
    page.on('requestfinished', (request) => {
        void request
            .response()
            .then((response) => settle(request, String(response?.status() ?? 'no response')))
            .catch(() => settle(request, 'finished'));
    });
    page.on('requestfailed', (request) =>
        settle(request, `failed: ${request.failure()?.errorText ?? 'unknown'}`),
    );

    return {
        summary: () => {
            const now = Date.now() - startedAt;
            const lines = rows.map(({ request, start, end, outcome }) => {
                const id = request.headers()['next-action']?.slice(0, 12) ?? '?';
                return end === undefined
                    ? `  ${id}  sent at ${start} ms, STILL IN FLIGHT after ${now - start} ms`
                    : `  ${id}  ${start} -> ${end} ms (${end - start} ms) ${outcome}`;
            });
            return [
                `Server actions over the last ${now} ms (Next sends them one at a time):`,
                ...(lines.length > 0 ? lines : ['  none']),
            ].join('\n');
        },
    };
}
