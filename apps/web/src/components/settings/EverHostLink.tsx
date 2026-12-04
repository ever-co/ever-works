'use client';

import { useSyncExternalStore, type ReactNode } from 'react';
import { ExternalLink } from 'lucide-react';
import { isEverHostedDeployment } from '@/lib/about-info';

const noSubscription = () => () => {};
const everHostedHere = () => isEverHostedDeployment(window.location.origin);
const notOnTheServer = () => false;

/**
 * Whether this page runs on Ever's own hosted Ever Works (`*.ever.works`).
 * `false` on the server and during hydration, then the browser's answer, so
 * the server render and the first client render agree.
 */
export function useEverHostedDeployment(): boolean {
    return useSyncExternalStore(noSubscription, everHostedHere, notOnTheServer);
}

interface EverHostLinkProps {
    /** An address on an Ever host (docs.ever.works, app.ever.co). */
    href: string;
    children: ReactNode;
    /** What a self-hosted install shows instead: plain text, or nothing. */
    fallback?: ReactNode;
    testId?: string;
}

/**
 * A link to an Ever host that is a link only on Ever's own hosted app. A
 * self-hosted install renders `fallback` instead, with no address in the
 * page: the egress audit's browser leg fails on a new link to an Ever host,
 * and its DOM baseline may only shrink (`tools/egress-audit/README.md`). The
 * audit's `loaded_off` mode loads Ever Connect, so Settings → Ever Platform
 * shows these panels there.
 */
export function EverHostLink({ href, children, fallback = null, testId }: EverHostLinkProps) {
    const everHosted = useEverHostedDeployment();
    if (!everHosted) return <>{fallback}</>;
    return (
        <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 underline"
            data-testid={testId}
        >
            {children}
            <ExternalLink className="w-3 h-3" aria-hidden="true" />
        </a>
    );
}
