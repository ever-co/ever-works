'use client';

import { useId } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Copy, ExternalLink, ScrollText } from 'lucide-react';
import {
    EVER_LICENCE_EXTRA_MEMBER_MONTHLY_USD,
    EVER_LICENCE_INCLUDED_MEMBERS,
    everLicenceNoticeOf,
    type EverAiSummaryView,
    type EverLicenceSummaryView,
} from '@ever-works/contracts';
import { Button } from '@/components/ui/button';
import { LicenceNoticeText } from '@/components/dashboard/LicenceNoticeText';
import { connectionSectionHref } from '@/lib/ever-platform/licence-suggestions';
import { everPageUrl, openEverPage } from '@/lib/ever-platform/open-ever-page';
import { EverHostLink } from './EverHostLink';

/** The outline of a button that is not the section's one filled button. */
const OUTLINE = 'border border-border dark:border-border-dark';

/**
 * Settings → Ever Platform → Licence, on a self-hosted installation, for its
 * owners and administrators (`GET /api/ever-connect/licence-summary`; a regular
 * member gets no summary and the page shows no section).
 *
 * **It only informs.** Whether the installation is connected to Ever Platform,
 * the licence its entitlement document names, and how many members it has next
 * to how many the licence covers. Nothing on the installation depends on any of
 * it: there is no key to enter, nothing to confirm and no state in which
 * something stops working.
 *
 * The two addresses on Ever hosts (where members are added, and the list of
 * licences) are shown as text, each with **Open**, a button that opens it in a
 * new tab (`openEverPage`), and a small copy button for a person who opens it
 * from another computer. Neither is a link: a self-hosted installation renders
 * no link to an Ever host (the egress audit's browser leg,
 * `tools/egress-audit/README.md`). `EverHostLink` makes them links on Ever's
 * own hosted app only.
 *
 * With Ever AI switched on, one more row: the credits a month the plan includes
 * for it and, when it is not used right now, why ({@link EverAiRow}).
 *
 * At most one button of the section is filled, the step its state suggests:
 * **Connect to Ever Platform** where the person can connect, **Open** next to
 * "Add members" with more members than the licence covers, **Open** next to
 * "See licences" on a connected installation with no licence. The others are
 * outlined.
 */
