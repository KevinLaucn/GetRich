import type { CSSProperties, ReactNode } from 'react';
import {
  Archive,
  Bell,
  Clock,
  FileText,
  Inbox,
  Mail,
  Plus,
  Send,
  ShieldBan,
  Star,
  Trash2,
  UsersRound,
  type LucideIcon,
} from 'lucide-react';
import { WorkspaceSplitSidebar } from '@/components/common/WorkspaceSplit';
import { WorkspaceNavigation } from '@/components/common/WorkspaceNavigation';
import { WorkspaceSearch } from '@/components/common/WorkspaceField';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { Button } from '@/components/ui/button';
import { MailAccountMenu, type MailAccountMenuOption } from './MailAccountMenu';
import { mailFolderRoutes } from './mail-location';

const folderIcons: Record<string, LucideIcon> = {
  inbox: Inbox,
  unread: Mail,
  starred: Star,
  drafts: FileText,
  sent: Send,
  scheduled: Clock,
  reminders: Bell,
  all: Mail,
  archive: Archive,
  shared: UsersRound,
  junk: ShieldBan,
  trash: Trash2,
};

const mailFolders: Array<[string, LucideIcon, string | undefined]> = mailFolderRoutes.map(
  ([name, view, slug]) => [name, folderIcons[slug] ?? Mail, view],
);

export interface MailSidebarProps {
  folder: string | null;
  query: string;
  onSearch: (value: string) => void;
  searchLabel?: string;
  onCompose?: () => void;
  accounts: MailAccountMenuOption[];
  selected?: MailAccountMenuOption | null;
  onAccountChange: (id: string) => void;
  onConnect?: () => void;
  onFolderChange: (folder: string) => void;
  note?: string;
  status?: ReactNode;
  unreadCount?: number;
  totalCount?: number | null;
  readOnly?: boolean;
  canCompose?: boolean;
  composeDisabled?: boolean;
}

export function MailSidebar({
  folder,
  query,
  onSearch,
  searchLabel = '搜索邮件',
  onCompose,
  accounts,
  selected,
  onAccountChange,
  onConnect,
  onFolderChange,
  note,
  status,
  unreadCount = 0,
  totalCount = null,
  readOnly = false,
  canCompose = !readOnly,
  composeDisabled = false,
}: MailSidebarProps) {
  const totalLabel = totalCount === null ? '' : String(totalCount);
  const countLength = Math.max(String(unreadCount).length, totalLabel.length);
  return (
    <WorkspaceSplitSidebar className="mx-nav workspace-split-scroll" aria-label="邮件文件夹">
      <Button
        type="button"
        variant="outline"
        size="lg"
        className="mx-write justify-start px-3"
        onClick={onCompose}
        disabled={!canCompose || composeDisabled}
        title={
          !canCompose
            ? '未启用真实邮箱发信'
            : composeDisabled
              ? '暂无可用发件账号'
              : undefined
        }
      >
        <Plus aria-hidden="true" /> 写邮件
      </Button>
      <WorkspaceSearch
        appearance="surface"
        className="mx-search"
        aria-label={searchLabel}
        placeholder={searchLabel}
        value={query}
        onChange={(event) => onSearch(event.target.value)}
      />
      <div className="mx-account">
        <small>账号</small>
        <MailAccountMenu
          sidebar
          accounts={accounts}
          selected={selected}
          onChange={onAccountChange}
          note={note}
        />
        <WorkspaceAction
          type="button"
          className="mx-connect"
          onClick={onConnect}
          disabled={!onConnect}
        >
          <Plus className="size-3.75" aria-hidden="true" />
          连接其他账号
        </WorkspaceAction>
      </div>
      <WorkspaceNavigation
        label="邮箱导航"
        current={folder ?? ''}
        onSelect={onFolderChange}
        rows={mailFolders.map(([name, icon, liveView], index) => ({
          id: name,
          name,
          icon,
          compact: index < 7,
          className: 'mx-folder',
          disabled: readOnly && !liveView,
          title: readOnly && !liveView ? '真实邮箱暂未接入此功能' : undefined,
          before: name === '所有邮件' ? <small className="mx-nav-section">资料库</small> : null,
          trailing:
            (name === '收件箱' && unreadCount > 0) || (name === '所有邮件' && totalLabel) ? (
              <span
                className="mx-folder-count"
                style={{ '--mail-count-length': countLength } as CSSProperties}
              >
                {name === '收件箱' ? (
                  <small className="workspace-nav-badge">{unreadCount}</small>
                ) : (
                  <span className="text-muted-foreground">{totalLabel}</span>
                )}
              </span>
            ) : null,
        }))}
      />
      {status && <small className="mx-demo">{status}</small>}
    </WorkspaceSplitSidebar>
  );
}
