import { lazy, Suspense, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { WorkspaceDialogContent } from '@/components/common/WorkspaceDialogContent';
import { formatDateTime, getLocalDateParts, getTimeZoneOffsetLabel, resolveEffectiveTimeZone, useDateTimeState } from '@/lib/datetime';
import { canScheduleAt, scheduleInstant } from '@/lib/scheduled-send';

const ScheduleSendPicker = lazy(() => import('./ScheduleSendPicker'));

export interface ScheduleSendDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialAt?: number;
  onSchedule: (at: number) => void;
  busy?: boolean;
  disabled?: boolean;
  error?: string;
  title?: string;
  confirmLabel?: string;
  demo?: boolean;
}

export function ScheduleSendDialog(props: ScheduleSendDialogProps) {
  const { prefs } = useDateTimeState();
  const timeZone = resolveEffectiveTimeZone(props.demo ? 'device' : prefs.timeZone);
  if (!props.open) return null;
  return <ScheduleSelection key={timeZone} {...props} timeZone={timeZone} />;
}

function ScheduleSelection({
  initialAt, timeZone, busy, disabled, onOpenChange, onSchedule, error, demo,
  title = '自选发送时间', confirmLabel = '确认定时',
}: ScheduleSendDialogProps & { timeZone: string }) {
  const { prefs } = useDateTimeState();
  const [initial] = useState(() => new Date(initialAt ?? Math.ceil((Date.now() + 3_600_000) / 900_000) * 900_000));
  const [day, setDay] = useState(initial);
  const [initialClock] = useState(() => {
    const parts = getLocalDateParts(initial, timeZone);
    return [parts.hour, parts.minute].map(part => String(part).padStart(2, '0')).join(':');
  });
  const [clock, setClock] = useState(initialClock);
  const [stale, setStale] = useState(false);
  const { dateKey } = getLocalDateParts(day, timeZone);
  const today = new Date();
  // An untouched default represents an elapsed hour. Once changed, a new
  // reservation has no original offset to preserve across a repeated hour.
  const untouched = day === initial && clock === initialClock && initial > today;
  const preferred = initialAt ?? (untouched ? initial.getTime() : undefined);
  const at = scheduleInstant(dateKey, clock, timeZone, preferred, today.getTime());
  const valid = at !== null && canScheduleAt(at, today.getTime()) && !stale;
  return (
    <Dialog open onOpenChange={(next: boolean) => { if (!busy) onOpenChange(next); }}>
      <WorkspaceDialogContent
        width="wide"
        closeDisabled={busy}
        className="flex flex-col overflow-hidden"
        data-mail-schedule-dialog=""
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className={demo ? undefined : 'sr-only'}>
            {demo ? '仅在本地演示，不会实际发信。' : '按当前设置的时区选择日期和时间。'}
          </DialogDescription>
        </DialogHeader>
        <div className="business-dialog min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <Suspense fallback={
            <div aria-busy="true" aria-label="正在加载发送时间" role="status" className="grid justify-items-center gap-4 sm:grid-cols-2">
              <Skeleton className="h-64 w-full max-w-xs motion-reduce:animate-none" aria-hidden="true" />
              <Skeleton className="h-52 w-full max-w-xs motion-reduce:animate-none" aria-hidden="true" />
            </div>
          }>
            <ScheduleSendPicker
              day={day}
              today={today}
              timeZone={timeZone}
              clock={clock}
              hourCycle={prefs.timeFormat === '12h' ? 12 : 24}
              onDayChange={(next) => { setDay(next); setStale(false); }}
              onTimeChange={(next) => { setClock(next); setStale(false); }}
            />
          </Suspense>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </div>
        <DialogFooter className="flex-col sm:items-center">
          <p role="status" className="min-w-0 flex-1 text-sm text-muted-foreground">
            {valid ? (
              <time className="tabular-nums" dateTime={new Date(at).toISOString()}>
                {dateKey} {formatDateTime(at, 'time', { ...prefs, timeZone })} · {getTimeZoneOffsetLabel(new Date(at), timeZone)}
              </time>
            ) : '请选择未来 365 天内的有效时间。'}
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <DialogClose render={<Button type="button" variant="outline" disabled={busy} />}>取消</DialogClose>
            <Button type="button" disabled={disabled || !valid || busy} onClick={() => {
              if (at === null || !canScheduleAt(at)) setStale(true);
              else onSchedule(at);
            }}>
              {confirmLabel}
            </Button>
          </div>
        </DialogFooter>
      </WorkspaceDialogContent>
    </Dialog>
  );
}
