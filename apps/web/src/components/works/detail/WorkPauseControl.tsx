'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Pause, Play } from 'lucide-react';
import { toast } from 'sonner';
import { useRouter } from '@/i18n/navigation';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { pauseWorkAction, resumeWorkAction } from '@/app/actions/dashboard/works';

/** Mirrors `works.pauseReason varchar(500)`. */
const PAUSE_REASON_MAX = 500;

interface WorkPauseControlProps {
    workId: string;
    workName: string;
    paused: boolean;
}

/**
 * Work pause — the header's Pause / Resume control.
 *
 * Pause opens a confirmation with an optional note (what is running finishes,
 * nothing new starts); Resume acts at once, because it only restores what the
 * Work did before. Shown to editors and above, the same bar the API enforces.
 */
export function WorkPauseControl({ workId, workName, paused }: WorkPauseControlProps) {
    const t = useTranslations('dashboard.workDetail.pause');
    const router = useRouter();
    const [open, setOpen] = useState(false);
    const [reason, setReason] = useState('');
    const [busy, setBusy] = useState(false);

    const pause = async () => {
        if (busy) return;
        setBusy(true);
        try {
            const res = await pauseWorkAction(workId, reason.trim() || undefined);
            if (!res.success) {
                toast.error(res.error || t('pauseError'));
                return;
            }
            toast.success(t('pausedToast', { name: workName }));
            setOpen(false);
            setReason('');
            router.refresh();
        } finally {
            setBusy(false);
        }
    };

    const resume = async () => {
        if (busy) return;
        setBusy(true);
        try {
            const res = await resumeWorkAction(workId);
            if (!res.success) {
                toast.error(res.error || t('resumeError'));
                return;
            }
            const released = res.result.releasedCount ?? 0;
            toast.success(
                released > 0
                    ? t('resumedToastReleased', { name: workName, count: released })
                    : t('resumedToast', { name: workName }),
            );
            router.refresh();
        } finally {
            setBusy(false);
        }
    };

    const buttonClass =
        'inline-flex h-9 items-center gap-1.5 rounded-lg border border-border dark:border-border-dark px-3 text-xs ' +
        'text-text-secondary dark:text-text-secondary-dark hover:border-primary/40 hover:text-primary ' +
        'dark:hover:text-primary transition-colors disabled:opacity-60';

    if (paused) {
        return (
            <button
                type="button"
                onClick={resume}
                disabled={busy}
                className={buttonClass}
                data-testid="work-resume"
            >
                <Play className="h-3.5 w-3.5" />
                {t('resume')}
            </button>
        );
    }

    const requestClose = (next: boolean) => {
        // Escape and outside clicks must not hide a request in flight.
        if (!next && busy) return;
        setOpen(next);
    };

    return (
        <>
            <button
                type="button"
                onClick={() => setOpen(true)}
                className={buttonClass}
                data-testid="work-pause"
            >
                <Pause className="h-3.5 w-3.5" />
                {t('pause')}
            </button>
            <Dialog open={open} onOpenChange={requestClose}>
                <DialogContent className="max-w-md">
                    <DialogHeader>
                        <DialogTitle className="text-sm font-medium text-text dark:text-text-dark">
                            {t('dialogTitle', { name: workName })}
                        </DialogTitle>
                        <DialogDescription>{t('dialogDescription')}</DialogDescription>
                    </DialogHeader>

                    <label className="flex flex-col gap-2 text-xs text-text-secondary dark:text-text-secondary-dark">
                        {t('reasonLabel')}
                        <Textarea
                            value={reason}
                            onChange={(event) => setReason(event.target.value)}
                            maxLength={PAUSE_REASON_MAX}
                            rows={3}
                            placeholder={t('reasonPlaceholder')}
                            data-testid="work-pause-reason"
                        />
                    </label>

                    <DialogFooter>
                        <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => setOpen(false)}
                            disabled={busy}
                        >
                            {t('cancel')}
                        </Button>
                        <Button
                            size="sm"
                            onClick={pause}
                            loading={busy}
                            data-testid="confirm-work-pause"
                        >
                            {t('confirm')}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </>
    );
}
