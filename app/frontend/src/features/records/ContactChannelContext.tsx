import type { ReactNode } from 'react';
import {
  AtSign,
  Clock3,
  Globe,
  Hash,
  MessageSquareText,
  Phone,
  Store,
  UserRound,
  type LucideIcon,
} from 'lucide-react';
import { chatPresenceLabel } from '@/components/common/ContactAvatar';
import { DateTimeText } from '@/components/common/datetime';
import { RecordStatusBadge } from '@/components/common/RecordStatusBadge';
import { chatChannelNames, type ChatChannelKey } from '@/config/chat-channels';
import { formatChatConversationNumber } from '@/lib/chat-identity';
import { chatStates, type ChatStateKey } from '@/lib/chat-record';
import type { ContactSource } from './ContactProfile';
import { WebsiteConversationInfo } from './WebsiteConversationInfo';

type Row = [string, LucideIcon, ReactNode];

function channelRows(channel: ChatChannelKey, source: ContactSource): Row[] {
  const { handle, account, presence } = source.chatContext ?? {};
  switch (channel) {
    case 'instagram':
      return [
        ['用户名', AtSign, handle && '@' + handle.replace(/^@/, '')],
        ['收件账号', Store, account],
      ];
    case 'facebook':
      return [
        ['用户名称', UserRound, handle],
        ['接待主页', Store, account],
      ];
    case 'whatsapp':
      return [
        [handle && /^\+?\d{6,15}$/.test(handle) ? '手机号码' : '用户账号', Phone, handle],
        ['商家账号', Store, account],
      ];
    case 'wechat':
      return [
        ['微信号', AtSign, handle],
        ['接待客服', UserRound, account],
      ];
    case 'web':
      return [
        ['接待站点', Globe, account],
        ['访客状态', UserRound, presence && chatPresenceLabel[presence]],
      ];
  }
}

export function ContactChannelContext({ source }: { source: ContactSource }) {
  if (!source.channel || !Object.hasOwn(chatChannelNames, source.channel)) return null;
  const channel = source.channel as ChatChannelKey;
  const { displayNumber, status: state, updatedAt, topic, session, providerLabel, unreadCount } = source.chatContext ?? {};
  const status =
    state && Object.hasOwn(chatStates, state)
      ? chatStates[state as ChatStateKey].name
      : null;
  const rows: Row[] = [
    ...channelRows(channel, source),
    ['接入方式', Store, providerLabel],
    ['未读消息', MessageSquareText, unreadCount !== undefined && unreadCount > 0 ? unreadCount : null],
    ['对话编号', Hash, formatChatConversationNumber(displayNumber)],
    ['咨询主题', MessageSquareText, topic],
    ['最近更新', Clock3, updatedAt && <DateTimeText value={updatedAt} mode="detail" />],
  ];
  return (
    <section aria-label="对话信息" className="flex min-w-0 flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-foreground">{chatChannelNames[channel]}</h3>
        {status && <RecordStatusBadge>{status}</RecordStatusBadge>}
      </div>
      <dl className="flex min-w-0 flex-col gap-3 text-xs">
        {rows.map(([label, Icon, value]) =>
          value ? (
            <div key={label} className="flex min-w-0 items-start justify-between gap-2">
              <dt className="flex shrink-0 items-center gap-1.5 text-(--color-text-muted)">
                <Icon className="size-3.5" aria-hidden="true" />
                {label}
              </dt>
              <dd className="min-w-0 text-right wrap-anywhere">{value}</dd>
            </div>
          ) : null,
        )}
      </dl>
      {channel === 'web' && session && <WebsiteConversationInfo session={session} />}
    </section>
  );
}
