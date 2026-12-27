import type { ReactNode } from 'react';
import {
  Archive,
  Bell,
  CircleAlert,
  Clock,
  FileText,
  Inbox,
  Flag,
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
import { Badge } from '@/components/reui/badge';
import { MailAccountMenu, type MailAccountMenuOption } from './MailAccountMenu';
import { isClassifiedMailFolder, isPlannedMailFolder, mailFolderRoutes } from './mail-location';
import { mailWorkflowLabels } from '@/config/mail-views';

const folderIcons: Record<string, LucideIcon> = {
  inbox: Inbox,
  important: Flag,
  other: Inbox,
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
  onSearchCompositionChange?: (composing: boolean) => void;
  searchLabel?: string;
  onCompose?: () => void;
  hasSendFailure?: boolean;
  sendFailureCount?: number;
  onOpenOutbox?: () => void;
  accounts: MailAccountMenuOption[];
  selected?: MailAccountMenuOption | null;
  onAccountChange: (id: string) => void;
  onConnect?: () => void;
  onFolderChange: (folder: string) => void;
  workflowView?: string;
  onWorkflowChange?: (view: string) => void;
  note?: string;
  status?: ReactNode;
  showInboxClassification?: boolean;
  inboxUnreadCount?: number | null;
  draftCount?: number | null;
  junkUnreadCount?: number | null;
  trashUnreadCount?: number | null;
  totalCount?: number | null;
  totalCountDescription?: string;
  importantCount?: number | null;
  readOnly?: boolean;
  canCompose?: boolean;
  composeDisabled?: boolean;
}

export function MailSidebar({
  folder,
  query,
  onSearch,
  onSearchCompositionChange,
  searchLabel = '搜索邮件',
  onCompose,
  hasSendFailure = false,
  sendFailureCount = 0,
  onOpenOutbox,
  accounts,
  selected,
  onAccountChange,
  onConnect,
  onFolderChange,
  workflowView,
  onWorkflowChange,
  note,
  status,
  showInboxClassification = true,
  inboxUnreadCount = null,
  draftCount = null,
  junkUnreadCount = null,
  trashUnreadCount = null,
  totalCount = null,
  totalCountDescription,
  importantCount = null,
  readOnly = false,
  canCompose = !readOnly,
  composeDisabled = false,
}: MailSidebarProps) {
  const renderCount = (count: number | null, description?: string) => {
    if (count === null) return null;
    const label = String(count);
    return (
      <Badge variant="outline" size="sm" className="mx-folder-count" title={description}>
        {label}
      </Badge>
    );
  };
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
        onCompositionStart={() => onSearchCompositionChange?.(true)}
        onBlur={() => onSearchCompositionChange?.(false)}
        onCompositionEnd={(event) => {
          onSearch(event.currentTarget.value);
          onSearchCompositionChange?.(false);
        }}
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
        rows={mailFolderRoutes.filter(([name]) => showInboxClassification || !isClassifiedMailFolder(name)).map(([name, liveView, slug], index) => ({
          id: name,
          name,
          icon: folderIcons[slug] ?? Mail,
          compact: slug !== 'all' && index < 6,
          className: 'mx-folder',
          disabled: isPlannedMailFolder(slug) || (readOnly && !liveView && slug !== 'drafts'),
          title: isPlannedMailFolder(slug)
            ? '暂未开放'
            : slug === 'inbox' && inboxUnreadCount !== null && inboxUnreadCount > 0 ? '收件箱未读邮件数'
              : slug === 'drafts' && draftCount !== null && draftCount > 0 ? '草稿数量'
              : slug === 'junk' && junkUnreadCount !== null && junkUnreadCount > 0 ? '垃圾邮件未读会话数'
              : slug === 'trash' && trashUnreadCount !== null && trashUnreadCount > 0 ? '废纸篓未读会话数'
              : undefined,
          before: name === '所有邮件' ? <small className="mx-nav-section">资料库</small> : null,
          trailing:
            slug === 'inbox' ? renderCount(inboxUnreadCount !== null && inboxUnreadCount > 0 ? inboxUnreadCount : null, '收件箱未读邮件数')
              : slug === 'drafts' ? renderCount(draftCount !== null && draftCount > 0 ? draftCount : null, '草稿数量')
              : slug === 'junk' ? renderCount(junkUnreadCount !== null && junkUnreadCount > 0 ? junkUnreadCount : null, '垃圾邮件未读会话数')
              : slug === 'trash' ? renderCount(trashUnreadCount !== null && trashUnreadCount > 0 ? trashUnreadCount : null, '废纸篓未读会话数')
              : slug === 'sent' && (sendFailureCount > 0 || hasSendFailure) ? (
                <span
                  role={onOpenOutbox ? 'button' : undefined}
                  tabIndex={onOpenOutbox ? 0 : undefined}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-xs font-medium text-destructive tabular-nums hover:bg-destructive/10"
                  data-mail-folder-send-failure
                  title="查看发送记录"
                  onClick={(event) => {
                    if (!onOpenOutbox) return;
                    event.stopPropagation();
                    onOpenOutbox();
                  }}
                  onKeyDown={(event) => {
                    if (!onOpenOutbox) return;
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      event.stopPropagation();
                      onOpenOutbox();
                    }
                  }}
                >
                  <CircleAlert className="size-3.5" aria-hidden="true" />
                  {sendFailureCount > 0 && <span aria-hidden="true">{sendFailureCount}</span>}
                  <span className="sr-only">
                    {sendFailureCount > 0
                      ? `${sendFailureCount} 封邮件发送失败或退信，点击查看发送记录`
                      : '有发送失败或退信，点击查看发送记录'}
                  </span>
                </span>
              )
              : null,
        }))}
      />
      {onWorkflowChange && (
        <WorkspaceNavigation
          label="邮件工作流"
          current={workflowView ?? ''}
          onSelect={onWorkflowChange}
          rows={mailWorkflowLabels.map((label, index) => ({
            id: label,
            name: label,
            icon: index === 0 ? Mail : Flag,
            className: 'mx-folder',
            before: index === 0 ? <small className="mx-nav-section">工作流</small> : null,
          }))}
        />
      )}
      {status && <small className="mx-demo">{status}</small>}
    </WorkspaceSplitSidebar>
  );
}
