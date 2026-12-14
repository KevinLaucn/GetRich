import { Check, Mail, MailOpen, Paperclip, Star } from 'lucide-react';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { MailDate, MailOpenTrackingIndicator } from './MailMessageMeta';
import { MailRowMenu } from './MailRowMenu';

export function MailListRow({
  message,
  fromTitle,
  unread,
  showUnreadDot = true,
  count,
  hasAttachments,
  hovered,
  picked,
  selecting,
  onToggle,
  onOpen,
  onAction,
  readOnly,
  canSetUnread,
  canCopyThreadLink,
  showTracking,
  blockSender,
  loadBlockSender,
  canMoveBlockedThread,
  blockedSenders,
  onBlockSender,
  onUnblockSender,
  readSource,
}) {
  const Icon = unread ? Mail : MailOpen;
  return (
    <div
      className="mx-row-entry"
      data-glide-row={message.id}
      data-hovered={hovered}
      data-selected={selecting && picked}
    >
      {readOnly ? (
        <span className="mx-select-slot" aria-hidden="true">
          {showUnreadDot && unread && <span className="mx-dot" />}
        </span>
      ) : (
        <label className="mx-select-slot">
          <input
            type="checkbox"
            checked={picked}
            onChange={onToggle}
            aria-label={`选择邮件：${message.name}`}
          />
          <Check className="mx-select-check size-3" aria-hidden="true" />
          {showUnreadDot && unread && <span className="mx-dot" aria-hidden="true" />}
        </label>
      )}
      <MailRowMenu
        message={message}
        onAction={onAction}
        readOnly={readOnly}
        canSetUnread={canSetUnread}
        canCopyThreadLink={canCopyThreadLink}
        blockSender={blockSender}
        loadBlockSender={loadBlockSender}
        canMoveBlockedThread={canMoveBlockedThread}
        blockedSenders={blockedSenders}
        onBlockSender={onBlockSender}
        onUnblockSender={onUnblockSender}
        readSource={readSource}
        row={
          <WorkspaceAction
            type="button"
            data-mail-row-key={message.id}
            className={unread ? 'mx-row unread' : 'mx-row'}
            onClick={selecting ? onToggle : onOpen}
            aria-pressed={selecting ? picked : undefined}
            aria-label={
              (unread ? '未读 · ' : '') +
              message.from +
              ' · ' +
              message.name +
              (count > 1 ? ` · ${count} 封` : '')
            }
          >
            <Icon className="size-3.5" aria-hidden="true" />
            <span className="mx-from" title={fromTitle ?? message.from}>
              {message.from}
            </span>
            <span className="mx-msg">
              <strong>{message.name}</strong>
              {count > 1 && (
                <span className="mx-thread-count" aria-hidden="true">
                  {count}
                </span>
              )}
              <span>{message.body}</span>
            </span>
            <span className="mx-end">
              {message.star && <Star className="size-3.25 mx-star" aria-label="已收藏" />}
              {hasAttachments && <Paperclip className="size-3.25" aria-label="有附件" />}
              {showTracking && <MailOpenTrackingIndicator tracking={message.tracking} />}
              <MailDate message={message} list />
            </span>
          </WorkspaceAction>
        }
      />
    </div>
  );
}
