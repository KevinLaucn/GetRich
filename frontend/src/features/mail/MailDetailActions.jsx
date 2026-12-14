import { useState } from 'react';
import { useMailBlockSender } from './useMailBlockSender';
import { ariaShortcut, mailDetailBindings, shortcutHint } from '@/lib/shortcuts/bindings';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { Modal } from '@/components/common/Modal';
import { Checkbox } from '@/components/ui/checkbox';
import { DialogFooter } from '@/components/ui/dialog';
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from '@/components/ui/item';
import { Separator } from '@/components/ui/separator';
import {
  Archive,
  ArchiveRestore,
  Ban,
  Clock,
  Code2,
  Copy,
  Download,
  Fingerprint,
  Forward,
  Link2,
  Mail,
  MailOpen,
  MoreHorizontal,
  Plus,
  Printer,
  Reply,
  SquareArrowOutUpRight,
  SquareCheckBig,
  Star,
  Tag,
  Trash2,
  UserRound,
} from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { MailContactIdentityMenu } from './MailContactIdentityMenu';
import { extractThreadParticipants } from './mail-threads';
import { readMailPreview, useMailSource } from './use-mail-source';

const arrowActions = new Set(['reply', 'forward']);
const groups = [
  ['reply', 'forward'],
  ['archive', 'trash', 'snooze', 'mute'],
  ['unread', 'task', 'popout', 'labels', 'star'],
];

export function MailDetailActions({
  message,
  onAction,
  labels = [],
  onLabel,
  onSnooze,
  readOnly = false,
  allowedActions,
}) {
  const archived = message.folder === '已归档';
  const trashed = message.folder === '废纸篓';
  const draft = message.folder === '草稿';
  const options = {
    archive: [
      archived ? ArchiveRestore : Archive,
      archived ? '恢复到收件箱' : '归档',
      undefined,
      draft || trashed,
    ],
    trash: [Trash2, trashed ? '从废纸篓恢复' : '删除'],
    snooze: [Clock, '稍后处理', undefined, draft || trashed],
    mute: [Ban, message.muted ? '取消静音' : '静音', Boolean(message.muted), draft || trashed],
    reply: [Reply, '回复', undefined, draft || trashed],
    forward: [Forward, '转发', undefined, draft || trashed],
    unread: [message.unread ? MailOpen : Mail, message.unread ? '标记为已读' : '标记为未读'],
    task: [
      SquareCheckBig,
      message.taskAdded ? '移除本地待办' : '添加为任务',
      Boolean(message.taskAdded),
    ],
    popout: [SquareArrowOutUpRight, '在新窗口打开'],
    labels: [Tag, '标签'],
    star: [Star, message.star ? '取消星标' : '星标', Boolean(message.star)],
  };
  return (
    <div className="mx-detail-actions" role="group" aria-label="邮件操作">
      {groups.map((group) => (
        <div className="mx-action-group" key={group[0]}>
          {group.map((id) => {
            const [Icon, label, pressed, unavailable] = options[id];
            const binding = mailDetailBindings[id];
            const shortcut = shortcutHint(binding, '+');
            const disabled = (readOnly && !allowedActions?.includes(id)) || unavailable;
            const props = {
              type: 'button',
              className: 'mx-detail-action',
              'data-mail-action': id,
              'aria-label': label,
              'aria-keyshortcuts': disabled ? undefined : ariaShortcut(binding),
              'aria-pressed': pressed,
              disabled,
              children: (
                <Icon
                  size={arrowActions.has(id) ? 19 : 18}
                  strokeWidth={1.75}
                  aria-hidden="true"
                  fill={id === 'star' && pressed ? 'currentColor' : 'none'}
                />
              ),
            };
            if (id === 'labels' || id === 'snooze')
              return (
                <DropdownMenu key={id}>
                  <ActionTooltip
                    label={label}
                    shortcut={shortcut}
                    trigger={<DropdownMenuTrigger {...props} />}
                    disabled={disabled}
                  />
                  <WorkspaceMenuContent aria-label={label} className="mx-action-menu">
                    {id === 'labels'
                      ? labels.map((tag) => (
                          <WorkspaceMenuItem
                            key={tag}
                            kind="checkbox"
                            label={tag}
                            checked={message.labels?.includes(tag) ?? false}
                            onCheckedChange={() => onLabel(tag)}
                          />
                        ))
                      : [
                          ['1 小时后', 1],
                          ['4 小时后', 4],
                          ['24 小时后', 24],
                          ...(message.snoozeUntil ? [['取消稍后处理', 0]] : []),
                        ].map(([name, hours]) => (
                          <WorkspaceMenuItem
                            key={hours}
                            label={name}
                            onClick={() => onSnooze(hours)}
                          />
                        ))}
                  </WorkspaceMenuContent>
                </DropdownMenu>
              );
            return (
              <ActionTooltip
                key={id}
                label={label}
                shortcut={shortcut}
                trigger={<WorkspaceAction {...props} onClick={() => onAction(id)} />}
                disabled={disabled}
              />
            );
          })}
        </div>
      ))}
    </div>
  );
}

