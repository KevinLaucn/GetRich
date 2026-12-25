import { ariaShortcut, mailListBindings, shortcutHint } from '@/lib/shortcuts/bindings';
import {
  Archive,
  Mail,
  MailOpen,
  RotateCcw,
  Star,
  StarOff,
  Trash2,
  X,
  type LucideIcon,
} from 'lucide-react';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { mailActionFields, type MailActionMessage, type MailBatchAction } from './mail-action-state';

const actions: Array<{
  id: MailBatchAction;
  icon: LucideIcon;
  label: string;
  danger?: boolean;
}> = [
  { id: 'archive', icon: Archive, label: '归档' },
  { id: 'restoreArchive', icon: RotateCcw, label: '恢复到收件箱' },
  { id: 'read', icon: MailOpen, label: '标记为已读' },
  { id: 'unread', icon: Mail, label: '标记为未读' },
  { id: 'star', icon: Star, label: '收藏' },
  { id: 'unstar', icon: StarOff, label: '取消收藏' },
  { id: 'restoreTrash', icon: RotateCcw, label: '从废纸篓恢复' },
  { id: 'trash', icon: Trash2, label: '移到废纸篓', danger: true },
];

export interface MailBulkToolbarProps {
  messages: MailActionMessage[];
  selectionCount?: number;
  open: boolean;
  setOpen: (open: boolean) => void;
  onClear: () => void;
  onApply: (actionId: MailBatchAction, label: string) => void;
}

export function MailBulkToolbar({
  messages,
  selectionCount = messages.length,
  open,
  setOpen,
  onClear,
  onApply,
}: MailBulkToolbarProps) {
  return (
    <div className="mx-bulk-position">
      <div className="mx-bulk-toolbar" role="toolbar" aria-label="批量邮件操作">
        <Button variant="ghost" size="icon-xs" aria-label="退出多选" onClick={onClear}>
          <X aria-hidden="true" />
        </Button>
        <span role="status">已选择 {selectionCount} 项</span>
        <DropdownMenu open={open} onOpenChange={setOpen}>
          <DropdownMenuTrigger
            render={
              <Button
                variant="outline"
                size="sm"
                className="rounded-full"
                aria-keyshortcuts={ariaShortcut(mailListBindings.bulkMenu)}
              />
            }
          >
            操作{' '}
            <kbd className="workspace-menu-keys">{shortcutHint(mailListBindings.bulkMenu)}</kbd>
          </DropdownMenuTrigger>
          <WorkspaceMenuContent className="w-48" align="center" side="top" aria-label="批量操作">
            {actions.map(({ id, icon: Icon, label, danger }) => {
              if (!messages.some((message) => mailActionFields(message, id))) return null;
              return (
                <div key={id}>
                  {danger && <DropdownMenuSeparator />}
                  <WorkspaceMenuItem
                    rowId={id}
                    label={label}
                    icon={Icon}
                    variant={danger ? 'destructive' : 'default'}
                    onClick={() => onApply(id, label)}
                  />
                </div>
              );
            })}
          </WorkspaceMenuContent>
        </DropdownMenu>
        <Button
          variant="outline"
          size="sm"
          className="rounded-full"
          onClick={onClear}
          aria-keyshortcuts={ariaShortcut(mailListBindings.clear)}
        >
          清除 <kbd className="workspace-menu-keys">{shortcutHint(mailListBindings.clear)}</kbd>
        </Button>
      </div>
    </div>
  );
}
