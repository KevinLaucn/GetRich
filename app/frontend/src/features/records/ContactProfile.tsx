import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ContactRound, ExternalLink, History, Link2, StickyNote, UserPlus } from 'lucide-react';
import { people } from '@/services/demo-records';
import { RecordStatusBadge } from '@/components/common/RecordStatusBadge';
import { ChatAvatar } from '@/components/common/ChatAvatar';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/reui/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { WorkspaceInput, WorkspaceTextarea } from '@/components/common/WorkspaceField';
import { WebsiteConversationInfo } from './WebsiteConversationInfo';
import { chatChannelNames } from '@/config/chat-channels';
import { chatIdentity, formatChatConversationNumber } from '@/lib/chat-identity';
import { contactDetailPath } from '@/config/page-paths';
import { navigateTo } from '@/lib/browser-navigation';
import {
  addCrmIdentityApi,
  createCrmRecordApi,
  crmScopeKey,
  fetchCrmSnapshot,
  lookupCrmIdentityApi,
  patchCrmRecordApi,
  type CrmRecord,
} from '@/services/crm';
import { usesLocalAccountApi } from '@/services/auth/account-session';
import { isDesktopRuntime } from '@/lib/platform';
import { cachePolicies, queryKeys } from '@/lib/query-client';
import { notify } from '@/components/common/notifications';
import { readCRM, subscribeCRM } from '@/services/crm-browser-store';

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

function useMatchedCrmContact(source?: ContactSource | null, route?: string) {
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
  const channel = route === 'mail' ? 'email' : (source?.channel ?? 'web').trim().toLowerCase();
  const lookupValue =
    (channel === 'email' ? activeEmail : source?.contact ?? activeEmail ?? source?.visitorId) ?? '';

  const isLiveServer = Boolean(source?.live) && (usesLocalAccountApi || isDesktopRuntime());
  const scope = crmScopeKey();

  const localSnapshot = useSyncExternalStore(subscribeCRM, readCRM, readCRM);

  const lookupQuery = useQuery({
    queryKey: [...queryKeys.crm.all, 'lookup', scope, channel, lookupValue.trim().toLowerCase()],
    queryFn: () => lookupCrmIdentityApi(channel, lookupValue.trim()),
    enabled: isLiveServer && Boolean(lookupValue.trim()),
    staleTime: cachePolicies.mailDetail.staleTime,
    gcTime: cachePolicies.mailDetail.gcTime,
  });

  const contacts = localSnapshot.contacts;
  const localMatched = useMemo<CrmRecord | null>(() => {
    if (isLiveServer || !lookupValue.trim()) return null;
    const normalized = lookupValue.trim().toLowerCase();
    const matches = contacts.filter(
      (c) =>
        c.contact?.trim().toLowerCase() === normalized ||
        c.identities?.some(
          (ident) =>
            ident.channel.toLowerCase() === channel &&
            ident.externalValue.trim().toLowerCase() === normalized,
        ),
    );
    return matches.length === 1 ? matches[0] : null;
  }, [isLiveServer, lookupValue, contacts, channel]);

  return {
    selectedIndex,
    setSelectedIndex,
    externals,
    name,
    activeEmail,
    channel,
    lookupValue,
    isLiveServer,
    lookup: lookupQuery.data,
    localMatched,
    scope,
  };
}

