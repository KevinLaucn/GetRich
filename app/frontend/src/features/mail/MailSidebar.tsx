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
  type LucideIcon,
} from 'lucide-react';
import { WorkspaceSplitSidebar } from '@/components/common/WorkspaceSplit';
import { WorkspaceNavigation } from '@/components/common/WorkspaceNavigation';
import { WorkspaceSearch } from '@/components/common/WorkspaceField';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { Button } from '@/components/ui/button';
import { MailAccountMenu, type MailAccountMenuOption } from './MailAccountMenu';
import { isPlannedMailFolder, mailFolderRoutes } from './mail-location';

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
  junk: ShieldBan,
  trash: Trash2,
};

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
  unreadCount?: number | null;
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
  unreadCount = null,
  totalCount = null,
  readOnly = false,
  canCompose = !readOnly,
  composeDisabled = false,
}: MailSidebarProps) {
  const totalLabel = totalCount === null ? '' : String(totalCount);
  const unreadLabel = unreadCount !== null && unreadCount > 0 ? String(unreadCount) : '';
  const countLength = Math.max(unreadLabel.length, totalLabel.length);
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
        rows={mailFolderRoutes.map(([name, liveView, slug], index) => ({
          id: name,
          name,
          icon: folderIcons[slug] ?? Mail,
          compact: index < 7,
          className: 'mx-folder',
          disabled: isPlannedMailFolder(slug) || (readOnly && !liveView && slug !== 'drafts'),
          title: isPlannedMailFolder(slug) ? '暂未开放' : undefined,
          before: name === '所有邮件' ? <small className="mx-nav-section">资料库</small> : null,
          trailing:
            (name === '收件箱' && unreadLabel) || (name === '所有邮件' && totalLabel) ? (
              <span
                className="mx-folder-count"
                style={{ '--mail-count-length': countLength } as CSSProperties}
              >
                {name === '收件箱' ? (
                  <small className="workspace-nav-badge">{unreadLabel}</small>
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
