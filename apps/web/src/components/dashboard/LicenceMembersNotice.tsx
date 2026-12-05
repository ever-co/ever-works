'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { ExternalLink, Users, X } from 'lucide-react';
import type { EverLicenceSummaryView } from '@ever-works/contracts';
import { Link, usePathname } from '@/i18n/navigation';
import {
    dismissedLicenceNotice,
    licenceNoticeStorageKey,
    licenceSectionHref,
    visibleLicenceNotice,
} from '@/lib/ever-platform/licence-suggestions';
import { everPageUrl, openEverPage } from '@/lib/ever-platform/open-ever-page';
import { setStored, useStored } from '@/lib/ever-platform/use-stored';
import { LicenceNoticeText } from './LicenceNoticeText';

/** The notice's one action reads as a link, whether it is a button or a link. */
const ACTION = 'underline underline-offset-2 hover:no-underline';

/** Where an owner or an administrator manages the installation and its people. */
const ADMIN_AREA = ['/settings', '/admin', '/teams'];

export function isAdminArea(pathname: string): boolean {
    return ADMIN_AREA.some((root) => pathname === root || pathname.startsWith(`${root}/`));
}

/**
 * The members notice of a self-hosted installation: one line, for its owners
 * and administrators only, in the pages where they manage it, when it has more
 * members than its licence covers (or, with no licence, more than a licence
 * includes).
 *
 * **A suggestion, never a gate.** Nothing is held back while it shows or after
 * it is dismissed, and it counts down to nothing. So it is not styled as a
 * warning: the amber strips of this shell mean "something here is not working"
 * or "act before this runs out", and neither is true here.
 *
 * - `summary` is `null` for everyone the API gives no summary to (a regular
 *   member, a temporary account, an installation operated by Ever), and then
 *   nothing renders.
 * - Dismissing it is kept in this browser, per person. It returns no sooner
 *   than 30 days later, and only when the gap has grown.
 * - Its one action is a button that opens Ever's page in a new tab
 *   (`openEverPage`): where members are added for a licence that covers too
 *   few, the list of licences with no licence. It is not a link: a self-hosted
 *   installation renders no link to an Ever host. Where the summary carries no
 *   address a browser may open, the action is a link to the Licence section of
 *   Settings → Ever Platform instead, inside this installation.
 * - The action looks as it did as a link, and Dismiss stays the same one
 *   press: neither weighs more than before.
 *
 * Nothing renders until `localStorage` has been read (`useStored`), so a person
 * who dismissed it never sees it flash, and the server render and the first
 * client render agree.
 */
export function LicenceMembersNotice({
    summary,
    userId,
}: {
    summary: EverLicenceSummaryView | null;
    userId: string;
}) {
    const t = useTranslations('dashboard.licenceNotice');
    const pathname = usePathname();
    const stored = useStored(licenceNoticeStorageKey(userId));
    // Hides it at once even where the browser refuses to store anything.
    const [closed, setClosed] = useState(false);

    // `undefined`: the browser's storage has not been read yet.
    const notice = stored === undefined || closed ? null : visibleLicenceNotice(summary, stored);
    if (!summary || !notice || !isAdminArea(pathname)) return null;

    const dismiss = () => {
        setClosed(true);
        setStored(licenceNoticeStorageKey(userId), dismissedLicenceNotice(notice));
    };

    const actionLabel = notice.kind === 'over_licence' ? t('addMembers') : t('seeLicences');
    // Ever's page for this notice, or `null`: not an address a browser may open.
    const everPage = everPageUrl(
        notice.kind === 'over_licence' ? summary.links?.addMembers : summary.links?.pricing,
    );

    return (
        <div
            role="status"
            data-testid="licence-members-notice"
            data-kind={notice.kind}
            className="flex items-start gap-3 border-b border-border dark:border-border-dark bg-surface-secondary dark:bg-surface-secondary-dark/40 px-4 py-2.5 text-sm text-text dark:text-text-dark"
        >
            <Users
                className="mt-0.5 h-4 w-4 shrink-0 text-text-muted dark:text-text-muted-dark"
                aria-hidden="true"
            />
            <p className="min-w-0 flex-1">
                <LicenceNoticeText
                    notice={notice}
                    leadClassName="font-medium"
                    detailClassName="text-text-secondary dark:text-text-secondary-dark"
                />{' '}
                {everPage !== null ? (
                    <button
                        type="button"
                        onClick={() => openEverPage(everPage)}
                        data-testid="licence-members-notice-action"
                        className={`inline-flex cursor-pointer items-center gap-1 ${ACTION}`}
                    >
                        {actionLabel}
                        <ExternalLink className="h-3 w-3" aria-hidden="true" />
                        <span className="sr-only">{t('opensInNewTab')}</span>
                    </button>
                ) : (
                    <Link
                        href={licenceSectionHref(summary)}
                        data-testid="licence-members-notice-action"
                        className={ACTION}
                    >
                        {actionLabel}
                    </Link>
                )}
            </p>
            <button
                type="button"
                onClick={dismiss}
                aria-label={t('dismiss')}
                data-testid="licence-members-notice-dismiss"
                className="shrink-0 rounded p-1 hover:bg-surface-tertiary dark:hover:bg-white/10"
            >
                <X className="h-4 w-4" aria-hidden="true" />
            </button>
        </div>
    );
}
