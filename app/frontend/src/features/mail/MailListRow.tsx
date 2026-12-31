import { useState, type ReactNode } from 'react';
import { Check, CircleAlert, Link2, Mail, MailOpen, Paperclip, Star } from 'lucide-react';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { ContextMenu, ContextMenuTrigger } from '@/components/ui/context-menu';
import { WorkspaceMenuContent } from '@/components/common/WorkspaceMenu';
import { DateTimeText } from '@/components/common/datetime';
import { RecordStatusBadge } from '@/components/common/RecordStatusBadge';
import { MailDate, MailOpenTrackingIndicator } from './MailMessageMeta';
import { MailRowMenu } from './MailRowMenu';
import type { ResolvedBlockSender } from './mail-block-sender';
import type { MailListDirection } from './mail-list-correspondent';
import type { MailRowSendFailure } from './mail-send-failures';
import type { ReadMailSourceFn } from './use-mail-source';

export interface MailListRowMessage {
  id: string;
  name: string;
  from: string;
  body?: string | null;
  folder: string;
  star?: boolean;
  tracking?: 'opened' | 'pending' | null;
  trackingOpenedAt?: string | null;
  trackingMessageId?: string | null;
  date?: string | null;
  clock?: string | null;
  time?: string | null;
}

export interface MailListRowProps {
  message: MailListRowMessage;
  fromTitle?: string;
  direction?: MailListDirection;
  unread: boolean;
  showUnreadDot?: boolean;
  count: number;
  mergedThreadCount?: number;
  hasAttachments?: boolean;
  draftCount?: number;
  draftSnippet?: string | null;
  picked?: boolean;
  selecting?: boolean;
  onToggle?: () => void;
  onOpen: () => void;
  onAction: (action: string, message: MailListRowMessage, value?: unknown) => void;
  readOnly?: boolean;
  canDone?: boolean;
  canSetUnread?: boolean;
  canSetStar?: boolean;
  canCopyThreadLink?: boolean;
  showTracking?: boolean;
  trackingAccount?: string;
  sendFailure?: MailRowSendFailure;
  sendStatus?: string;
  showActions?: boolean;
  contextActions?: ReactNode;
  scheduledAt?: string;
  trailingAction?: ReactNode;
  blockSender?: ResolvedBlockSender | null;
  loadBlockSender?: ((signal: AbortSignal) => Promise<ResolvedBlockSender | null>) | null;
  canMoveBlockedThread?: boolean;
  blockedSenders?: Array<string | { email?: string | null }>;
  onBlockSender?: (payload: {
    sender: ResolvedBlockSender;
    moveToSpam?: boolean;
  }) => void | Promise<void>;
  onUnblockSender?: (sender: ResolvedBlockSender | string) => void | Promise<void>;
  readSource?: ReadMailSourceFn;
}