function copyText(text) {
  if (!text) return;
  try {
    void navigator.clipboard?.writeText(String(text));
  } catch {}
}

export function MailActionMenuItems({
  title,
  message,
  messages = [],
  blockSender: primarySender,
  blockedSenders = [],
  canUnread = true,
  unreadDisabled = false,
  unreadShortcut,
  canCopyLink = true,
  canPopout = true,
  popoutLabel = '在新窗口打开',
  popoutShortcut,
  canTrash = true,
  trashDisabled = false,
  trashShortcut,
  onUnread,
  onCopyLink,
  onCopySubject,
  onPopout,
  onPrint,
  onDownload,
  onViewRaw,
  originalLabels,
  onCopyId,
  onRequestBlock,
  onUnblock,
  onTrash,
}) {
  const trashed = message?.folder === '废纸篓';
  const isSenderBlocked = Boolean(
    primarySender?.email &&
      blockedSenders.some((item) => item.email?.toLowerCase() === primarySender.email),
  );
  const subjectText = title ?? message?.name ?? '';

  const unreadItems = [
    canUnread && {
      id: 'unread',
      label: message?.unread ? '标记为已读' : '标记为未读',
      Icon: message?.unread ? MailOpen : Mail,
      shortcut: unreadShortcut,
      disabled: unreadDisabled,
      onClick: onUnread,
    },
  ].filter(Boolean);

  const shareItems = [
    canCopyLink && {
      id: 'copyLink',
      label: '复制链接',
      Icon: Link2,
      onClick: onCopyLink ?? (() => copyText(typeof window !== 'undefined' ? window.location.href : '')),
    },
    {
      id: 'copySubject',
      label: '复制标题',
      Icon: Copy,
      onClick: onCopySubject ?? (() => copyText(subjectText)),
    },
    canPopout && {
      id: 'popout',
      label: popoutLabel,
      Icon: SquareArrowOutUpRight,
      shortcut: popoutShortcut,
      onClick: onPopout,
    },
  ].filter(Boolean);

  const exportItems = [
    {
      id: 'print',
      label: '打印邮件',
      Icon: Printer,
      onClick: onPrint ?? (() => typeof window !== 'undefined' && window.print?.()),
    },
    onDownload && {
      id: 'download',
      label: originalLabels ? '下载最新一封邮件' : '下载邮件副本',
      Icon: Download,
      onClick: onDownload,
    },
  ];

  const sourceItems = [
    {
      id: 'viewRaw',
      label: originalLabels ? '查看最新一封邮件原文' : '查看邮件内容',
      Icon: Code2,
      onClick: onViewRaw,
    },
    message?.id && {
      id: 'copyId',
      label: '复制 ID',
      Icon: Fingerprint,
      onClick: onCopyId ?? (() => copyText(message.id)),
    },
  ].filter(Boolean);

  const showBlockAction = Boolean(primarySender && (onRequestBlock || onUnblock));

  return (
    <>
      {unreadItems.map(({ id, label, Icon, shortcut, disabled, onClick }) => (
        <WorkspaceMenuItem
          key={id}
          rowId={id}
          label={label}
          icon={Icon}
          shortcut={shortcut}
          disabled={disabled}
          onClick={onClick}
        />
      ))}
      {unreadItems.length > 0 && shareItems.length > 0 && <DropdownMenuSeparator />}
      {shareItems.map(({ id, label, Icon, shortcut, onClick }) => (
        <WorkspaceMenuItem
          key={id}
          rowId={id}
          label={label}
          icon={Icon}
          shortcut={shortcut}
          onClick={onClick}
        />
      ))}
      <DropdownMenuSeparator />
      {exportItems.map(({ id, label, Icon, onClick }) => (
        <WorkspaceMenuItem key={id} rowId={id} label={label} icon={Icon} onClick={onClick} />
      ))}
      <DropdownMenuSeparator />
      {sourceItems.map(({ id, label, Icon, onClick }) => (
        <WorkspaceMenuItem key={id} rowId={id} label={label} icon={Icon} onClick={onClick} />
      ))}
      {(showBlockAction || canTrash) && <DropdownMenuSeparator />}
      {showBlockAction && (
        <WorkspaceMenuItem
          rowId="blockSender"
          label={isSenderBlocked ? '取消屏蔽' : '屏蔽发件人'}
          icon={Ban}
          onClick={() => {
            if (isSenderBlocked) void onUnblock?.(primarySender.email);
            else onRequestBlock?.(primarySender);
          }}
        />
      )}
      {canTrash && (
        <WorkspaceMenuItem
          rowId="trash"
          label={trashed ? '从废纸篓恢复' : '移至废纸篓'}
          icon={Trash2}
          shortcut={trashed ? undefined : trashShortcut}
          disabled={trashDisabled}
          variant={trashed ? undefined : 'destructive'}
          onClick={onTrash}
        />
      )}
    </>
  );
}

