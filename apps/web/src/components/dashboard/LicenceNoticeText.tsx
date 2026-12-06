'use client';

import { useTranslations } from 'next-intl';
import type { EverLicenceNotice } from '@ever-works/contracts';

/**
 * The words of the members notice, the same in the notice and in the Licence
 * section of Settings → Ever Platform: the count first, then what a licence
 * covers and what a further member costs.
 */
export function LicenceNoticeText({
    notice,
    leadClassName,
    detailClassName,
}: {
    notice: EverLicenceNotice;
    /** The count (the notice sets it apart; the card does not). */
    leadClassName?: string;
    /** What a licence covers and what a member costs. */
    detailClassName?: string;
}) {
    const t = useTranslations('dashboard.licenceNotice');
    if (notice.kind === 'over_licence') {
        return (
            <>
                <span className={leadClassName}>
                    {t('overLicence', { used: notice.used, covered: notice.covered })}
                </span>{' '}
                <span className={detailClassName}>
                    {t('overLicenceDetail', {
                        gap: notice.gap,
                        price: notice.pricePerMemberUsd,
                    })}
                </span>
            </>
        );
    }
    return (
        <>
            <span className={leadClassName}>{t('noLicence', { used: notice.used })}</span>{' '}
            <span className={detailClassName}>
                {t('noLicenceDetail', {
                    included: notice.included,
                    price: notice.pricePerMemberUsd,
                })}
            </span>
        </>
    );
}
