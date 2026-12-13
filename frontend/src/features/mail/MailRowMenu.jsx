import {
  Archive,
  Bell,
  BellOff,
  Check,
  Copy,
  EllipsisVertical,
  Folder,
  Link,
  Mail,
  MailOpen,
  SquareArrowOutUpRight,
  Star,
  Tag,
  Trash2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
} from '@/components/ui/dropdown-menu';
import { ContextMenu, ContextMenuTrigger } from '@/components/ui/context-menu';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';

const destinations = ['收件箱', '已归档', '垃圾邮件'];

function SubMenu({ icon, label, children, disabled }) {
  return (
    <DropdownMenuSub>
      <WorkspaceMenuItem kind="sub" icon={icon} label={label} disabled={disabled} />
      <WorkspaceMenuContent kind="sub">{children}</WorkspaceMenuContent>
    </DropdownMenuSub>
  );
}

function MailMenuItems({ message, labels, onAction, readOnly }) {
  const draft = message.folder === '草稿';
  const trashed = message.folder === '废纸篓';
  const run = (id, value) => () => onAction(id, message, value);
  return (
    <>
      <DropdownMenuGroup>
        {readOnly && <DropdownMenuLabel>只读邮箱</DropdownMenuLabel>}
        <WorkspaceMenuItem
          icon={message.unread ? MailOpen : Mail}
          label={message.unread ? '标记为已读' : '标记为未读'}
          shortcut={readOnly ? undefined : 'U'}
          disabled={readOnly}
          onClick={run('unread')}
        />
        <WorkspaceMenuItem
          icon={SquareArrowOutUpRight}
          label={readOnly ? '打开邮件' : '在新窗口打开'}
          shortcut={readOnly ? undefined : 'Shift + Enter'}
          onClick={run(readOnly ? 'open' : 'popout')}
        />
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <WorkspaceMenuItem
          icon={Star}
          label={message.star ? '取消收藏' : '收藏'}
          shortcut={readOnly ? undefined : 'S'}
          disabled={readOnly}
          onClick={run('star')}
        />
        {!draft && !trashed && (
          <>
            <WorkspaceMenuItem
              icon={message.muted ? Bell : BellOff}
              label={message.muted ? '取消静音' : '静音'}
              disabled={readOnly}
              onClick={run('mute')}
            />
            <SubMenu icon={Bell} label="稍后提醒" disabled={readOnly}>
              {[
                ['1 小时后', 1],
                ['4 小时后', 4],
                ['24 小时后', 24],
                ...(message.snoozeUntil > Date.now() ? [['取消稍后处理', 0]] : []),
              ].map(([label, hours]) => (
                <WorkspaceMenuItem key={hours} label={label} onClick={run('rowSnooze', hours)} />
              ))}
            </SubMenu>
          </>
        )}
        <SubMenu icon={Tag} label="添加标签" disabled={readOnly}>
          {labels.map((tag) => (
            <WorkspaceMenuItem
              key={tag}
              kind="checkbox"
              label={tag}
              checked={message.labels?.includes(tag) ?? false}
              onCheckedChange={run('rowLabel', tag)}
            />
          ))}
        </SubMenu>
        {!draft && !trashed && (
          <SubMenu icon={Folder} label="移到文件夹" disabled={readOnly}>
            {destinations.map((folder) => (
              <WorkspaceMenuItem
                key={folder}
                label={folder}
                icon={message.folder === folder ? Check : folder === '已归档' ? Archive : Folder}
                disabled={message.folder === folder}
                onClick={run('move', folder)}
              />
            ))}
          </SubMenu>
        )}
        {readOnly ? (
          <WorkspaceMenuItem icon={Copy} label="复制主题" onClick={run('copySubject')} />
        ) : (
          <>
            <WorkspaceMenuItem
              icon={Link}
              label="复制链接"
              shortcut="Ctrl + C"
              onClick={run('copyLink')}
            />
            <WorkspaceMenuItem icon={Copy} label="复制 ID" onClick={run('copyId')} />
          </>
        )}
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      <WorkspaceMenuItem
        icon={Trash2}
        label={trashed ? '从废纸篓恢复' : '删除'}
        shortcut={readOnly || trashed ? null : 'Delete'}
        disabled={readOnly}
        variant={trashed ? 'default' : 'destructive'}
        onClick={run('trash')}
      />
    </>
  );
}

export function MailRowMenu({ row, message, labels = [], onAction, readOnly = false }) {
  const props = { message, labels, onAction, readOnly };
  const handleKey = (event) => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.repeat ||
      event.altKey ||
      event.metaKey
    )
      return;
    if ((event.shiftKey && event.key === 'F10') || event.key === 'ContextMenu') {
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
    if (readOnly) return;
    const k = event.key.toLowerCase();
    const action = event.ctrlKey
      ? !event.shiftKey && k === 'c' && !window.getSelection()?.toString()
        ? 'copyLink'
        : null
      : event.shiftKey
        ? k === 'enter'
          ? 'popout'
          : null
        : { u: 'unread', s: 'star', delete: message.folder === '废纸篓' ? null : 'trash' }[k];
    if (!action) return;
    event.preventDefault();
    onAction(action, message);
  };
  return (
    <>
      <ContextMenu>
        <ContextMenuTrigger render={row} onKeyDown={handleKey} />
        <WorkspaceMenuContent kind="context" aria-label="邮件操作">
          <MailMenuItems {...props} />
        </WorkspaceMenuContent>
      </ContextMenu>
      <DropdownMenu>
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
        <WorkspaceMenuContent align="end" aria-label="邮件操作">
          <MailMenuItems {...props} />
        </WorkspaceMenuContent>
      </DropdownMenu>
    </>
  );
}
