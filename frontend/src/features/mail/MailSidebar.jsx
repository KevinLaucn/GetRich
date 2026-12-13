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
} from 'lucide-react';
import { WorkspaceSplitSidebar } from '@/components/common/WorkspaceSplit';
import { WorkspaceNavigation } from '@/components/common/WorkspaceNavigation';
import { WorkspaceSearch } from '@/components/common/WorkspaceField';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { Button } from '@/components/ui/button';
import { MailAccountMenu } from './MailAccountMenu';
import { scheduledFolder } from './mail-schedule';

export const mailFolders = [
  ['收件箱', Inbox, 'inbox'],
  ['未读', Mail, 'unread'],
  ['收藏', Star, 'starred'],
  ['草稿', FileText],
  ['已发送', Send, 'sent'],
  [scheduledFolder, Clock],
  ['提醒', Bell],
  ['所有邮件', Mail, 'all'],
  ['已归档', Archive, 'archive'],
  ['共享', UsersRound],
  ['垃圾邮件', ShieldBan, 'junk'],
  ['废纸篓', Trash2, 'trash'],
];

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
  readOnly = false,
  composeDisabled = false,
}) {
  return (
    <WorkspaceSplitSidebar className="mx-nav workspace-split-scroll" aria-label="邮件文件夹">
      <Button
        type="button"
        variant="outline"
        size="lg"
        className="mx-write justify-start px-3"
        onClick={onCompose}
        disabled={readOnly || composeDisabled}
        title={readOnly ? '真实邮箱暂不支持发信' : composeDisabled ? '暂无可用发件账号' : undefined}
      >
        <Plus aria-hidden="true" /> 写邮件
      </Button>
      <WorkspaceSearch
        className="mx-search workspace-split-search"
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
        current={folder}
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
            ['收件箱', '未读'].includes(name) && unreadCount > 0 ? (
              <small>{unreadCount}</small>
            ) : null,
        }))}
      />
      {status && <small className="mx-demo">{status}</small>}
    </WorkspaceSplitSidebar>
  );
}
