import { forwardRef, type ComponentPropsWithoutRef } from 'react';
import { Link2 } from 'lucide-react';
import { cn } from 'cn';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';

export interface MailConversationIndicatorProps
  extends Omit<ComponentPropsWithoutRef<'button'>, 'children'> {
  providerThreadCount: number;
  pendingLinkCount?: number;
  isMerged: boolean;
  activeOriginalThreadId?: string | null;
}

export const MailConversationIndicator = forwardRef<
  HTMLButtonElement,
  MailConversationIndicatorProps
>(function MailConversationIndicator(
  {
    providerThreadCount,
    pendingLinkCount = 0,
    isMerged,
    activeOriginalThreadId,
    className,
    ...rest
  },
  ref,
) {
  if (!isMerged && pendingLinkCount <= 0) {
    return null;
  }

  const fullText =
    pendingLinkCount > 0 && !isMerged
      ? '正在关联线程…'
      : activeOriginalThreadId
        ? `正在查看原始线程 · 共 ${providerThreadCount} 个`
        : `${providerThreadCount} 个原始线程 · 1 个内部会话`;

  const compactText =
    pendingLinkCount > 0 && !isMerged ? '正在关联…' : `${providerThreadCount} 个关联线程`;

  const trigger = (
    <WorkspaceAction
      ref={ref}
      type="button"
      className={cn(
        'mx-conversation-indicator inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-normal text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        className,
      )}
      aria-label={fullText}
      {...rest}
    >
      <Link2 className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
      <span className="hidden sm:inline">{fullText}</span>
      <span className="sm:hidden">{compactText}</span>
    </WorkspaceAction>
  );

  return (
    <ActionTooltip
      label="这些邮件线程仅在搞钱办内部归并，不影响原始邮件及邮箱服务商的线程结构。"
      side="top"
      trigger={trigger}
    />
  );
});
