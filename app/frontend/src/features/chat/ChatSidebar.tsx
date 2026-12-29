import { Archive, Inbox, Layers, Mail, MessageSquare, Star } from 'lucide-react';
import { chatChannelNames } from '@/config/chat-channels';
import instagramLogo from '@/assets/brands/integrations/instagram.png';
import facebookLogo from '@/assets/brands/integrations/facebook.png';
import whatsappLogo from '@/assets/brands/integrations/whatsapp.svg';
import wechatLogo from '@/assets/brands/integrations/wechat.svg';
import {
  WorkspaceSidebarToggleButton,
  WorkspaceSplitSidebar,
} from '@/components/common/WorkspaceSplit';
import {
  WorkspaceNavigation,
  WorkspaceNavigationCount,
} from '@/components/common/WorkspaceNavigation';
import { WorkspaceSearch } from '@/components/common/WorkspaceField';
import { chatChannelIcons, type ChatChannel } from '@/components/common/ChatChannelIcons';
import { chatStates } from '@/services/chat/chat-state';
import type { ChatStateKey } from '@/lib/chat-record';
import type { WorkspaceChatAccount } from '@/hooks/useSocialInbox';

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

export type ChatNavFilter = 'all' | 'unread' | 'starred' | 'archived' | ChatStateKey;

export function chatFilters(example: boolean, canStar: boolean, loadedUnreadCount: number) {
  return [
    { id: 'all', name: '全部会话', icon: Inbox, compact: true },
    {
      id: 'unread',
      name: '未读会话',
      icon: Mail,
      compact: true,
      trailing: loadedUnreadCount > 0 && (
        <WorkspaceNavigationCount title="已加载的未读会话">
          {loadedUnreadCount}
        </WorkspaceNavigationCount>
      ),
    },
    ...(canStar ? [{ id: 'starred', name: '星标会话', icon: Star, compact: true }] : []),
    ...(example
      ? Object.entries(chatStates).map(([id, state]) => ({
          id,
          name: state.name,
          icon: id === 'resolved' ? Archive : MessageSquare,
          compact: true,
        }))
      : [{ id: 'archived', name: '已归档', icon: Archive, compact: true }]),
  ];
}

export interface ChatSidebarProps {
  example: boolean;
  filter: ChatNavFilter;
  onFilterChange: (next: ChatNavFilter) => void;
  query: string;
  onSearchChange: (next: string) => void;
  accounts: WorkspaceChatAccount[];
  selectedAccountId: string;
  onAccountChange: (accountId: string) => void;
  filters: ReturnType<typeof chatFilters>;
  unreadByAccount: ReadonlyMap<string, number>;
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
  filters,
  unreadByAccount,
  onCollapseSidebar,
}: ChatSidebarProps) {
  return (
    <WorkspaceSplitSidebar className="cx-nav" aria-label="会话导航">
      <header
        data-compact-navigation=""
        className="workspace-split-toolbar workspace-pane-header workspace-sidebar-header"
      >
        <h2 className="text-sm font-semibold">会话</h2>
        {onCollapseSidebar && (
          <WorkspaceSidebarToggleButton collapsed={false} onToggle={onCollapseSidebar} />
        )}
      </header>
      <WorkspaceSearch
        appearance="surface"
        aria-label={example ? '搜索访客会话' : '搜索会话'}
        placeholder={example ? '搜访客、主题或消息' : '搜索联系人、账号或消息'}
        value={query}
        onChange={(event) => onSearchChange(event.target.value)}
      />

      {accounts.length > 0 ? (
        <div className="cx-account-section">
          <div className="cx-nav-heading flex justify-between">
            <span>渠道</span>
            <span title="已加载的未读会话">未读</span>
          </div>
          <div className="workspace-split-scroll workspace-scroll-no-gutter" data-channel-scroll="">
            <WorkspaceNavigation
              label="聊天账号筛选"
              current={selectedAccountId}
              onSelect={onAccountChange}
              rows={[
                {
                  id: 'all',
                  name: '全部渠道',
                  icon: Layers,
                  compact: true,
                },
                ...accounts.map((acc) => {
                  const count = unreadByAccount.get(acc.id);
                  return {
                    id: acc.id,
                    name: acc.label,
                    title: `${chatChannelNames[acc.channel]} · ${acc.label}`,
                    icon: makeChannelLogoIcon(acc.channel),
                    compact: true,
                    trailing: count ? (
                      <WorkspaceNavigationCount title={`${count} 个已加载的未读会话`}>
                        {count}
                      </WorkspaceNavigationCount>
                    ) : null,
                  };
                }),
              ]}
            />
          </div>
        </div>
      ) : null}

      <div className="cx-nav-section" data-conversation-management="">
        <div className="cx-nav-heading">会话管理</div>
        <WorkspaceNavigation
          label="会话分类"
          current={filter}
          onSelect={(next) => onFilterChange(next as ChatNavFilter)}
          rows={filters}
        />
      </div>
    </WorkspaceSplitSidebar>
  );
}
