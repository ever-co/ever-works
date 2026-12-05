'use client';

import { useState } from 'react';
import { Link2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
    connectCardStorageKey,
    type ConnectSuggestion,
} from '@/lib/ever-platform/licence-suggestions';
import { setStored, useStored } from '@/lib/ever-platform/use-stored';

/**
 * Both buttons get the same outline, so neither reads as the answer the setup
 * wants; the wizard's own filled "Next" stays the one primary action.
 */
const EQUAL_WEIGHT = 'border border-border dark:border-border-dark';

export interface ConnectEverPlatformCardProps {
    /**
     * `null` for everyone who has nothing to connect: a regular member, an
     * installation operated by Ever, one that is already connected. Then the
     * card does not render.
     */
    readonly suggestion: ConnectSuggestion | null | undefined;
    /** "Not now": the setup goes on at once. */
    readonly onNotNow: () => void;
}

/**
 * The one optional card of the setup wizard on a self-hosted installation:
 * "Connect to Ever Platform", what connecting gives, and two buttons of the
 * same weight, **Connect** and **Not now**.
 *
 * Nothing depends on the answer. There is no licence key to enter, "Not now"
 * continues the setup at once and the card is not shown to that person again
 * (kept in this browser), and an installation that never connects works in
 * full. "Connect" opens Settings → Ever Platform in a new tab, so the setup
 * stays where it was; that page has the form for a connect code, or says how
 * the operator switches connecting on.
 *
 * Hidden until `localStorage` has been read (`useStored`), so a person who
 * answered "Not now" never sees it flash.
 */
export function ConnectEverPlatformCard({ suggestion, onNotNow }: ConnectEverPlatformCardProps) {
    const key = connectCardStorageKey(suggestion?.userId ?? '');
    const stored = useStored(key);
    // Hides it at once even where the browser refuses to store anything.
    const [closed, setClosed] = useState(false);

    // `undefined`: the browser's storage has not been read yet.
    if (!suggestion || stored === undefined || stored === '1' || closed) return null;

    const notNow = () => {
        setClosed(true);
        setStored(key, '1');
        onNotNow();
    };

    return (
        <div
            className="rounded-xl border border-border dark:border-border-dark bg-surface dark:bg-surface-dark p-5"
            data-testid="connect-ever-platform-card"
        >
            <div className="flex items-start gap-3">
                <Link2
                    className="mt-0.5 h-4 w-4 shrink-0 text-text-secondary dark:text-text-secondary-dark"
                    aria-hidden="true"
                />
                <div className="min-w-0">
                    <p className="text-sm font-semibold text-text dark:text-text-dark">
                        Connect to Ever Platform{' '}
                        <span className="font-normal text-text-muted dark:text-text-muted-dark">
                            (optional)
                        </span>
                    </p>
                    <p className="mt-1 text-sm text-text-muted dark:text-text-muted-dark">
                        Work with other organizations, get a public profile and handle, free credits
                        and Ever ID sign-in, and keep licences and members in one place. Ever Works
                        works in full without it, and you can connect later from Settings.
                    </p>
                    {suggestion.needsOperator ? (
                        <p
                            className="mt-1 text-sm text-text-muted dark:text-text-muted-dark"
                            data-testid="connect-ever-platform-operator"
                        >
                            Connecting is switched on by this installation&apos;s operator. Settings
                            shows how.
                        </p>
                    ) : null}
                    <div className="mt-4 flex flex-wrap items-center gap-2">
                        <Button
                            href={suggestion.href}
                            target="_blank"
                            variant="ghost"
                            size="sm"
                            className={EQUAL_WEIGHT}
                        >
                            Connect
                        </Button>
                        <Button
                            variant="ghost"
                            size="sm"
                            className={EQUAL_WEIGHT}
                            onClick={notNow}
                            data-testid="connect-ever-platform-not-now"
                        >
                            Not now
                        </Button>
                    </div>
                </div>
            </div>
        </div>
    );
}