export function EverPlatformLicenceCard({ summary }: { summary: EverLicenceSummaryView }) {
    const t = useTranslations('dashboard.settings.everPlatform.licence');
    const headingId = useId();
    const notice = everLicenceNoticeOf(summary);
    const { used, covered } = summary.members;
    const { licence } = summary;
    // `null`: not an address a browser may open, so its row is left out.
    const addMembersUrl =
        summary.connected && licence !== null ? everPageUrl(summary.links.addMembers) : null;
    const pricingUrl = everPageUrl(summary.links.pricing);

    return (
        <section
            id="licence"
            className="space-y-4 scroll-mt-6"
            aria-labelledby={headingId}
            data-testid="ever-platform-licence-card"
            data-state={summary.state}
        >
            <div>
                <h2
                    id={headingId}
                    className="text-xl font-semibold text-text dark:text-text-dark flex items-center gap-2"
                >
                    <ScrollText className="w-5 h-5" aria-hidden="true" />
                    {t('title')}
                </h2>
                <p className="text-sm text-text-muted dark:text-text-muted-dark mt-1 max-w-3xl">
                    {t('description')}
                </p>
            </div>

            <div className="p-4 rounded-lg border border-border dark:border-border-dark space-y-3">
                <dl className="grid grid-cols-1 sm:grid-cols-[12rem_1fr] gap-x-4 gap-y-2 text-sm">
                    <dt className="text-text-muted dark:text-text-muted-dark">{t('connection')}</dt>
                    <dd
                        className="text-text dark:text-text-dark"
                        data-testid="ever-platform-licence-connection"
                    >
                        {summary.connected ? t('connected') : t('notConnected')}
                    </dd>

                    <dt className="text-text-muted dark:text-text-muted-dark">{t('licence')}</dt>
                    <dd
                        className="text-text dark:text-text-dark"
                        data-testid="ever-platform-licence-ids"
                    >
                        {licence === null ? (
                            t('noLicence')
                        ) : licence.ids.length > 0 ? (
                            <ul className="space-y-1">
                                {licence.ids.map((id) => (
                                    <li key={id} className="font-mono text-xs break-all">
                                        {id}
                                    </li>
                                ))}
                            </ul>
                        ) : (
                            t('subscription')
                        )}
                    </dd>

                    {licence !== null && (licence.planCode || licence.tier) ? (
                        <>
                            <dt className="text-text-muted dark:text-text-muted-dark">
                                {t('plan')}
                            </dt>
                            <dd
                                className="text-text dark:text-text-dark"
                                data-testid="ever-platform-licence-plan"
                            >
                                {licence.planCode || licence.tier}
                            </dd>
                        </>
                    ) : null}

                    <dt className="text-text-muted dark:text-text-muted-dark">{t('members')}</dt>
                    <dd className="text-text dark:text-text-dark">
                        <span className="tabular-nums" data-testid="ever-platform-licence-members">
                            {covered === null
                                ? t('membersOnly', { used })
                                : t('membersOf', { used, covered })}
                        </span>
                        <span className="block text-xs text-text-muted dark:text-text-muted-dark">
                            {t('membersCounted')}
                        </span>
                    </dd>

                    {summary.everAi ? <EverAiRow everAi={summary.everAi} /> : null}

                    {addMembersUrl !== null ? (
                        <>
                            <dt className="text-text-muted dark:text-text-muted-dark sm:self-center">
                                {t('addMembers')}
                            </dt>
                            <dd>
                                <EverAddress
                                    url={addMembersUrl}
                                    label={t('addMembers')}
                                    testId="ever-platform-licence-add-members"
                                    filled={summary.state === 'over'}
                                />
                            </dd>
                        </>
                    ) : null}

                    {pricingUrl !== null ? (
                        <>
                            <dt className="text-text-muted dark:text-text-muted-dark sm:self-center">
                                {t('seeLicences')}
                            </dt>
                            <dd>
                                <EverAddress
                                    url={pricingUrl}
                                    label={t('seeLicences')}
                                    testId="ever-platform-licence-pricing"
                                    filled={summary.state === 'no_licence'}
                                />
                            </dd>
                        </>
                    ) : null}
                </dl>

                {notice !== null ? (
                    <p
                        className="text-sm text-text dark:text-text-dark max-w-3xl"
                        data-testid="ever-platform-licence-note"
                    >
                        <LicenceNoticeText notice={notice} />
                    </p>
                ) : licence === null ? (
                    <p
                        className="text-sm text-text-muted dark:text-text-muted-dark max-w-3xl"
                        data-testid="ever-platform-licence-hint"
                    >
                        {t('licenceHint', {
                            included: EVER_LICENCE_INCLUDED_MEMBERS,
                            price: EVER_LICENCE_EXTRA_MEMBER_MONTHLY_USD,
                        })}
                    </p>
                ) : null}

                {summary.connectAction === 'connect' && (
                    <Button href={connectionSectionHref(summary)} variant="secondary" size="sm">
                        {t('connect')}
                    </Button>
                )}
                {summary.connectAction === 'enable_module' && (
                    <p
                        className="text-sm text-text-muted dark:text-text-muted-dark max-w-3xl"
                        data-testid="ever-platform-licence-enable-module"
                    >
                        {t.rich('enableModule', {
                            code: (chunks) => <code className="font-mono text-xs">{chunks}</code>,
                        })}
                    </p>
                )}
                {summary.connectAction === 'ask_admin' && (
                    <p
                        className="text-sm text-text-muted dark:text-text-muted-dark max-w-3xl"
                        data-testid="ever-platform-licence-ask-admin"
                    >
                        {t('askAdmin')}
                    </p>
                )}
            </div>
        </section>
    );
}

/**
 * Ever AI, while the operator switched it on (`EVER_CONNECT_EVER_AI_ENABLED`):
 * the credits a month the plan includes, the balance when it is known (Ever
 * Platform gives an installation none yet), and, when Ever AI is not used right
 * now, why, and that the installation's own AI keys answer instead. Then the
 * last request Ever AI did not answer, when there was one: when, and whether it
 * went to the own keys or failed because Ever Platform debits it.
 */
function EverAiRow({ everAi }: { everAi: EverAiSummaryView }) {
    const t = useTranslations('dashboard.settings.everPlatform.licence');
    const reason = everAi.unavailableReason;
    return (
        <>
            <dt className="text-text-muted dark:text-text-muted-dark">{t('everAi')}</dt>
            <dd className="text-text dark:text-text-dark" data-testid="ever-platform-ever-ai">
                <span className="tabular-nums" data-testid="ever-platform-ever-ai-credits">
                    {everAi.monthlyCredits === null
                        ? t('everAiCreditsUnknown')
                        : t('everAiCredits', { credits: everAi.monthlyCredits })}
                </span>
                {everAi.balance !== null ? (
                    <span
                        className="block tabular-nums"
                        data-testid="ever-platform-ever-ai-balance"
                    >
                        {t('everAiBalance', { balance: everAi.balance })}
                    </span>
                ) : null}
                <span
                    className="block text-xs text-text-muted dark:text-text-muted-dark"
                    data-testid="ever-platform-ever-ai-status"
                    data-reason={reason ?? undefined}
                >
                    {reason !== null
                        ? `${unavailableText(t, reason, everAi.freeLimit)} ${t('everAiOwnKeys')}`
                        : t('everAiAvailable')}
                </span>
                {everAi.lastNotAnswered ? (
                    <span
                        className="block text-xs text-text-muted dark:text-text-muted-dark"
                        data-testid="ever-platform-ever-ai-last-not-answered"
                        data-own-keys={String(everAi.lastNotAnswered.ownKeys)}
                    >
                        {lastNotAnsweredText(t, everAi.lastNotAnswered)}
                    </span>
                ) : null}
            </dd>
        </>
    );
}

