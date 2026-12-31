import { useState, type ReactNode } from 'react';
import { CalendarClock, Clock } from 'lucide-react';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { ScheduleSendDialog } from '@/components/common/ScheduleSendDialog';
import { formatDateTime, resolveEffectiveTimeZone, useDateTimeState } from '@/lib/datetime';
import { scheduleChoices } from '@/lib/scheduled-send';

interface ScheduleSendMenuProps {
  canSend: boolean;
  busy?: boolean;
  demo?: boolean;
  children?: ReactNode;
  onSchedule: (at: number) => void;
}

export function ScheduleSendMenu({ canSend, busy, demo, children, onSchedule }: ScheduleSendMenuProps) {
  const [custom, setCustom] = useState(false);
  const [open, setOpen] = useState(false);
  const { prefs } = useDateTimeState();
  const timeZone = resolveEffectiveTimeZone(demo ? 'device' : prefs.timeZone);
  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <ActionTooltip
          label="稍后发送"
          disabled={busy}
          trigger={
            <DropdownMenuTrigger
              type="button"
              className="mx-detail-action mx-thread-action"
              aria-label="稍后发送"
              disabled={busy}
            >
              <Clock className="size-4" aria-hidden="true" />
            </DropdownMenuTrigger>
          }
        />
        <WorkspaceMenuContent align="start" side="top" aria-label="稍后发送">
          {open && scheduleChoices(new Date(), timeZone).map(({ key, label, at }) => (
            <WorkspaceMenuItem
              key={key}
              rowId={key}
              label={key === 'hour' ? label : `${label} ${formatDateTime(at, 'time', { ...prefs, timeZone })}`}
              icon={Clock}
              disabled={!canSend || busy}
              onClick={() => {
                const choice = scheduleChoices(new Date(), timeZone).find(item => item.key === key);
                if (choice) onSchedule(choice.at);
                else setCustom(true);
              }}
            />
          ))}
          <WorkspaceMenuItem
            rowId="custom"
            label="自选时间…"
            icon={CalendarClock}
            disabled={busy}
            onClick={() => requestAnimationFrame(() => setCustom(true))}
          />
          {children}
        </WorkspaceMenuContent>
      </DropdownMenu>
      {custom && (
        <ScheduleSendDialog
          open
          onOpenChange={setCustom}
          demo={demo}
          busy={busy}
          disabled={!canSend}
          onSchedule={(at) => { setCustom(false); onSchedule(at); }}
        />
      )}
    </>
  );
}
