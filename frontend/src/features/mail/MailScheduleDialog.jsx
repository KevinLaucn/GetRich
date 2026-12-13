import { useState } from 'react';
import { zhCN } from 'react-day-picker/locale';
import { Button } from '@/components/ui/button';
import { Calendar } from '@/components/ui/calendar';
import { TimePicker, TimePickerColumns, TimePickerPanel } from '@/components/reui/time-picker';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { formatLocalSchedule, localScheduleDate } from './mail-schedule';

const clockPart = (value) => String(value).padStart(2, '0');
const minuteStep = 15;
const minuteMs = 60 * 1000;
const timePickerZh = {
  labels: { hour: '小时', minute: '分钟', panelLabel: '选择发送时刻' },
};

export function MailScheduleDialog({ canSend, busy, error, returnFocus, onClose, onSchedule }) {
  const [now] = useState(() => new Date());
  const [initial] = useState(() => {
    const stepMs = minuteStep * minuteMs;
    return new Date(Math.ceil((now.getTime() + 60 * minuteMs) / stepMs) * stepMs);
  });
  const [day, setDay] = useState(initial);
  const [time, setTime] = useState(
    () => `${clockPart(initial.getHours())}:${clockPart(initial.getMinutes())}`,
  );
  const [staleTime, setStaleTime] = useState(false);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const [hours, minutes] = time.split(':');
  const date = localScheduleDate(day, hours, minutes);
  const future = date !== null && date.getTime() > Date.now();
  const change = (setter) => (value) => {
    setter(value);
    setStaleTime(false);
  };
  function confirm() {
    if (!date || date.getTime() <= Date.now()) {
      setStaleTime(true);
      return;
    }
    onSchedule(date.getTime());
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="max-h-[85svh] overflow-y-auto sm:max-w-md"
        finalFocus={returnFocus}
        data-mail-schedule-dialog=""
      >
        <DialogHeader>
          <DialogTitle>自选发送时间</DialogTitle>
          <DialogDescription>按这台设备的时区安排。仅在本地演示，不会实际发信。</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col items-center gap-4 sm:grid sm:grid-cols-[3fr_2fr] sm:items-start sm:gap-0">
          <Calendar
            mode="single"
            required
            locale={zhCN}
            selected={day}
            onSelect={change(setDay)}
            defaultMonth={initial}
            startMonth={today}
            disabled={{ before: today }}
            showOutsideDays={false}
            className="justify-self-center bg-transparent sm:[--cell-size:--spacing(8)]"
          />
          <div className="flex min-w-0 justify-center self-stretch max-sm:border-t max-sm:pt-4 sm:border-s sm:ps-4">
            <TimePicker
              value={time}
              onValueChange={(next) => {
                if (next) change(setTime)(next);
              }}
              minuteStep={minuteStep}
              hourCycle={24}
              i18n={timePickerZh}
            >
              <TimePickerPanel className="[--time-picker-rows:7] sm:w-full">
                <TimePickerColumns />
              </TimePickerPanel>
            </TimePicker>
          </div>
        </div>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter className="flex-col sm:items-center">
          <p role="status" className="min-w-0 flex-1 text-sm text-muted-foreground">
            {future && !staleTime ? (
              <time className="font-medium tabular-nums" dateTime={date.toISOString()}>
                {formatLocalSchedule(date)}
              </time>
            ) : (
              '请选择晚于当前时间的有效日期和时间。'
            )}
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <DialogClose render={<Button variant="outline" disabled={busy} />}>取消</DialogClose>
            <Button
              type="button"
              disabled={!canSend || !future || staleTime || busy}
              onClick={confirm}
            >
              确认定时
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