export function ContactProfile({ source, route }: ContactProfileProps) {
  const {
    selectedIndex,
    setSelectedIndex,
    externals,
    name,
    activeEmail,
    channel,
    lookupValue,
    isLiveServer,
    lookup,
    localMatched,
    scope,
  } = useMatchedCrmContact(source, route);

  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [creatingBusy, setCreatingBusy] = useState(false);
  const [linking, setLinking] = useState(false);
  const [linkSearch, setLinkSearch] = useState('');
  const [linkingBusy, setLinkingBusy] = useState(false);
  // Exact identity matching is enough for the sidebar. The old full directory
  // is required only by the explicit "associate existing customer" picker.
  const linkDirectory = useQuery({
    queryKey: queryKeys.crm.snapshot(scope),
    queryFn: ({ signal }) => fetchCrmSnapshot({ dataSource: 'live' }, null, signal),
    enabled: isLiveServer && linking,
    ...cachePolicies.mailList,
  });


  const matchedCandidate =
    lookup?.exactContactId
      ? lookup.matches.find((m) => m.contactId === lookup.exactContactId)
      : undefined;

  const person = source?.crmSource
    ? source
    : matchedCandidate
      ? {
          id: matchedCandidate.contactId,
          name: matchedCandidate.name,
          contact: matchedCandidate.primaryContact ?? lookupValue,
          channel,
          status: undefined as string | undefined,
          note: undefined as string | undefined,
        }
      : localMatched
        ? localMatched
        : source?.live
          ? null
          : people.find((item) => item.name === name || item.contact === name);

  const matchedId = matchedCandidate?.contactId ?? localMatched?.id ?? null;

  if (!name) {
    return (
      <div className="m-auto flex flex-col items-center gap-3 text-center">
        <ContactRound className="size-8 text-(--shell-ink-soft)" />
        <h2 className="text-sm font-medium">暂无选中的联系人</h2>
        <p className="text-xs text-(--shell-ink-soft)">
          打开一封邮件、访客会话或客户记录，在这里查看资料。
        </p>
      </div>
    );
  }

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

  const linkCandidates = (linking ? linkDirectory.data?.snapshot.contacts ?? [] : []).filter((c) => {
    const q = linkSearch.trim().toLowerCase();
    if (!q) return true;
    return [c.name, c.contact, c.company].join(' ').toLowerCase().includes(q);
  });

  async function handleLinkToContact(targetContactId: string) {
    if (!lookupValue.trim()) return;
    setLinkingBusy(true);
    try {
      await addCrmIdentityApi(targetContactId, {
        channel,
        externalValue: lookupValue.trim(),
        displayName: name || undefined,
        linkSource: route === 'mail' ? 'mail' : 'chat',
      });
      notify.success({ title: '已关联到客户档案' });
      setLinking(false);
    } catch {
      notify.error({ title: '关联客户失败' });
    } finally {
      setLinkingBusy(false);
    }
  }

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
          <h2 className="break-words text-sm font-medium">{person?.name ?? name}</h2>
          {route !== 'chat' && (
            <p className="text-xs text-(--shell-ink-soft)">
              {matchedId
                ? '已关联客户档案'
                : source?.crmSource === 'browser'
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

      {matchedId && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="w-full justify-center"
          onClick={() => navigateTo(contactDetailPath(matchedId, 'overview', 'contact'))}
        >
          <ExternalLink className="size-3.5" />
          查看客户详情
        </Button>
      )}

      {lookup?.hasConflict && (
        <div className="rounded-lg border border-warning/40 bg-warning/10 p-2.5 text-xs">
          <p className="font-medium">匹配到多个同名联系方式客户：</p>
          <div className="mt-1.5 flex flex-col gap-1">
            {lookup.matches.map((m) => (
              <Button
                key={m.contactId}
                type="button"
                variant="ghost"
                size="xs"
                className="justify-between"
                onClick={() => navigateTo(contactDetailPath(m.contactId, 'overview', 'contact'))}
              >
                <span className="truncate">{m.name}</span>
                <ExternalLink className="size-3 shrink-0" />
              </Button>
            ))}
          </div>
        </div>
      )}

      {!matchedId && !lookup?.hasConflict && isLiveServer && lookupValue.trim() && (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              setNewName(name);
              setCreating(true);
            }}
          >
            <UserPlus className="size-3.5" />
            新建客户
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={() => setLinking(true)}>
            <Link2 className="size-3.5" />
            关联已有客户
          </Button>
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
      {!person && !lookup?.hasConflict && (
        <p className="text-xs text-(--shell-ink-soft)">尚未关联客户，仅显示当前记录已有信息。</p>
      )}

      {creating && (
        <Dialog open onOpenChange={(open: boolean) => !open && setCreating(false)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>新建并关联客户</DialogTitle>
              <DialogDescription>
                将 {lookupValue} 保存为新客户联系人。
              </DialogDescription>
            </DialogHeader>
            <WorkspaceInput
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="客户名称"
            />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreating(false)}>
                取消
              </Button>
              <Button
                type="button"
                disabled={creatingBusy || !newName.trim()}
                onClick={async () => {
                  setCreatingBusy(true);
                  try {
                    await createCrmRecordApi({
                      type: 'contact',
                      name: newName.trim(),
                      contact: lookupValue.trim(),
                      identities: [
                        {
                          channel,
                          externalValue: lookupValue.trim(),
                          displayName: newName.trim(),
                          isPrimary: true,
                          linkSource: route === 'mail' ? 'mail' : 'chat',
                        },
                      ],
                    });
                    notify.success({ title: '已创建并关联客户' });
                    setCreating(false);
                  } catch {
                    notify.error({ title: '创建客户失败' });
                  } finally {
                    setCreatingBusy(false);
                  }
                }}
              >
                {creatingBusy ? '保存中…' : '创建客户'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      {linking && (
        <Dialog open onOpenChange={(open: boolean) => !open && setLinking(false)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>关联已有客户</DialogTitle>
              <DialogDescription>
                将 {lookupValue} 关联到工作区中已有的客户档案。
              </DialogDescription>
            </DialogHeader>
            <WorkspaceInput
              value={linkSearch}
              onChange={(e) => setLinkSearch(e.target.value)}
              placeholder="搜索客户姓名、公司或联系方式…"
            />
            <div className="flex max-h-60 flex-col gap-1.5 overflow-y-auto">
              {linkDirectory.isPending ? (
                <p className="py-4 text-center text-xs text-muted-foreground" role="status">正在读取客户列表…</p>
              ) : linkDirectory.isError && !linkDirectory.data ? (
                <p className="py-4 text-center text-xs text-muted-foreground" role="status">
                  未能读取客户列表。 <Button variant="link" size="xs" onClick={() => void linkDirectory.refetch()}>重试</Button>
                </p>
              ) : linkCandidates.length === 0 ? (
                <p className="py-4 text-center text-xs text-muted-foreground">没有匹配的客户</p>
              ) : (
                linkCandidates.slice(0, 20).map((c) => (
                  <Button
                    key={c.id}
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={linkingBusy}
                    className="justify-between"
                    onClick={() => void handleLinkToContact(c.id)}
                  >
                    <span className="truncate">{c.name}</span>
                    {c.company && (
                      <Badge variant="secondary" className="ml-2 shrink-0 text-[10px]">
                        {c.company}
                      </Badge>
                    )}
                  </Button>
                ))
              )}
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setLinking(false)}>
                取消
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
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
  const { isLiveServer, lookup } = useMatchedCrmContact(source);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(source?.note ?? '');
  const [saving, setSaving] = useState(false);
  const note = source?.note?.trim();
  const matchedId = lookup?.exactContactId;

  if (!source?.from && !source?.email && !source?.customer) {
    return (
      <div className="m-auto flex flex-col items-center gap-3 text-center">
        <StickyNote className="size-8 text-(--shell-ink-soft)" />
        <h2 className="text-sm font-medium">暂无选中联系人</h2>
        <p className="text-xs text-(--shell-ink-soft)">选择联系人后可查看其关联备注。</p>
      </div>
    );
  }

  async function saveNote() {
    if (!matchedId) return;
    setSaving(true);
    try {
      await patchCrmRecordApi('contact', matchedId, { note: draft.trim() || null });
      notify.success({ title: '备注已同步更新' });
      setEditing(false);
    } catch {
      notify.error({ title: '保存备注失败' });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-label="联系人备注" className="flex flex-col gap-3">
      {editing ? (
        <div className="flex flex-col gap-2">
          <WorkspaceTextarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={4}
            placeholder="输入客户备注…"
          />
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => setEditing(false)}>
              取消
            </Button>
            <Button type="button" size="sm" disabled={saving} onClick={() => void saveNote()}>
              {saving ? '保存中…' : '保存'}
            </Button>
          </div>
        </div>
      ) : (
        <>
          {note ? (
            <div className="rounded-xl border border-(--shell-line) bg-(--shell-auth-field) p-3 text-sm whitespace-pre-wrap">
              {note}
            </div>
          ) : (
            <p className="text-xs text-(--shell-ink-soft)">该联系人暂无保存备注。</p>
          )}
          {isLiveServer && matchedId && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                setDraft(source?.note ?? '');
                setEditing(true);
              }}
            >
              {note ? '编辑备注' : '添加备注'}
            </Button>
          )}
        </>
      )}
    </section>
  );
}
