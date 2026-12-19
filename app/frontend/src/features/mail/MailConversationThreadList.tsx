import { Button } from '@/components/ui/button';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { DateTimeText } from '@/components/common/datetime/DateTimeText';
import type { MailConversationLinkSource, MailConversationThreadInfo } from '@/services/http-client';

const linkSourceLabel: Record<MailConversationLinkSource, string> = {
  automatic_reply: '修改标题后自动归并',
  manual: '手动归并',
  message_reference: '邮件引用关联',
};

export interface MailConversationThreadListProps {
  threads: MailConversationThreadInfo[];
  activeOriginalThreadId?: string | null;
  disabled?: boolean;
  onSelectOriginalThread?: (threadId: string) => void;
  onReturnToFullConversation?: () => void;
  onUnlinkThread?: (thread: MailConversationThreadInfo) => void;
}

export function MailConversationThreadList({
  threads,
  activeOriginalThreadId,
  disabled = false,
  onSelectOriginalThread,
  onReturnToFullConversation,
  onUnlinkThread,
}: MailConversationThreadListProps) {
  return (
    <div className="flex flex-col gap-2">
      {activeOriginalThreadId && onReturnToFullConversation && (
        <div className="flex items-center justify-between rounded-md bg-muted/50 px-2.5 py-1.5 text-xs">
          <span className="text-muted-foreground">当前仅查看单个原始线程</span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={disabled}
            onClick={onReturnToFullConversation}
          >
            返回完整会话
          </Button>
        </div>
      )}
      <ul className="flex max-h-64 flex-col gap-2 overflow-y-auto" aria-label="原始邮件线程列表">
        {threads.map((item) => {
          const isFocused = activeOriginalThreadId === item.threadId;
          const sourceText = item.linkSource ? linkSourceLabel[item.linkSource] : '原始线程';
          const canUnlink = Boolean(onUnlinkThread && item.linkSource);
          return (
            <li
              key={item.threadId}
              className="flex flex-col gap-1 rounded-md border border-border/60 p-2.5 transition-colors hover:bg-muted/35"
              data-focused={isFocused || undefined}
            >
              <div className="flex items-start justify-between gap-2">
                <WorkspaceAction
                  type="button"
                  className="min-w-0 flex-1 text-left text-xs font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  disabled={disabled || !onSelectOriginalThread}
                  onClick={() => onSelectOriginalThread?.(item.threadId)}
                >
                  <span className="block truncate">{item.subject || '（无主题）'}</span>
                </WorkspaceAction>
                {canUnlink && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="shrink-0 text-muted-foreground hover:text-destructive"
                    disabled={disabled}
                    onClick={() => onUnlinkThread?.(item)}
                  >
                    解除关联
                  </Button>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
                <span>{item.messageCount} 封邮件</span>
                {item.lastActivityAt && (
                  <>
                    <span aria-hidden="true">·</span>
                    <DateTimeText value={item.lastActivityAt * 1000} mode="compact" />
                  </>
                )}
                <span aria-hidden="true">·</span>
                <span>{sourceText}</span>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