export function MailActionModals({
  blockSender,
  canMoveBlockedThread = true,
  onCloseBlock,
  onConfirmBlock,
  rawOpen,
  rawLoading = false,
  rawContent = '',
  rawError,
  rawKind,
  rawTrimmed,
  onCloseRaw,
  onDownloadRaw,
}) {
  const [moveToSpam, setMoveToSpam] = useState(false);
  const closeBlock = () => {
    setMoveToSpam(false);
    onCloseBlock();
  };

  return (
    <>
      {blockSender && (
        <Modal title="屏蔽发件人" close={closeBlock} width="sm:max-w-lg">
          <div className="flex flex-col gap-4">
            <small className="text-muted-foreground">
              此操作只保存屏蔽名单，不会自动转移新邮件。
            </small>
            <Item variant="muted" size="sm">
              <ItemMedia variant="icon">
                <UserRound className="size-4 text-muted-foreground" aria-hidden="true" />
              </ItemMedia>
              <ItemContent className="min-w-0">
                <ItemTitle className="truncate">{blockSender.name}</ItemTitle>
                <ItemDescription className="truncate">{blockSender.email}</ItemDescription>
              </ItemContent>
            </Item>
            {canMoveBlockedThread && (
              <label className="flex cursor-pointer items-center gap-2.5">
                <Checkbox
                  checked={moveToSpam}
                  onCheckedChange={(checked) => setMoveToSpam(Boolean(checked))}
                  className="size-5 rounded-full"
                />
                <span>同时将当前线程移入垃圾邮件</span>
              </label>
            )}
            <Separator />
            <DialogFooter>
              <Button type="button" variant="outline" radius="lg" onClick={closeBlock}>
                取消
              </Button>
              <Button
                type="button"
                radius="lg"
                onClick={() => {
                  const chosen = canMoveBlockedThread && moveToSpam;
                  closeBlock();
                  void onConfirmBlock?.({ sender: blockSender, moveToSpam: chosen });
                }}
              >
                确认屏蔽
              </Button>
            </DialogFooter>
          </div>
        </Modal>
      )}
      {rawOpen && (
        <Modal title={rawKind === 'preview' ? '邮件内容' : '邮件原文'} close={onCloseRaw} width="sm:max-w-2xl">
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={rawLoading || !rawContent}
                onClick={() => copyText(rawContent)}
              >
                <Copy className="size-3.5" aria-hidden="true" />
                {rawTrimmed ? '复制预览' : '复制内容'}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={rawLoading || !onDownloadRaw}
                onClick={onDownloadRaw}
              >
                <Download className="size-3.5" aria-hidden="true" />
                {rawKind === 'mime' ? '下载 MIME' : rawKind === 'preview' ? '下载文本' : '下载 .eml'}
              </Button>
            </div>
            {rawKind === 'mime' && <small className="text-muted-foreground">邮箱服务只提供 MIME 内容，不含完整邮件头。</small>}
            {rawTrimmed && <small className="text-muted-foreground">仅预览开头，下载会保留完整返回内容。</small>}
            {rawError && <p role="alert">{rawError}</p>}
            {!rawError && <pre className="max-h-96 overflow-auto rounded-[var(--radius-lg)] border border-border bg-muted/40 p-3 text-xs whitespace-pre-wrap break-all">
              {rawLoading ? '正在读取邮件原文…' : rawContent || '暂无邮件原文内容'}
            </pre>}
          </div>
        </Modal>
      )}
    </>
  );
}

