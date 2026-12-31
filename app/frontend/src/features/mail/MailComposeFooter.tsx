import { Archive, ChevronDown, FileText, Send, Trash2 } from 'lucide-react';
import { ScheduleSendMenu } from '@/components/common/ScheduleSendMenu';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { ComposerTools } from '@/components/common/ComposerTools';
import { Button } from '@/components/ui/button';
import { ButtonGroup, ButtonGroupSeparator } from '@/components/ui/button-group';
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ActionTooltip } from '@/components/common/ActionTooltip';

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
  onSchedule?: (at: number) => void;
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
  const sendLabel = checkSendStatus ? '查看发送状态' : defaultSendArchive ? '发送并归档' : '发送';
  const alternateLabel = defaultSendArchive ? '发送' : '发送并归档';
  const showSplitSend = Boolean(onAlternateSend && !checkSendStatus);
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
      {error && (
        <p role="alert" className="mx-compose-save-error">
          {error}
        </p>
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
        {onSchedule && !checkSendStatus && (
          <ScheduleSendMenu canSend={canSend} busy={busy} demo={!live} onSchedule={onSchedule}>
            {!live && (
              <>
                <DropdownMenuSeparator />
                <WorkspaceMenuItem
                  rowId="draft"
                  label="保存本地草稿"
                  icon={FileText}
                  disabled={!canSave || busy}
                  onClick={onDraft}
                />
              </>
            )}
          </ScheduleSendMenu>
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
