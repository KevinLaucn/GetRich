import { lazy, Suspense, useState } from 'react';
import { Archive, CalendarClock, ChevronDown, Clock, FileText, Send, Trash2 } from 'lucide-react';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { ComposerTools } from '@/components/common/ComposerTools';
import { Button } from '@/components/ui/button';
import { ButtonGroup, ButtonGroupSeparator } from '@/components/ui/button-group';
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { mailScheduleChoices } from './mail-schedule';

const MailScheduleDialog = lazy(() =>
  import('./MailScheduleDialog').then(({ MailScheduleDialog: Component }) => ({
    default: Component,
  })),
);

export interface MailComposeFooterProps {
  canSend: boolean;
  checkSendStatus?: boolean;
  defaultSendArchive?: boolean;
  onAlternateSend?: () => void;
  canSave?: boolean;
  busy?: boolean;
  error?: string;
  draftStatus?: string;
  onDiscardDraft?: () => void;
  discardDisabled?: boolean;
  onDraft?: () => void;
  onSchedule?: (at?: number) => void;
  onFiles: (files: File[]) => void;
  formatting: boolean;
  formatId: string;
  onFormatting: () => void;
  live?: boolean;
}

export function MailComposeFooter({
  canSend,
  checkSendStatus = false,
  defaultSendArchive = false,
  onAlternateSend,
  canSave = false,
  busy = false,
  error,
  draftStatus,
  onDiscardDraft,
  discardDisabled = false,
  onDraft,
  onSchedule,
  onFiles,
  formatting,
  formatId,
  onFormatting,
  live = false,
}: MailComposeFooterProps) {
  const [custom, setCustom] = useState(false);
  const sendLabel = checkSendStatus ? '查看发送状态' : defaultSendArchive ? '发送并归档' : '发送';
  const alternateLabel = defaultSendArchive ? '发送' : '发送并归档';
  const showSplitSend = Boolean(onAlternateSend && defaultSendArchive && !checkSendStatus);
  const sendButton = (
    <ActionTooltip
      label={checkSendStatus ? sendLabel : live ? (defaultSendArchive ? sendLabel : '发送邮件') : '模拟发送，不会实际发信'}
      disabled={!canSend || busy}
      trigger={
        <Button
          type="submit"
          className={showSplitSend ? 'rounded-none rounded-l-full pr-2.5' : 'rounded-full'}
          disabled={!canSend || busy}
        >
          <Send aria-hidden="true" /> {sendLabel}
        </Button>
      }
    />
  );
  return (
    <>
      {error && !custom && (
        <p role="alert" className="mx-compose-save-error">
          {error}
        </p>
      )}
      {custom && (
        <Dialog
          open
          onOpenChange={(open: boolean) => {
            if (!open && !busy) setCustom(false);
          }}
        >
          <DialogContent
            closeDisabled={busy}
            className="max-h-[85svh] overflow-y-auto sm:max-w-md"
            data-mail-schedule-dialog=""
          >
            <DialogHeader>
              <DialogTitle>自选发送时间</DialogTitle>
              <DialogDescription>
                按这台设备的时区安排。仅在本地演示，不会实际发信。
              </DialogDescription>
            </DialogHeader>
            <Suspense
              fallback={
                <div
                  aria-busy="true"
                  aria-label="正在加载发送时间"
                  role="status"
                  className="grid gap-4"
                >
                  <div className="flex flex-col items-center gap-4 sm:grid sm:grid-cols-[3fr_2fr]">
                    <Skeleton
                      className="h-64 w-full max-w-xs motion-reduce:animate-none"
                      aria-hidden="true"
                    />
                    <Skeleton
                      className="h-52 w-full max-w-xs motion-reduce:animate-none"
                      aria-hidden="true"
                    />
                  </div>
                  <Skeleton
                    className="h-8 w-2/3 justify-self-end motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                </div>
              }
            >
              <MailScheduleDialog
                canSend={canSend}
                busy={busy}
                error={error}
                onSchedule={(at) => onSchedule?.(at)}
              />
            </Suspense>
          </DialogContent>
        </Dialog>
      )}
      <div className="mx-compose-footer">
        {showSplitSend ? (
          <ButtonGroup aria-label="发送选项" className="gap-0 overflow-hidden rounded-full">
            {sendButton}
            <ButtonGroupSeparator orientation="vertical" className="bg-primary-foreground/25" />
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    size="icon"
                    className="w-8 rounded-none rounded-r-full pl-1.5 pr-2.5"
                    aria-label="更多发送选项"
                  />
                }
                disabled={!canSend || busy}
              >
                <ChevronDown aria-hidden="true" />
              </DropdownMenuTrigger>
              <WorkspaceMenuContent align="end" side="top" aria-label="更多发送选项">
                <WorkspaceMenuItem
                  rowId="alternate-send"
                  label={alternateLabel}
                  icon={defaultSendArchive ? Send : Archive}
                  disabled={!canSend || busy}
                  onClick={onAlternateSend}
                />
              </WorkspaceMenuContent>
            </DropdownMenu>
          </ButtonGroup>
        ) : sendButton}
        {!live && (
          <DropdownMenu>
            <ActionTooltip
              label="稍后发送"
              trigger={
                <DropdownMenuTrigger
                  type="button"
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
                    onSchedule?.(mailScheduleChoices().find((choice) => choice.key === key)?.at)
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
        )}
        <ComposerTools
          busy={busy}
          onFiles={onFiles}
          formatting={formatting}
          formatId={formatId}
          onFormatting={onFormatting}
        />
        {onDiscardDraft && (
          <ActionTooltip
            label="删除草稿"
            side="top"
            trigger={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground hover:text-destructive"
                aria-label="删除草稿"
                disabled={busy || discardDisabled}
                onClick={onDiscardDraft}
              >
                <Trash2 className="size-4" aria-hidden="true" />
              </Button>
            }
          />
        )}
        {draftStatus && <span role="status" className="text-muted-foreground">{draftStatus}</span>}
      </div>
    </>
  );
}