export function MailThreadHeader({
  title,
  message,
  messages = [],
  ownAddress = '',
  contactPictures = {},
  labels = [],
  onLabel,
  onAction,
  onContactCopy,
  onContactDraft,
  readOnly = false,
  allowedActions = [],
  blockedSenders = [],
  blockSender,
  loadBlockSender,
  canMoveBlockedThread,
  onBlockSender,
  onUnblockSender,
  readSource,
  mailSource,
}) {
  const canDo = (id) => (!readOnly || allowedActions.includes(id)) && onAction;
  const participants = extractThreadParticipants(messages, ownAddress);
  const senderMenu = useMailBlockSender(loadBlockSender, blockSender);
  const selectedLabels = message?.labels ?? [];

  const [blockTarget, setBlockTarget] = useState(null);
  const previewSource = useMailSource();
  const source = mailSource ?? previewSource;
  const reader = readSource ?? (() => readMailPreview(messages.at(-1) ?? message));

  return (
    <div className="mx-thread-title-group">
      <div className="mx-thread-title-row">
        <h2>{title}</h2>
        <DropdownMenu onOpenChange={senderMenu.onOpenChange}>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="mx-thread-more-btn cursor-pointer rounded-full"
                aria-label="更多邮件操作"
              />
            }
          >
            <MoreHorizontal className="size-3.5" strokeWidth={1.6} aria-hidden="true" />
          </DropdownMenuTrigger>
          <WorkspaceMenuContent align="start" aria-label="更多邮件操作" className="mx-action-menu">
            <MailActionMenuItems
              title={title}
              message={message}
              messages={messages}
              blockSender={senderMenu.sender}
              blockedSenders={blockedSenders}
              canUnread={Boolean(canDo('unread'))}
              canPopout={Boolean(canDo('popout'))}
              canTrash={Boolean(canDo('trash'))}
              onUnread={() => onAction('unread')}
              onPopout={() => onAction('popout')}
              originalLabels={Boolean(readSource)}
              onDownload={() => void source.download(reader, title)}
              onViewRaw={() => void source.open(reader, title)}
              onRequestBlock={onBlockSender ? (sender) => setBlockTarget(sender) : undefined}
              onUnblock={onUnblockSender}
              onTrash={() => onAction('trash')}
            />
          </WorkspaceMenuContent>
        </DropdownMenu>
      </div>
      <MailActionModals
        blockSender={blockTarget}
        canMoveBlockedThread={canMoveBlockedThread}
        onCloseBlock={() => setBlockTarget(null)}
        onConfirmBlock={(payload) => onBlockSender?.(payload)}
        {...source.modal}
      />
      <div className="mx-thread-pills" role="group" aria-label="标签与联系人">
        {labels.length > 0 && onLabel && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="mx-thread-pill cursor-pointer rounded-full"
                />
              }
            >
              <Plus className="size-3.5" aria-hidden="true" />
              添加标签
            </DropdownMenuTrigger>
            <WorkspaceMenuContent align="start" aria-label="添加标签" className="mx-action-menu">
              {labels.map((tag) => (
                <WorkspaceMenuItem
                  key={tag}
                  kind="checkbox"
                  label={tag}
                  checked={selectedLabels.includes(tag)}
                  onCheckedChange={() => onLabel(tag)}
                />
              ))}
            </WorkspaceMenuContent>
          </DropdownMenu>
        )}
        {participants.map((person) => {
          const actions = [
            {
              id: 'copyEmail',
              label: '复制邮箱',
              Icon: Copy,
              disabled: !person.email,
              onSelect: () =>
                onContactCopy ? onContactCopy(person.email) : copyText(person.email),
            },
            {
              id: 'copyName',
              label: '复制姓名',
              Icon: Copy,
              onSelect: () =>
                onContactCopy ? onContactCopy(person.name) : copyText(person.name),
            },
            !readOnly &&
              onContactDraft && {
                id: 'compose',
                label: '写邮件',
                Icon: Mail,
                disabled: !person.email,
                onSelect: () => onContactDraft(person.email),
              },
          ].filter(Boolean);
          return (
            <MailContactIdentityMenu
              key={person.key}
              name={person.name}
              email={person.email}
              avatarUrl={contactPictures[person.email?.toLowerCase()]}
              initials={person.initials}
              label={person.display}
              actions={actions}
              triggerClassName="mx-thread-pill cursor-pointer rounded-full"
            />
          );
        })}
      </div>
    </div>
  );
}
