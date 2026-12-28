import { useState, useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Building2,
  ChevronRight,
  ContactRound,
  Link2,
  Mail,
  MessageSquareText,
  Tags,
  UserPlus,
  UserRound,
} from 'lucide-react';
import { ContactIdentityHeader } from '@/components/common/ContactIdentityHeader';
import {
  WorkspaceInput,
  WorkspaceSearch,
  WorkspaceTextarea,
} from '@/components/common/WorkspaceField';
import { Modal } from '@/components/common/Modal';
import { notify } from '@/components/common/notifications';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { contactDetailPath } from '@/config/page-paths';
import type { DataSourceMode } from '@/config/data-source';
import type { CrmIdentityInput } from '@/generated/api/types.gen';
import { navigateTo } from '@/lib/browser-navigation';
import { cachePolicies, queryKeys } from '@/lib/query-client';
import type { ChatContactContext } from '@/services/chat/contact-context';
import { linkExampleContact, matchingContacts, saveExampleNote } from '@/services/contact-identity';
import { crmRows, readCRM, subscribeCRM } from '@/services/crm-browser-store';
import {
  addCrmIdentityApi,
  createCrmRecordApi,
  crmScopeKey,
  fetchCrmSnapshot,
  invalidateCrmQueries,
  lookupCrmIdentityApi,
  patchCrmRecordApi,
  resolveCrmMode,
  toCrmRecord,
  type CrmRecord,
} from '@/services/crm';
import { ContactChannelContext } from './ContactChannelContext';
import { ContactThreads } from './ContactThreads';

export interface ExternalContactSummary {
  name: string;
  email: string;
  avatarUrl?: string;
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
  live?: boolean;
  displayNumber?: string | number;
  visitorName?: string;
  visitorId?: string;
  avatarUrl?: string;
  avatar?: string;
  identityScope?: string;
  integrationAccountId?: string;
  chatContext?: ChatContactContext;
  externalContacts?: readonly ExternalContactSummary[];
}

interface ContactProfileProps {
  source?: ContactSource | null;
  route: string;
  dataSource: DataSourceMode;
  view: 'contact' | 'history' | 'notes';
  selectedEmail?: string;
  selectEmail: (email: string) => void;
  onNavigate?: () => void;
}

export function ContactProfile({
  source,
  route,
  dataSource,
  view,
  selectedEmail,
  selectEmail,
  onNavigate,
}: ContactProfileProps) {
  const mail = route === 'mail';
  const people = source?.externalContacts ?? [];
  const external = people.find((person) => person.email === selectedEmail) ?? people[0];
  const email = external?.email ?? source?.email;
  const name = external?.name || source?.from || source?.customer || source?.visitorName || email;
  const mode = resolveCrmMode({ dataSource });
  const visible = mode === 'example' ? !source?.live : mode !== 'empty' && source?.live;
  if (!source || !name || !visible) {
    return (
      <div className="m-auto flex flex-col items-center gap-3 text-center">
        <ContactRound className="size-8 text-(--shell-ink-soft)" />
        <h2 className="text-sm font-medium">暂无选中的联系人</h2>
        <p className="text-xs text-(--color-text-muted)">
          {mail ? '勾选一个邮件线程或打开邮件，查看联系人资料。' : '选择对话查看联系人资料。'}
        </p>
      </div>
    );
  }
  const account = source.integrationAccountId;
  const provider = source.identityScope;
  const identity: CrmIdentityInput = {
    channel: mail ? 'email' : (source.channel ?? 'web'),
    externalValue: (mail ? email : (source.contact ?? source.visitorId))?.trim() ?? '',
    identityScope: provider && account ? provider + ':' + account : undefined,
    integrationAccountId: account,
    displayName: source.chatContext?.handle || name,
    linkSource: mail ? 'mail' : 'chat',
  };
  return (
    <section aria-label="联系人资料" className="flex min-w-0 flex-col gap-4">
      {people.length > 1 && (
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="切换外部联系人">
          {people.map((person) => (
            <Button
              key={person.email}
              type="button"
              size="sm"
              className="max-w-full"
              aria-label={person.name + ' ' + person.email}
              aria-pressed={person.email === email}
              variant={person.email === email ? 'secondary' : 'outline'}
              onClick={() => selectEmail(person.email)}
            >
              <span className="truncate">{person.name || person.email}</span>
            </Button>
          ))}
        </div>
      )}
      <ContactCard
        key={JSON.stringify([
          mode,
          source.id,
          view,
          identity.channel,
          identity.externalValue,
          identity.identityScope,
        ])}
        source={source}
        identity={identity}
        onNavigate={onNavigate}
        mode={mode}
        view={view}
        name={name}
        email={email}
        avatarUrl={external ? external.avatarUrl : (source.avatarUrl ?? source.avatar)}
      />
    </section>
  );
}

