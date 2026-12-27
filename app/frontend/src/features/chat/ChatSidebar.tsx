import { Archive, Inbox, Mail, MessageSquare, Users } from 'lucide-react';
import instagramLogo from '@/assets/brands/integrations/instagram.png';
import facebookLogo from '@/assets/brands/integrations/facebook.png';
import whatsappLogo from '@/assets/brands/integrations/whatsapp.svg';
import wechatLogo from '@/assets/brands/integrations/wechat.svg';
import {
  WorkspaceSidebarToggleButton,
  WorkspaceSplitSidebar,
} from '@/components/common/WorkspaceSplit';
import { WorkspaceNavigation, WorkspaceNavigationCount } from '@/components/common/WorkspaceNavigation';
import { WorkspaceSearch } from '@/components/common/WorkspaceField';
import { chatChannelIcons, type ChatChannel } from '@/components/common/ChatChannelIcons';
import { chatStates } from './chat-state';
import type { ChatStateKey } from '@/lib/chat-record';
import type { WorkspaceChatAccount } from './useSocialInbox';

const brandLogoByChannel: Partial<Record<ChatChannel, string>> = {
  instagram: instagramLogo,
  facebook: facebookLogo,
  whatsapp: whatsappLogo,
  wechat: wechatLogo,
};

function makeChannelLogoIcon(channel: string) {
  const src = brandLogoByChannel[channel as ChatChannel];
  if (src) {
    return function BrandLogoIcon({
      className,
      'aria-hidden': ariaHidden = true,
    }: {
      className?: string;
      'aria-hidden'?: boolean | 'true' | 'false';
    }) {
      return (
        <img
          src={src}
          alt=""
          aria-hidden={ariaHidden}
          className={(className ? className + ' ' : '') + 'object-contain'}
        />
      );
    };
  }
  return chatChannelIcons[channel as ChatChannel] ?? MessageSquare;
}

export type ChatNavFilter = 'all' | 'unread' | 'archived' | ChatStateKey;

export interface ChatSidebarProps {
  example: boolean;
  filter: ChatNavFilter;
  onFilterChange: (next: ChatNavFilter) => void;
  query: string;
  onSearchChange: (next: string) => void;
  accounts: WorkspaceChatAccount[];
  selectedAccountId: string;
  onAccountChange: (accountId: string) => void;
  loadedUnreadCount: number;
  onCollapseSidebar?: () => void;
}

export function ChatSidebar({
  example,
  filter,
  onFilterChange,
  query,
  onSearchChange,
  accounts,
  selectedAccountId,
  onAccountChange,
  loadedUnreadCount,
  onCollapseSidebar,
}: ChatSidebarProps) {
  const navRows = example
    ? [
        { id: 'all', name: '全部会话', icon: Inbox, compact: true },
        {
          id: 'unread',
          name: '未读会话',
          icon: Mail,
          compact: true,
          trailing:
            loadedUnreadCount > 0 ? (
              <WorkspaceNavigationCount title="已加载会话中的未读数">
                {loadedUnreadCount}
              </WorkspaceNavigationCount>
            ) : null,
        },
        ...Object.entries(chatStates).map(([key, meta]) => ({
          id: key,
          name: meta.name,
          icon: key === 'resolved' ? Archive : MessageSquare,
          compact: true,
        })),
      ]
    : [
        { id: 'all', name: '全部会话', icon: Inbox, compact: true },
        {
          id: 'unread',
          name: '未读会话',
          icon: Mail,
          compact: true,
          trailing:
            loadedUnreadCount > 0 ? (
              <WorkspaceNavigationCount title="已加载会话中的未读数">
                {loadedUnreadCount}
              </WorkspaceNavigationCount>
            ) : null,
        },
        { id: 'archived', name: '已归档', icon: Archive, compact: true },
      ];

  return (
    <WorkspaceSplitSidebar className="cx-nav workspace-split-scroll" aria-label="会话导航">
      <header className="workspace-split-toolbar workspace-pane-header workspace-sidebar-header">
        <h2 className="text-sm font-semibold">会话</h2>
        {onCollapseSidebar && (
          <WorkspaceSidebarToggleButton collapsed={false} onToggle={onCollapseSidebar} />
        )}
      </header>
      <WorkspaceSearch
        appearance="surface"
        aria-label={example ? '搜索访客会话' : '搜索会话'}
        placeholder={example ? '搜访客、主题或消息' : '搜已加载的会话'}
        value={query}
        onChange={(event) => onSearchChange(event.target.value)}
      />

      {!example && accounts.length > 0 ? (
        <div className="cx-account-section">
          <div className="cx-nav-heading">账号</div>
          <WorkspaceNavigation
            label="聊天账号筛选"
            current={selectedAccountId}
            onSelect={onAccountChange}
            rows={[
              {
                id: 'all',
                name: `全部账号 (${accounts.length})`,
                icon: Users,
                compact: true,
              },
              ...accounts.map((acc) => ({
                id: acc.id,
                name: acc.label,
                icon: makeChannelLogoIcon(acc.channel),
                compact: true,
              })),
            ]}
          />
        </div>
      ) : null}

      <div className="cx-nav-section">
        <div className="cx-nav-heading">会话管理</div>
        <WorkspaceNavigation
          label="会话分类"
          current={filter}
          onSelect={(next) => onFilterChange(next as ChatNavFilter)}
          rows={navRows}
        />
      </div>
    </WorkspaceSplitSidebar>
  );
}
