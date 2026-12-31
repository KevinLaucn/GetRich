import { zhCN } from 'react-day-picker/locale';
import { Calendar } from '@/components/ui/calendar';
import { TimePicker, TimePickerColumns, TimePickerPanel } from '@/components/reui/time-picker';
import { maxScheduleDelay } from '@/lib/scheduled-send';

const i18n = {
  labels: { hour: '小时', minute: '分钟', am: '上午', pm: '下午', period: '上下午', panelLabel: '选择发送时刻' },
};

interface ScheduleSendPickerProps {
  day: Date;
  today: Date;
  timeZone: string;
  clock: string;
  hourCycle: 12 | 24;
  onDayChange: (day: Date) => void;
  onTimeChange: (clock: string) => void;
}

export default function ScheduleSendPicker({
  day, today, timeZone, clock, hourCycle, onDayChange, onTimeChange,
}: ScheduleSendPickerProps) {
  const last = new Date(today.getTime() + maxScheduleDelay);
  return (
    <div className="grid justify-items-center gap-4 sm:grid-cols-2">
      <Calendar
        mode="single"
        required
        locale={zhCN}
        timeZone={timeZone}
        today={today}
        selected={day}
        onSelect={(next: Date | undefined) => { if (next) onDayChange(next); }}
        defaultMonth={day}
        startMonth={today}
        endMonth={last}
        disabled={[{ before: today }, { after: last }]}
        showOutsideDays={false}
        className="bg-transparent"
      />
      <div className="flex w-full min-w-0 items-start justify-center max-sm:border-t max-sm:pt-4 sm:border-s sm:ps-4">
        <TimePicker
          value={clock}
          onValueChange={(next: string | undefined) => { if (next) onTimeChange(next); }}
          minuteStep={1}
          hourCycle={hourCycle}
          i18n={i18n}
        >
          <TimePickerPanel className="[--time-picker-rows:7] sm:w-full">
            <TimePickerColumns />
          </TimePickerPanel>
        </TimePicker>
      </div>
    </div>
  );
}
