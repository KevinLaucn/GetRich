import { useState, type KeyboardEvent, type ReactElement } from 'react';
import { useMailBlockSender } from './useMailBlockSender';
import { EllipsisVertical } from 'lucide-react';
import { WorkspaceMenuContent } from '@/components/common/WorkspaceMenu';
import { Button } from '@/components/ui/button';
import { ContextMenu, ContextMenuTrigger } from '@/components/ui/context-menu';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { mailRowBindings, shortcutHint } from '@/lib/shortcuts/bindings';
import { matchShortcut } from '@/lib/shortcuts/events';
import { MailActionMenuItems, MailActionModals } from './MailDetailActions';
import { readMailPreview, useMailSource, type ReadMailSourceFn } from './use-mail-source';
import type { ResolvedBlockSender } from './mail-block-sender';
import type { MailListRowMessage } from './MailListRow';

export interface MailRowMenuProps {
  row: ReactElement;
  message: MailListRowMessage;
  onAction: (action: string, message: MailListRowMessage, value?: unknown) => void;
  readOnly?: boolean;
  canSetUnread?: boolean;
  canCopyThreadLink?: boolean;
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

export function MailRowMenu({
  row,
  message,
  onAction,
  readOnly = false,
  canSetUnread = !readOnly,
  canCopyThreadLink = true,
  blockSender,
  loadBlockSender,
  canMoveBlockedThread,
  blockedSenders = [],
  onBlockSender,
  onUnblockSender,
  readSource,
}: MailRowMenuProps) {
  const [blockTarget, setBlockTarget] = useState<ResolvedBlockSender | null>(null);
  const senderMenu = useMailBlockSender(loadBlockSender, blockSender);
  const source = useMailSource();
  const reader: ReadMailSourceFn = readSource ?? (() => readMailPreview(message));

  const handleKey = (event: KeyboardEvent<HTMLElement>): void => {
    const action = matchShortcut(event.nativeEvent, mailRowBindings);
    if (action === 'menu') {
      event.preventDefault();
      const { left, bottom } = event.currentTarget.getBoundingClientRect();
      event.currentTarget.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: left + 12,
          clientY: bottom,
        }),
      );
      return;
    }
    if (
      (readOnly && !(action === 'unread' && canSetUnread)) ||
      !action ||
      (action === 'copyLink' && window.getSelection()?.toString()) ||
      (action === 'trash' && message.folder === '废纸篓')
    ) {
      return;
    }
    event.preventDefault();
    onAction(action, message);
  };

  const menuProps = {
    title: message.name,
    message,
    blockSender: senderMenu.sender,
    blockedSenders,
    canUnread: true,
    unreadDisabled: !canSetUnread,
    unreadShortcut: canSetUnread ? shortcutHint(mailRowBindings.unread) : undefined,
    canCopyLink: Boolean(canCopyThreadLink),
    canPopout: true,
    popoutLabel: '在新窗口打开',
    popoutShortcut: readOnly ? undefined : shortcutHint(mailRowBindings.popout),
    canTrash: true,
    trashDisabled: readOnly && !canSetUnread,
    trashShortcut:
      readOnly || message.folder === '废纸篓' ? undefined : shortcutHint(mailRowBindings.trash),
    onUnread: () => onAction('unread', message),
    onCopyLink: canCopyThreadLink
      ? () => onAction(readOnly ? 'copyThreadLink' : 'copyLink', message)
      : undefined,
    onCopySubject: () => onAction('copySubject', message),
    onPopout: () => onAction('popout', message),
    originalLabels: Boolean(readSource),
    onDownload: () => void source.download(reader, message.name),
    onViewRaw: () => void source.open(reader, message.name),
    onCopyId: () => onAction('copyId', message),
    onRequestBlock: onBlockSender ? (sender: ResolvedBlockSender) => setBlockTarget(sender) : undefined,
    onUnblock: onUnblockSender,
    onTrash: () => onAction('trash', message),
  };

  return (
    <>
      <ContextMenu onOpenChange={(open: boolean) => senderMenu.onOpenChange(open, 'context')}>
        <ContextMenuTrigger render={row} onKeyDown={handleKey} />
        <WorkspaceMenuContent kind="context" aria-label="邮件操作" className="mx-action-menu">
          <MailActionMenuItems {...menuProps} />
        </WorkspaceMenuContent>
      </ContextMenu>
      <DropdownMenu onOpenChange={(open: boolean) => senderMenu.onOpenChange(open, 'dropdown')}>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              className="mx-row-more"
              aria-label={`更多操作：${message.name}`}
            />
          }
        >
          <EllipsisVertical aria-hidden="true" />
        </DropdownMenuTrigger>
        <WorkspaceMenuContent align="end" aria-label="邮件操作" className="mx-action-menu">
          <MailActionMenuItems {...menuProps} />
        </WorkspaceMenuContent>
      </DropdownMenu>
      <MailActionModals
        blockSender={blockTarget}
        canMoveBlockedThread={canMoveBlockedThread}
        onCloseBlock={() => setBlockTarget(null)}
        onConfirmBlock={(payload: { sender: ResolvedBlockSender; moveToSpam?: boolean }) =>
          onBlockSender?.(payload)
        }
        {...source.modal}
      />
    </>
  );
}
