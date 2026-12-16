import { useEffect, useState } from 'react';
import { ContactRound, History, StickyNote } from 'lucide-react';
import { people } from '@/services/demo-records';
import { RecordStatusBadge } from '@/components/common/RecordStatusBadge';
import { ChatAvatar } from '@/components/common/ChatAvatar';
import { Button } from '@/components/ui/button';
import { WebsiteConversationInfo } from './WebsiteConversationInfo';
import { chatChannelNames } from '@/config/chat-channels';
import { chatIdentity, formatChatConversationNumber } from '@/lib/chat-identity';

export interface ExternalContactSummary {
  name: string;
  email: string;
}

export interface ContactSource {
  id?: string;
  name?: string;
  from?: string;
  customer?: string;
  contact?: string;
  email?: string;
  channel?: string;
  note?: string;
  status?: string;
  crmSource?: string;
  live?: boolean;
  displayNumber?: string | number;
  visitorName?: string;
  visitorId?: string;
  avatarUrl?: string;
  avatar?: string;
  contactId?: string | null;
  externalContacts?: readonly ExternalContactSummary[];
}

export interface ContactProfileProps {
  source?: ContactSource | null;
  route: string;
}

export function ContactProfile({ source, route }: ContactProfileProps) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const externals = source?.externalContacts ?? [];
  useEffect(() => {
    setSelectedIndex(0);
  }, [source?.id, source?.email]);
  const selectedExternal = externals[selectedIndex];
  const name =
    selectedExternal?.name ??
    source?.from ??
    source?.customer ??
    (route === 'contacts' ? source?.name : null);
  const activeEmail = selectedExternal?.email ?? source?.email;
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
  const channelName =
    source?.channel && source.channel in chatChannelNames
      ? chatChannelNames[source.channel as keyof typeof chatChannelNames]
      : undefined;
  const fields: Array<[string, string | null | undefined]> = [
    [
      '联系渠道',
      route === 'chat'
        ? channelName
        : (person?.channel ?? (route === 'mail' ? '邮件' : source?.channel)),
    ],
    ['联系方式', person?.contact ?? activeEmail ?? (name.includes('@') ? name : null)],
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
      {externals.length > 1 && (
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="切换外部联系人">
          {externals.map((item, idx) => (
            <Button
              key={item.email}
              type="button"
              size="sm"
              variant={idx === selectedIndex ? 'secondary' : 'outline'}
              onClick={() => setSelectedIndex(idx)}
            >
              {item.name}
            </Button>
          ))}
        </div>
      )}
      <div className="flex items-center gap-3">
        {route === 'chat' && source ? (
          <ChatAvatar
            identity={chatIdentity({
              id: source.id ?? '',
              channel: source.channel ?? '',
              contactId: source.contactId,
            })}
            channel={source.channel}
            size="lg"
          />
        ) : (
          <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-(--shell-tint) text-lg font-medium">
            {name.slice(0, 1)}
          </span>
        )}
        <div className="flex min-w-0 flex-col gap-1">
          <h2 className="break-words text-sm font-medium">{name}</h2>
          {route !== 'chat' && (
            <p className="text-xs text-(--shell-ink-soft)">
              {source?.crmSource === 'browser'
                ? '客户资料仅保存在当前浏览器'
                : source?.live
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
      {route === 'chat' && source && <WebsiteConversationInfo conversation={source} />}
      {!person && (
        <p className="text-xs text-(--shell-ink-soft)">尚未关联客户，仅显示当前记录已有信息。</p>
      )}
    </section>
  );
}

export function ContactHistoryView({ source }: { source?: ContactSource | null }) {
  if (!source?.from && !source?.email && !source?.customer) {
    return (
      <div className="m-auto flex flex-col items-center gap-3 text-center">
        <History className="size-8 text-(--shell-ink-soft)" />
        <h2 className="text-sm font-medium">暂无沟通上下文</h2>
        <p className="text-xs text-(--shell-ink-soft)">打开一封邮件或会话后，在此查看当前沟通记录。</p>
      </div>
    );
  }
  return (
    <section aria-label="历史沟通记录" className="flex flex-col gap-3">
      <div className="rounded-xl border border-(--shell-line) bg-(--shell-auth-field) p-3">
        <p className="text-xs text-(--shell-ink-soft)">当前主题</p>
        <p className="mt-1 text-sm font-medium break-words">{source.name ?? '（无主题）'}</p>
        {source.email && (
          <p className="mt-1 text-xs text-(--shell-ink-soft) break-all">{source.email}</p>
        )}
      </div>
      <p className="text-xs text-(--shell-ink-soft)">
        仅展示当前会话已加载的真实往来记录，不生成占位历史数据。
      </p>
    </section>
  );
}

export function ContactNotesView({ source }: { source?: ContactSource | null }) {
  const note = source?.note?.trim();
  if (!source?.from && !source?.email && !source?.customer) {
    return (
      <div className="m-auto flex flex-col items-center gap-3 text-center">
        <StickyNote className="size-8 text-(--shell-ink-soft)" />
        <h2 className="text-sm font-medium">暂无选中联系人</h2>
        <p className="text-xs text-(--shell-ink-soft)">选择联系人后可查看其关联备注。</p>
      </div>
    );
  }
  return (
    <section aria-label="联系人备注" className="flex flex-col gap-3">
      {note ? (
        <div className="rounded-xl border border-(--shell-line) bg-(--shell-auth-field) p-3 text-sm whitespace-pre-wrap">
          {note}
        </div>
      ) : (
        <p className="text-xs text-(--shell-ink-soft)">该联系人暂无保存备注。</p>
      )}
    </section>
  );
}
