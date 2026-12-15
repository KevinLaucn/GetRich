import { ContactRound } from 'lucide-react';
import { people } from '@/services/demo-records';
import { RecordStatusBadge } from '@/components/common/RecordStatusBadge';
import { ChatAvatar } from '@/components/common/ChatAvatar';
import { WebsiteConversationInfo } from './WebsiteConversationInfo';
import { chatChannelNames } from '@/config/chat-channels';
import { chatIdentity, formatChatConversationNumber } from '@/lib/chat-identity';

export function ContactProfile({ source, route }) {
  const name = source?.from ?? source?.customer ?? (route === 'contacts' ? source?.name : null);
  const person = source?.crmSource
    ? source
    : source?.live
      ? null
      : people.find((item) => item.name === name || item.contact === name);
  if (!name)
    return (
      <div className="m-auto flex flex-col items-center gap-3 text-center">
        <ContactRound className="size-8 text-(--shell-ink-soft)" />
        <h2 className="text-sm font-medium">暂无选中的联系人</h2>
        <p className="text-xs text-(--shell-ink-soft)">
          打开一封邮件、访客会话或客户记录，在这里查看资料。
        </p>
      </div>
    );
  const fields = [
    [
      '联系渠道',
      route === 'chat'
        ? chatChannelNames[source?.channel]
        : (person?.channel ?? (route === 'mail' ? '邮件' : source?.channel)),
    ],
    ['联系方式', person?.contact ?? source?.email ?? (name.includes('@') ? name : null)],
    ['当前主题', route === 'contacts' ? null : source?.name],
    [
      route === 'chat' ? '对话编号' : '记录编号',
      route === 'chat'
        ? formatChatConversationNumber(source?.displayNumber)
        : source?.live
          ? null
          : source?.id,
    ],
    ['备注', person?.note ?? source?.note],
  ];
  return (
    <section aria-label="联系人资料" className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto">
      <div className="flex items-center gap-3">
        {route === 'chat' ? (
          <ChatAvatar identity={chatIdentity(source)} channel={source.channel} size="lg" />
        ) : (
          <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-(--shell-tint) text-lg font-medium">
            {name.slice(0, 1)}
          </span>
        )}
        <div className="flex min-w-0 flex-col gap-1">
          <h2 className="break-words text-sm font-medium">{name}</h2>
          {route !== 'chat' && (
            <p className="text-xs text-(--shell-ink-soft)">
              {source.crmSource === 'browser'
                ? '客户资料仅保存在当前浏览器'
                : source.live
                  ? '来自当前邮件'
                  : '本地演示资料'}
            </p>
          )}
        </div>
      </div>
      {person?.status && (
        <div>
          <RecordStatusBadge>{person.status}</RecordStatusBadge>
        </div>
      )}
      <dl className="flex flex-col gap-4">
        {fields
          .filter(([, value]) => value)
          .map(([label, value]) => (
            <div key={label} className="flex flex-col gap-1 border-b border-(--shell-line) pb-3">
              <dt className="text-xs text-(--shell-ink-soft)">{label}</dt>
              <dd className="break-words text-sm">{value}</dd>
            </div>
          ))}
      </dl>
      {route === 'chat' && <WebsiteConversationInfo conversation={source} />}
      {!person && (
        <p className="text-xs text-(--shell-ink-soft)">尚未关联客户，仅显示当前记录已有信息。</p>
      )}
    </section>
  );
}
