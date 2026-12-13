import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import {
  Archive,
  ArchiveRestore,
  Ban,
  Clock,
  Forward,
  Mail,
  MailOpen,
  Reply,
  SquareArrowOutUpRight,
  SquareCheckBig,
  Star,
  Tag,
  Trash2,
} from 'lucide-react';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { ActionTooltip } from '@/components/common/ActionTooltip';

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
}) {
  const archived = message.folder === '已归档';
  const trashed = message.folder === '废纸篓';
  const draft = message.folder === '草稿';
  const options = {
    archive: [
      archived ? ArchiveRestore : Archive,
      archived ? '恢复到收件箱' : '归档',
      'E',
      undefined,
      draft || trashed,
    ],
    trash: [Trash2, trashed ? '从废纸篓恢复' : '删除', '#'],
    snooze: [Clock, '稍后处理', 'B', undefined, draft || trashed],
    mute: [Ban, message.muted ? '取消静音' : '静音', 'M', Boolean(message.muted), draft || trashed],
    reply: [Reply, '回复', 'R', undefined, draft || trashed],
    forward: [Forward, '转发', 'F', undefined, draft || trashed],
    unread: [
      message.unread ? MailOpen : Mail,
      message.unread ? '标记为已读' : '标记为未读',
      'Shift+U',
    ],
    task: [
      SquareCheckBig,
      message.taskAdded ? '移除本地待办' : '添加为任务',
      'Shift+T',
      Boolean(message.taskAdded),
    ],
    popout: [SquareArrowOutUpRight, '在新窗口打开', 'O'],
    labels: [Tag, '标签', 'L'],
    star: [Star, message.star ? '取消星标' : '星标', 'S', Boolean(message.star)],
  };
  return (
    <div className="mx-detail-actions" role="group" aria-label="邮件操作">
      {groups.map((group) => (
        <div className="mx-action-group" key={group[0]}>
          {group.map((id) => {
            const [Icon, label, shortcut, pressed, unavailable] = options[id];
            const disabled = readOnly || unavailable;
            const props = {
              type: 'button',
              className: 'mx-detail-action',
              'data-mail-action': id,
              'aria-label': label,
              'aria-keyshortcuts': disabled ? undefined : shortcut,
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