/**
 * The last request Ever AI did not answer: when (`YYYY-MM-DD HH:MM` UTC), and
 * that it went to the own keys, or that it failed because Ever Platform debits
 * the call it had started (with the credits, when it said).
 */
function lastNotAnsweredText(
    t: ReturnType<typeof useTranslations>,
    last: NonNullable<EverAiSummaryView['lastNotAnswered']>,
): string {
    const date = new Date(last.at);
    const at = Number.isNaN(date.getTime())
        ? last.at
        : date.toISOString().slice(0, 16).replace('T', ' ');
    if (last.ownKeys) return t('everAiLastOwnKeys', { at });
    return last.credits === null
        ? t('everAiLastFailed', { at })
        : t('everAiLastFailedCredits', { at, credits: last.credits });
}

/**
 * Why Ever AI is not used. A daily allowance of free credits used up says
 * whose (the organization's, its creator's organizations' together, or Ever
 * Platform's), when the allowances start again (`HH:MM` UTC) and that buying
 * credits removes the limit; with no reset, that free credits do not pay for
 * Ever AI there at all. Nothing retries before then.
 */
function unavailableText(
    t: ReturnType<typeof useTranslations>,
    reason: NonNullable<EverAiSummaryView['unavailableReason']>,
    freeLimit: EverAiSummaryView['freeLimit'],
): string {
    if (reason === 'free_daily_limit' && freeLimit) {
        const scope = freeLimit.scope ?? 'organization';
        if (freeLimit.resetsAt === null) return t('everAiFreeCreditsOff', { scope });
        const at = new Date(freeLimit.resetsAt);
        if (!Number.isNaN(at.getTime())) {
            return t('everAiFreeDailyLimitAt', { scope, time: at.toISOString().slice(11, 16) });
        }
    }
    return t(`everAiUnavailable.${reason}`);
}

/**
 * An address on an Ever host (`url`: what `everPageUrl` accepted). Here:
 * **Open** (a button that opens it in a new tab), then its text and a small
 * copy button. A link on Ever's own hosted app.
 *
 * `filled`: this is the step the section's state suggests, so its **Open** is
 * the section's one filled button; otherwise it is outlined.
 */
function EverAddress({
    url,
    label,
    testId,
    filled,
}: {
    url: string;
    label: string;
    testId: string;
    filled: boolean;
}) {
    const t = useTranslations('dashboard.settings.everPlatform.licence');
    const address = url.slice('https://'.length);

    const copy = async () => {
        try {
            await navigator.clipboard.writeText(url);
            toast.success(t('addressCopied'));
        } catch {
            // No clipboard for this page (a browser gives none to a page served
            // over plain http, as many installations inside a network are). The
            // address is text on the page, so say to select it.
            toast.error(t('addressNotCopied'));
        }
    };

    return (
        <EverHostLink
            href={url}
            testId={`${testId}-link`}
            fallback={
                // Open first, so the buttons of the two rows sit in one column
                // whatever the length of the addresses.
                <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <Button
                        variant={filled ? 'secondary' : 'ghost'}
                        size="sm"
                        className={filled ? undefined : OUTLINE}
                        onClick={() => openEverPage(url)}
                        aria-label={t('openAddress', { address })}
                        data-testid={`${testId}-open`}
                    >
                        {t('open')}
                        <ExternalLink className="w-3 h-3" aria-hidden="true" />
                    </Button>
                    <span className="inline-flex min-w-0 items-center gap-1">
                        <span
                            className="min-w-0 font-mono text-xs break-all text-text dark:text-text-dark"
                            data-testid={testId}
                        >
                            {address}
                        </span>
                        <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 shrink-0 p-0"
                            onClick={copy}
                            aria-label={t('copyAddress', { address })}
                            data-testid={`${testId}-copy`}
                        >
                            <Copy className="w-3 h-3" aria-hidden="true" />
                        </Button>
                    </span>
                </span>
            }
        >
            {label}
        </EverHostLink>
    );
}
