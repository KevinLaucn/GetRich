import { lazy, Suspense, useRef, useState } from 'react';
import { CalendarClock, Clock, FileText, Send } from 'lucide-react';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { ComposerTools } from '@/components/common/ComposerTools';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { mailScheduleChoices } from './mail-schedule';

const MailScheduleDialog = lazy(() =>
  import('./MailScheduleDialog').then(({ MailScheduleDialog }) => ({
    default: MailScheduleDialog,
  })),
);

export function MailComposeFooter({
  canSend,
  canSave,
  busy,
  error,
  onDraft,
  onSchedule,
  onFiles,
  formatting,
  formatId,
  onFormatting,
}) {
  const clock = useRef(null);
  const [custom, setCustom] = useState(false);
  return (
    <>
      {error && !custom && (
        <p role="alert" className="mx-compose-save-error">
          {error}
        </p>
      )}
      {custom && (
        <Suspense fallback={<p role="status">正在打开日历…</p>}>
          <MailScheduleDialog
            canSend={canSend}
            busy={busy}
            error={error}
            returnFocus={clock}
            onClose={() => setCustom(false)}
            onSchedule={onSchedule}
          />
        </Suspense>
      )}
      <div className="mx-compose-footer">
        <ActionTooltip
          label="模拟发送，不会实际发信"
          disabled={!canSend || busy}
          trigger={
            <Button type="submit" className="rounded-full" disabled={!canSend || busy}>
              <Send aria-hidden="true" /> 发送
            </Button>
          }
        />
        <DropdownMenu>
          <ActionTooltip
            label="稍后发送"
            trigger={
              <DropdownMenuTrigger
                type="button"
                ref={clock}
                className="mx-detail-action mx-thread-action"
                aria-label="稍后发送"
              >
                <Clock className="size-4" aria-hidden="true" />
              </DropdownMenuTrigger>
            }
          />
          <WorkspaceMenuContent align="start" side="top" aria-label="稍后发送" className="w-52">
            {mailScheduleChoices().map(({ key, label }) => (
              <WorkspaceMenuItem
                key={key}
                rowId={key}
                label={label}
                icon={Clock}
                disabled={!canSend || busy}
                onClick={() =>
                  onSchedule(mailScheduleChoices().find((choice) => choice.key === key)?.at)
                }
              />
            ))}
            <WorkspaceMenuItem
              rowId="custom"
              label="自选时间…"
              icon={CalendarClock}
              disabled={busy}
              onClick={() => requestAnimationFrame(() => setCustom(true))}
            />
            <DropdownMenuSeparator />
            <WorkspaceMenuItem
              rowId="draft"
              label="保存本地草稿"
              icon={FileText}
              disabled={!canSave || busy}
              onClick={onDraft}
            />
          </WorkspaceMenuContent>
        </DropdownMenu>
        <ComposerTools
          busy={busy}
          onFiles={onFiles}
          formatting={formatting}
          formatId={formatId}
          onFormatting={onFormatting}
        />
      </div>
    </>
  );
}