function ContactCard({
  source,
  identity,
  onNavigate,
  mode,
  view,
  name,
  email,
  avatarUrl,
}: {
  source: ContactSource;
  identity: CrmIdentityInput;
  onNavigate?: () => void;
  mode: ReturnType<typeof resolveCrmMode>;
  view: ContactProfileProps['view'];
  name: string;
  email?: string;
  avatarUrl?: string;
}) {
  const sample = mode === 'example';
  function openContact(id: string) {
    onNavigate?.();
    navigateTo(contactDetailPath(id, 'overview', 'contact'));
  }
  const live = mode === 'live';
  const mail = identity.channel === 'email';
  const { channel, externalValue, identityScope, integrationAccountId } = identity;
  const sampleSnapshot = useSyncExternalStore(subscribeCRM, () =>
    readCRM(sample ? undefined : null),
  );
  const canMatch = Boolean(
    externalValue && (sample || (live && (mail || (identityScope && integrationAccountId)))),
  );
  const query = useQuery({
    queryKey: [
      ...queryKeys.crm.all,
      'lookup',
      crmScopeKey(),
      channel,
      identityScope,
      integrationAccountId,
      externalValue,
    ],
    queryFn: ({ signal }) =>
      lookupCrmIdentityApi(
        channel,
        externalValue,
        {
          identityScope: identityScope ?? undefined,
          integrationAccountId: integrationAccountId ?? undefined,
        },
        signal,
      ),
    enabled: canMatch && live,
    ...cachePolicies.crmDetail,
  });
  const localMatches =
    sample && canMatch ? matchingContacts(sampleSnapshot.contacts, identity) : [];
  const ambiguous = sample ? localMatches.length > 1 : query.data?.hasConflict;
  const candidates = sample
    ? localMatches
    : (query.data?.matches.map((m) => ({ id: m.contactId, name: m.name })) ?? []);
  const record = sample
    ? localMatches.length === 1
      ? crmRows(sampleSnapshot, 'contact').find((c) => c.id === localMatches[0].id)
      : undefined
    : query.data?.record
      ? toCrmRecord(query.data.record)
      : undefined;
  const matchedId = record?.id ?? query.data?.exactContactId ?? undefined;
  const loading = canMatch && live && query.isPending;
  const failed = canMatch && live && query.isError && !query.data;
  const resolved = canMatch && !loading && !failed && !ambiguous;
  const currentEmail =
    email || record?.identities?.find((i) => i.channel === 'email')?.externalValue;
  const threads = (sample || live) && !loading && (mail || Boolean(matchedId));
  return (
    <>
      <ContactIdentityHeader
        name={record?.name ?? name}
        identity={matchedId}
        email={currentEmail}
        avatarUrl={avatarUrl}
        identities={record?.identities}
        linked={resolved ? !!matchedId : null}
      />
      {loading ? (
        <div className="grid gap-3" aria-busy="true" aria-label="正在读取联系人资料">
          <Skeleton className="mx-auto h-7 w-36" />
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : failed ? (
        <div role="alert" className="text-center text-xs text-(--color-text-muted)">
          暂时无法读取客户资料。
          <Button size="xs" variant="link" onClick={() => void query.refetch()}>
            重试
          </Button>
        </div>
      ) : ambiguous ? (
        <div className="grid gap-2 text-xs">
          <p>有多个客户使用此联系方式，请核对档案。</p>
          {candidates.map((c) => (
            <Button
              key={c.id}
              variant="outline"
              size="sm"
              className="min-w-0 justify-between"
              onClick={() => openContact(c.id)}
            >
              <span className="truncate">{c.name}</span>
              <ChevronRight />
            </Button>
          ))}
        </div>
      ) : matchedId ? (
        <Button variant="outline" onClick={() => openContact(matchedId)}>
          <ContactRound />
          查看客户详情
          <ChevronRight />
        </Button>
      ) : (
        resolved && (
          <ContactActions
            identity={identity}
            name={name}
            sample={sample}
            contacts={sampleSnapshot.contacts}
          />
        )
      )}
      {!loading && view === 'contact' && (
        <>
          <Separator />
          {mail ? (
            <ContactOverview subject={source.name} record={record} />
          ) : (
            <ContactChannelContext source={source} />
          )}
        </>
      )}
      {threads && (view === 'history' || (view === 'contact' && mail)) && (
        <>
          <Separator />
          <ContactThreads
            onNavigate={onNavigate}
            email={currentEmail ?? ''}
            live={live}
            contactId={matchedId}
            currentThreadId={mail ? source.id : undefined}
          />
        </>
      )}
      {view === 'history' && !mail && !loading && !threads && (
        <ContactChannelContext source={source} />
      )}
      {!loading &&
        view === 'notes' &&
        !failed &&
        !ambiguous &&
        (record ? (
          <ContactNote key={record.id} record={record} sample={sample} />
        ) : (
          <p className="text-xs text-(--color-text-muted)">
            {canMatch ? '关联客户后即可添加备注。' : '暂无可关联的渠道账号。'}
          </p>
        ))}
      {view === 'contact' && record?.note && (
        <>
          <Separator />
          <ContactNote key={record.id} record={record} sample={sample} />
        </>
      )}
    </>
  );
}

function ContactOverview({ subject, record }: { subject?: string; record?: CrmRecord }) {
  const fields = [
    [Mail, '联系渠道', '邮件'],
    [MessageSquareText, '当前主题', subject],
    [Building2, '所属公司', record?.company],
    [Tags, '客户等级', record?.level],
    [UserRound, '负责人', record?.owner],
  ] as const;
  return (
    <section className="grid min-w-0 gap-3">
      <h3 className="text-sm font-medium text-foreground">联系概览</h3>
      <dl className="grid min-w-0 gap-3 text-(length:--font-size-ui)">
        {fields.map(
          ([Icon, label, value]) =>
            value && (
              <div key={label} className="flex min-w-0 justify-between gap-3">
                <dt className="flex shrink-0 items-center gap-2 text-(--color-text-muted)">
                  <Icon className="size-3.5" aria-hidden="true" />
                  {label}
                </dt>
                <dd className="min-w-0 text-right wrap-anywhere">{value}</dd>
              </div>
            ),
        )}
      </dl>
    </section>
  );
}

function ContactActions({
  identity,
  name,
  sample,
  contacts,
}: {
  identity: CrmIdentityInput;
  name: string;
  sample: boolean;
  contacts: CrmRecord[];
}) {
  const [action, setAction] = useState<'create' | 'link' | null>(null);
  const [newName, setNewName] = useState(name);
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const directory = useQuery({
    queryKey: queryKeys.crm.snapshot(crmScopeKey()),
    queryFn: ({ signal }) => fetchCrmSnapshot({ dataSource: 'live' }, null, signal),
    enabled: !sample && action === 'link',
    ...cachePolicies.crmList,
  });
  const list = sample ? contacts : (directory.data?.snapshot.contacts ?? []);
  const q = search.trim().toLowerCase();
  const matches =
    action !== 'link'
      ? []
      : list.filter(
          (c) =>
            !q ||
            [c.name, c.contact, c.company, ...(c.identities?.map((i) => i.externalValue) ?? [])]
              .join(' ')
              .toLowerCase()
              .includes(q),
        );
  async function save(id?: string) {
    if (busy) return;
    setBusy(true);
    try {
      if (sample) {
        linkExampleContact(identity, newName.trim(), id);
        await invalidateCrmQueries();
      } else if (id) {
        await addCrmIdentityApi(id, identity);
      } else {
        await createCrmRecordApi({
          type: 'contact',
          name: newName.trim(),
          contact: identity.externalValue,
          identities: [{ ...identity, isPrimary: true }],
        });
      }
      notify.success({ title: id ? '已关联到客户档案' : '已创建并关联客户' });
      setAction(null);
    } catch {
      notify.error({ title: id ? '关联客户失败' : '创建客户失败' });
    } finally {
      setBusy(false);
    }
  }
  const creating = action === 'create';
  return (
    <div className="flex flex-wrap gap-2">
      <Button
        type="button"
        className="flex-1"
        onClick={() => {
          setNewName(name);
          setAction('create');
        }}
      >
        <UserPlus />
        新建客户
      </Button>
      <Button
        type="button"
        className="flex-1"
        variant="outline"
        onClick={() => {
          setSearch('');
          setAction('link');
        }}
      >
        <Link2 />
        关联已有客户
      </Button>
      {action && (
        <Modal
          title={creating ? '新建并关联客户' : '关联已有客户'}
          close={() => setAction(null)}
          dismissDisabled={busy}
          footer={
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => setAction(null)}>
                取消
              </Button>
              {creating && (
                <Button disabled={busy || !newName.trim()} onClick={() => void save()}>
                  {busy && <Spinner aria-hidden="true" />}创建客户
                </Button>
              )}
            </DialogFooter>
          }
        >
          <div className="flex flex-col gap-3">
            <p className="text-sm wrap-anywhere">
              {identity.identityScope ? name : identity.externalValue}
            </p>
            {creating ? (
              <label className="grid gap-2 text-sm">
                客户名称
                <WorkspaceInput
                  appearance="surface"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                />
              </label>
            ) : (
              <>
                <WorkspaceSearch
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="搜索客户姓名、公司或联系方式…"
                  aria-label="搜索客户"
                />
                {!sample && directory.isPending ? (
                  <div className="grid gap-2" aria-busy="true">
                    <span role="status" className="flex items-center gap-2 text-xs">
                      <Spinner />
                      正在读取客户列表…
                    </span>
                    {[1, 2, 3].map((i) => (
                      <Skeleton key={i} className="h-8 w-full" />
                    ))}
                  </div>
                ) : !sample && directory.isError && !directory.data ? (
                  <p role="alert">
                    未能读取客户列表。
                    <Button variant="link" onClick={() => void directory.refetch()}>
                      重试
                    </Button>
                  </p>
                ) : !matches.length ? (
                  <p className="text-sm">没有匹配的客户</p>
                ) : (
                  matches.slice(0, 20).map((c) => (
                    <Button
                      key={c.id}
                      variant="outline"
                      disabled={busy}
                      className="min-w-0 justify-between"
                      onClick={() => void save(c.id)}
                    >
                      <span className="truncate">{c.name}</span>
                      <span className="truncate text-xs text-(--color-text-muted)">
                        {c.company || c.contact}
                      </span>
                    </Button>
                  ))
                )}
              </>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}

function ContactNote({ record, sample }: { record: CrmRecord; sample: boolean }) {
  const [draft, setDraft] = useState<{ original: CrmRecord; value: string }>();
  const [busy, setBusy] = useState(false);
  async function save() {
    if (!draft || busy) return;
    setBusy(true);
    try {
      const note = draft.value.trim();
      if (sample) {
        saveExampleNote(draft.original, note);
        await invalidateCrmQueries();
      } else {
        await patchCrmRecordApi('contact', record.id, {
          note,
          expectedUpdatedAt: draft.original.updatedAt,
        });
      }
      setDraft(undefined);
      notify.success({ title: '备注已更新' });
    } catch {
      notify.error({ title: '保存备注失败，请核对客户资料后重试' });
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-medium">客户备注</h3>
        {!draft && (
          <Button
            variant="ghost"
            size="xs"
            onClick={() => setDraft({ original: record, value: record.note ?? '' })}
          >
            {record.note ? '编辑备注' : '添加备注'}
          </Button>
        )}
      </div>
      {draft ? (
        <>
          <WorkspaceTextarea
            aria-label="客户备注"
            rows={4}
            maxLength={2000}
            value={draft.value}
            onChange={(e) => setDraft({ ...draft, value: e.target.value })}
          />
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setDraft(undefined)}>
              取消
            </Button>
            <Button size="sm" disabled={busy} onClick={() => void save()}>
              {busy ? (
                <>
                  <Spinner aria-hidden="true" />
                  保存中…
                </>
              ) : (
                '保存'
              )}
            </Button>
          </div>
        </>
      ) : (
        record.note && (
          <p className="rounded-xl bg-warning/10 p-3 text-(length:--font-size-ui) whitespace-pre-wrap wrap-anywhere">
            {record.note}
          </p>
        )
      )}
    </section>
  );
}