export function MailListRow({
  message,
  fromTitle,
  direction,
  unread,
  showUnreadDot = true,
  count,
  mergedThreadCount,
  hasAttachments,
  draftCount = 0,
  draftSnippet,
  picked,
  selecting,
  onToggle,
  onOpen,
  onAction,
  readOnly,
  canDone,
  canSetUnread,
  canSetStar,
  canCopyThreadLink,
  showTracking,
  trackingAccount,
  sendFailure,
  sendStatus,
  showActions = true,
  contextActions,
  scheduledAt,
  trailingAction,
  blockSender,
  loadBlockSender,
  canMoveBlockedThread,
  blockedSenders,
  onBlockSender,
  onUnblockSender,
  readSource,
}: MailListRowProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const Icon = unread ? Mail : MailOpen;
  const row = (
    <WorkspaceAction
      type="button"
      data-mail-row-key={message.id}
      data-mail-send-failure={sendFailure}
      className={unread ? 'mx-row unread' : 'mx-row'}
      onClick={selecting ? onToggle : onOpen}
      aria-pressed={selecting ? picked : undefined}
      aria-label={
        (unread ? '未读 · ' : '') +
        (sendFailure ? `${sendFailure} · ` : '') +
        (sendStatus ? `${sendStatus} · ` : '') +
        message.from +
        ' · ' +
        message.name +
        (count > 1 ? ` · ${count} 封` : '')
      }
    >
      {sendFailure ? (
        <CircleAlert className="mx-row-icon size-3.5 text-destructive" aria-hidden="true" />
      ) : (
        <Icon className="mx-row-icon size-3.5" aria-hidden="true" />
      )}
      <span className="mx-row-columns">
        <span
          className="mx-from"
          data-mail-direction={direction?.kind}
          title={fromTitle ?? message.from}
        >
          {direction ? (
            <>
              {direction.kind === 'outgoing' && <span className="mx-from-direction"><span className="mx-from-self">我</span> →</span>}{' '}
              <span className="mx-from-name">{direction.counterpart}</span>{' '}
              {direction.kind === 'incoming' && <span className="mx-from-direction">→ <span className="mx-from-self">我</span></span>}
              {direction.extra && <span className="mx-from-direction">{direction.extra}</span>}
            </>
          ) : (
            <span className="mx-from-name">{message.from}</span>
          )}
          {count > 1 && (
            <span className="mx-thread-count" aria-hidden="true">
              {count}
            </span>
          )}
        </span>
        <span className="mx-msg">
          {draftCount > 0 && <span className="mx-list-draft-badge">草稿</span>}
          <strong>{message.name}</strong>
          <span>{draftCount > 0 && draftSnippet ? draftSnippet : message.body}</span>
        </span>
        <span className="mx-end">
          {sendFailure && <CircleAlert className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />}
          {sendStatus && <RecordStatusBadge tone={sendFailure ? 'red' : 'neutral'}>{sendStatus}</RecordStatusBadge>}
          {mergedThreadCount && mergedThreadCount > 1 && (
            <Link2
              className="size-3.25 text-muted-foreground"
              aria-label={`已归并 ${mergedThreadCount} 个原始线程`}
            />
          )}
          {message.star && <Star className="size-3.25 mx-star" aria-label="已收藏" />}
          {hasAttachments && <Paperclip className="size-3.25" aria-label="有附件" />}
          {showTracking && (
            <MailOpenTrackingIndicator
              tracking={message.tracking}
              openedAt={message.trackingOpenedAt}
              account={trackingAccount}
              receiptRef={message.trackingMessageId ?? undefined}
            />
          )}
          {scheduledAt ? <DateTimeText value={scheduledAt} mode="time" /> : <MailDate message={message} list />}
        </span>
      </span>
    </WorkspaceAction>
  );
  return (
    <div
      className={menuOpen ? 'mx-row-entry highlight' : 'mx-row-entry'}
      data-workspace-row={message.id}
      data-selected={Boolean(selecting && picked)}
    >
      {readOnly ? (
        <span className="mx-select-slot" aria-hidden="true">
          {showUnreadDot && unread && <span className="mx-dot" />}
        </span>
      ) : (
        <label className="mx-select-slot">
          <input
            type="checkbox"
            checked={Boolean(picked)}
            onChange={onToggle}
            aria-label={`选择邮件：${message.name}`}
          />
          <Check className="mx-select-check size-3" aria-hidden="true" />
          {showUnreadDot && unread && <span className="mx-dot" aria-hidden="true" />}
        </label>
      )}
      {contextActions ? (
        <ContextMenu onOpenChange={setMenuOpen}>
          <ContextMenuTrigger render={row} />
          <WorkspaceMenuContent kind="context" aria-label="定时发送操作" className="mx-action-menu">
            {contextActions}
          </WorkspaceMenuContent>
        </ContextMenu>
      ) : showActions ? (
        <MailRowMenu
          message={message}
          onAction={onAction}
          onOpenChange={setMenuOpen}
          readOnly={readOnly}
          canDone={canDone}
          canSetUnread={canSetUnread}
          canSetStar={canSetStar}
          canCopyThreadLink={canCopyThreadLink}
          blockSender={blockSender}
          loadBlockSender={loadBlockSender}
          canMoveBlockedThread={canMoveBlockedThread}
          blockedSenders={blockedSenders}
          onBlockSender={onBlockSender}
          onUnblockSender={onUnblockSender}
          readSource={readSource}
          row={row}
        />
      ) : row}
      {trailingAction && <div className="mx-row-actions">{trailingAction}</div>}
    </div>
  );
}
