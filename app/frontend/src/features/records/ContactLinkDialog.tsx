import { useEffect, useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { WorkspaceSearch } from '@/components/common/WorkspaceField';
import { notify } from '@/components/common/notifications';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { Checkbox } from '@/components/ui/checkbox';
import { FieldLabel } from '@/components/ui/field';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { ListError } from '@/components/list';
import { useContactConversations } from '@/hooks/useContactConversations';
import type {
  CrmIdentityInput,
  CrmLinkIdentitiesRequest,
  CrmMailParticipantsResponse,
} from '@/generated/api/types.gen';
import { queryKeys } from '@/lib/query-client';
import { contactIdentityToken, linkExampleIdentities } from '@/services/contact-identity';
import {
  crmScopeKey,
  fetchMailParticipants,
  invalidateCrmQueries,
  linkCrmIdentitiesApi,
  type CrmChannelIdentity,
} from '@/services/crm';
import type { ApiContractError } from '@/services/http-client';
import { MethodIcon, displayValue, channelNames } from './contact-channels';

interface LinkDialogProps {
  anchor?: CrmIdentityInput;
  stored: CrmChannelIdentity[];
  name: string;
  contactId?: string;
  live: boolean;
  canChat: boolean;
  close: () => void;
}

interface Candidate {
  identity: CrmIdentityInput;
  name: string;
  account?: string;
}

function AccountLabel({ identity, name, account }: Candidate) {
  const value = displayValue(identity);
  return (
    <>
      <MethodIcon channel={identity.channel} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-sm font-medium">{name || value}</span>
        <span className="text-xs text-muted-foreground wrap-anywhere">
          {[
            name && value !== name && value,
            channelNames[identity.channel] ?? identity.channel,
            account,
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </span>
    </>
  );
}

// Only send the external identity key and its display label, never CRM row metadata.
function asInput({
  channel,
  externalValue,
  displayName,
  identityScope,
  integrationAccountId,
}: CrmIdentityInput): CrmIdentityInput {
  return { channel, externalValue, displayName, identityScope, integrationAccountId };
}

export function ContactLinkDialog({
  anchor,
  stored,
  name,
  contactId,
  live,
  canChat,
  close,
}: LinkDialogProps) {
  const [search, setSearch] = useState('');
  const [q, setQuery] = useState('');
  const [adds, setAdds] = useState(new Map<string, Candidate>());
  const [removed, setRemoved] = useState(new Set<string>());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);
  const mail = useInfiniteQuery({
    queryKey: [...queryKeys.crm.all, 'participants', crmScopeKey(), live, q],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ signal, pageParam }): Promise<CrmMailParticipantsResponse> => {
      if (live) return fetchMailParticipants({ q, limit: 10, cursor: pageParam }, signal);
      const { demoMailParticipants } = await import('@/services/mock/contact-mail');
      return demoMailParticipants(q);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    gcTime: 0,
    retry: false,
  });
  const chats = useContactConversations({
    live,
    enabled: !live || canChat,
    identities: stored,
    search,
  });
  const candidates = new Map<string, Candidate>();
  const current = anchor && contactIdentityToken(anchor);
  const existing = new Map(stored.map((item) => [contactIdentityToken(item), item]));
  const addChoice = (item: Candidate) => {
    const key = contactIdentityToken(item.identity);
    if (key !== current && !existing.has(key)) candidates.set(key, item);
  };
  for (const item of chats.items) addChoice(item);
  const waiting = search.trim() !== q;
  if (!waiting) {
    for (const page of mail.data?.pages ?? []) {
      for (const item of page.items)
        addChoice({
          identity: { channel: 'email', externalValue: item.email, displayName: item.name },
          name: item.name ?? '',
        });
    }
  }
  const changed = adds.size > 0 || removed.size > 0;
  const tooMany = adds.size > 32 || removed.size > 32;
  async function save() {
    if (!changed || busy || tooMany) return;
    const add = [...adds.values()].map(({ identity }) => asInput(identity));
    const first = anchor ? asInput(anchor) : add.shift();
    if (!first) return;
    const body: CrmLinkIdentitiesRequest = {
      name,
      contactId,
      anchor: first,
      add,
      removeIds: [...removed],
    };
    setBusy(true);
    setError('');
    try {
      if (live) await linkCrmIdentitiesApi(body);
      else {
        linkExampleIdentities(body);
        await invalidateCrmQueries();
      }
      notify.success({ title: '联系方式已更新' });
      close();
    } catch (err) {
      const { status, code } = err as ApiContractError;
      setError(
        code === 'mail_not_connected'
          ? '请先连接邮箱，再关联邮件联系人。'
          : status === 409 || (err as Error).message === 'identity_conflict'
            ? '账号归属冲突或资料已变更，请核对后重试。'
            : '无法保存关联，请检查渠道授权和账号信息后重试。',
      );
      setBusy(false);
    }
  }
  function option(key: string, candidate: Candidate, item?: CrmChannelIdentity) {
    const checked = item ? !removed.has(item.id) : adds.has(key);
    const fixed =
      item &&
      (item.isPrimary ||
        item.linkSource === 'derived' ||
        !['email', 'instagram', 'facebook'].includes(item.channel));
    return (
      <FieldLabel key={key} className="flex w-full min-w-0 items-center gap-3 rounded-lg px-2 py-2">
        <AccountLabel {...candidate} />
        {fixed ? (
          <Check className="size-4" aria-label="保留此账号" />
        ) : (
          <Checkbox
            checked={checked}
            disabled={busy}
            aria-label={displayValue(candidate.identity)}
            onCheckedChange={(next: boolean) => {
              setError('');
              if (item) {
                const updated = new Set(removed);
                if (next) updated.delete(item.id);
                else updated.add(item.id);
                setRemoved(updated);
              } else {
                const updated = new Map(adds);
                if (next) updated.set(key, candidate);
                else updated.delete(key);
                setAdds(updated);
              }
            }}
          />
        )}
      </FieldLabel>
    );
  }
  const loading = waiting || mail.isPending || chats.loading;
  const disconnected = (mail.error as ApiContractError | null)?.code === 'mail_not_connected';
  return (
    <Modal
      title="关联联系人"
      close={close}
      dismissDisabled={busy}
      footer={
        <DialogFooter>
          {tooMany || error ? (
            <span role="alert" className="me-auto min-w-0 self-center text-xs text-destructive">
              {tooMany ? '每次最多新增或移除 32 个账号。' : error}
            </span>
          ) : (
            <span className="me-auto self-center text-xs text-muted-foreground" aria-live="polite">
              {changed
                ? [
                    adds.size > 0 && '新增 ' + adds.size + ' 个',
                    removed.size > 0 && '移除 ' + removed.size + ' 个',
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : '请选择账号'}
            </span>
          )}
          <Button variant="outline" onClick={close} disabled={busy}>
            取消
          </Button>
          <Button disabled={!changed || tooMany || busy} onClick={() => void save()}>
            {busy && <Spinner />}
            {removed.size ? '保存更改' : '确认关联'}
          </Button>
        </DialogFooter>
      }
    >
      <div className="flex min-w-0 flex-col gap-3">
        <p className="text-sm text-muted-foreground">
          勾选属于同一人的账号，集中查看资料和往来。各渠道保留独立会话，解除关联不会删除原记录。
        </p>
        <WorkspaceSearch
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          maxLength={128}
          aria-label="搜索已有联系人"
          placeholder="搜索姓名、邮箱或社媒账号"
        />
        <section className="grid min-w-0 gap-1">
          <h3 className="text-xs text-muted-foreground">当前联系人</h3>
          {anchor ? (
            <div className="flex min-w-0 items-center gap-3 rounded-lg bg-muted px-2 py-2">
              <AccountLabel name={name} identity={anchor} />
              <Check className="size-4" aria-label="保留当前账号" />
            </div>
          ) : (
            <span className="text-sm font-medium">{name}</span>
          )}
          {[...existing].map(
            ([key, item]) =>
              key !== current &&
              option(key, { identity: item, name: item.displayName || '' }, item),
          )}
          {[...adds].map(([key, candidate]) => !candidates.has(key) && option(key, candidate))}
        </section>
        <section className="grid min-w-0 gap-1">
          <h3 className="text-xs text-muted-foreground">其他账号</h3>
          {[...candidates].map(([key, candidate]) => option(key, candidate))}
          {loading && (
            <div aria-busy="true" aria-label="正在读取联系人" className="grid gap-2">
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-12 w-full" />
            </div>
          )}
          {mail.isError && !disconnected && (
            <ListError message="无法读取邮件联系人" onRetry={() => void mail.refetch()} />
          )}
          {chats.error && <ListError message="部分社媒联系人读取失败" onRetry={chats.retry} />}
          {!loading && !candidates.size && !chats.error && (!mail.isError || disconnected) && (
            <p className="py-2 text-sm text-muted-foreground">
              {search ? '没有匹配的联系人' : '暂无其他可选账号'}
            </p>
          )}
          {chats.more && (
            <Button variant="ghost" size="sm" disabled={chats.loadingMore} onClick={chats.loadMore}>
              {chats.loadingMore && <Spinner />}加载更多社媒联系人
            </Button>
          )}
          {mail.hasNextPage && !waiting && (
            <Button
              variant="ghost"
              size="sm"
              disabled={mail.isFetchingNextPage}
              onClick={() => void mail.fetchNextPage()}
            >
              {mail.isFetchingNextPage && <Spinner />}加载更多邮件联系人
            </Button>
          )}
        </section>
      </div>
    </Modal>
  );
}
