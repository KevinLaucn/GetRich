import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Mail, Paperclip, PenSquare } from 'lucide-react';
import { Frame, FrameFooter, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { Skeleton } from '@/components/ui/skeleton';
import { WorkspaceSearch } from '@/components/common/WorkspaceField';
import { DateTimeText } from '@/components/common/datetime/DateTimeText';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { crmScopeKey, fetchCrmMailApi, resolveCrmMode, type CrmDataProfile } from '@/services/crm';
import { readNylasMailAccounts } from '@/services/integrations/nylas';
import { cachePolicies, queryKeys } from '@/lib/query-client';
import { mailThreadPath, workspacePaths } from '@/config/page-paths';
import { navigateTo } from '@/lib/browser-navigation';
import type { CrmMailThreadItem } from '@/generated/api/types.gen';

export interface ContactMailTabProps {
  kind: 'contact' | 'company';
  recordId: string;
  primaryEmail?: string;
  profile: CrmDataProfile;
}

export function ContactMailTab({
  kind,
  recordId,
  primaryEmail,
  profile,
}: ContactMailTabProps) {
  const [search, setSearch] = useState('');
  const [accountFilter, setAccountFilter] = useState('all');
  const [extraPages, setExtraPages] = useState<CrmMailThreadItem[]>([]);
  const [cursorOverride, setCursorOverride] = useState<string | null | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);
  const filterEpochRef = useRef(0);
  const loadMoreAbortRef = useRef<AbortController | null>(null);

  const scope = crmScopeKey();
  const isLive = resolveCrmMode(profile) === 'live';

  const accountsQuery = useQuery({
    queryKey: queryKeys.integrations.nylasAccounts(scope),
    queryFn: ({ signal }) => readNylasMailAccounts(signal),
    enabled: isLive,
    staleTime: cachePolicies.staticConfig.staleTime,
    gcTime: cachePolicies.staticConfig.gcTime,
  });

  const mailQuery = useQuery({
    queryKey: queryKeys.crm.mail(
      scope,
      kind,
      recordId,
      accountFilter === 'all' ? '' : accountFilter,
      search.trim(),
    ),
    queryFn: ({ signal }) =>
      fetchCrmMailApi(
        kind,
        recordId,
        {
          accountId: accountFilter === 'all' ? undefined : accountFilter,
          search: search.trim() || undefined,
          limit: 25,
        },
        profile,
        signal,
      ),
    staleTime: cachePolicies.mailList.staleTime,
    gcTime: cachePolicies.mailList.gcTime,
  });

  useEffect(() => {
    filterEpochRef.current += 1;
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    setExtraPages([]);
    setCursorOverride(undefined);
    setLoadingMore(false);
    return () => {
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
    };
  }, [accountFilter, kind, recordId, search]);

  const baseThreads = mailQuery.data?.threads ?? [];
  const allThreads = [...baseThreads, ...extraPages];
  const nextCursor = cursorOverride !== undefined ? cursorOverride : (mailQuery.data?.nextCursor ?? null);

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    const epoch = filterEpochRef.current;
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    setLoadingMore(true);
    try {
      const page = await fetchCrmMailApi(
        kind,
        recordId,
        {
          accountId: accountFilter === 'all' ? undefined : accountFilter,
          search: search.trim() || undefined,
          cursor: nextCursor,
          limit: 25,
        },
        profile,
        controller.signal,
      );
      if (controller.signal.aborted || epoch !== filterEpochRef.current) return;
      setExtraPages((prev) => [...prev, ...page.threads]);
      setCursorOverride(page.nextCursor ?? null);
    } finally {
      if (epoch === filterEpochRef.current) setLoadingMore(false);
    }
  }

  const accounts = accountsQuery.data?.accounts ?? [];

  return (
    <Frame spacing="sm">
      <FrameHeader className="flex-row flex-wrap items-center justify-between gap-3">
        <FrameTitle>往来邮件</FrameTitle>
        <div className="flex flex-wrap items-center gap-2">
          <div className="w-56">
            <WorkspaceSearch
              expanded
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setExtraPages([]);
                setCursorOverride(undefined);
              }}
              placeholder="搜索主题或摘要…"
              aria-label="搜索往来邮件"
            />
          </div>
          {accounts.length > 0 && (
            <Select
              value={accountFilter}
              onValueChange={(next: string) => {
                setAccountFilter(next);
                setExtraPages([]);
                setCursorOverride(undefined);
              }}
            >
              <SelectTrigger className="w-48" aria-label="筛选邮箱账号">
                <SelectValue>
                  {accountFilter === 'all'
                    ? '全部邮箱账号'
                    : accounts.find((a) => a.id === accountFilter)?.email ?? accountFilter}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="all">全部邮箱账号</SelectItem>
                  {accounts.map((acc) => (
                    <SelectItem key={acc.id} value={acc.id}>
                      {acc.email}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!primaryEmail}
            onClick={() => {
              if (primaryEmail) {
                navigateTo(`${workspacePaths.mail}?to=${encodeURIComponent(primaryEmail)}`);
              }
            }}
          >
            <PenSquare className="size-4" />
            写邮件
          </Button>
        </div>
      </FrameHeader>

      <FramePanel className="flex flex-col gap-2">
        {!isLive ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            当前为本地演示/浏览器模式，连接服务端邮箱归档后可按客户邮箱身份聚合展示往来邮件。
          </p>
        ) : mailQuery.isLoading ? (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
        ) : mailQuery.isError ? (
          <p className="py-6 text-center text-sm text-destructive">读取往来邮件失败，请稍后重试。</p>
        ) : allThreads.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            暂无与该客户关联邮箱匹配的往来邮件。
          </p>
        ) : (
          allThreads.map((item) => {
            const { thread } = item;
            return (
              <WorkspaceAction
                key={`${item.accountId}:${thread.id}`}
                className="flex w-full items-start justify-between gap-3 rounded-lg border border-border/60 px-3.5 py-2.5 text-left"
                onClick={() => navigateTo(mailThreadPath(thread.id))}
              >
                <div className="flex min-w-0 items-start gap-2.5">
                  <Mail className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      {thread.unread && (
                        <span
                          className="size-2 shrink-0 rounded-full bg-primary"
                          aria-label="未读"
                        />
                      )}
                      <span
                        className={`truncate text-sm ${
                          thread.unread ? 'font-semibold' : 'font-medium'
                        }`}
                      >
                        {thread.subject || '(无主题)'}
                      </span>
                      {thread.hasAttachments && (
                        <Paperclip className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      )}
                    </div>
                    {thread.snippet && (
                      <p className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">
                        {thread.snippet}
                      </p>
                    )}
                  </div>
                </div>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {thread.timestamp ? (
                    <DateTimeText value={thread.timestamp * 1000} mode="compact" />
                  ) : (
                    '—'
                  )}
                </span>
              </WorkspaceAction>
            );
          })
        )}
      </FramePanel>

      {nextCursor && (
        <FrameFooter className="justify-center">
          <Button type="button" variant="outline" size="sm" disabled={loadingMore} onClick={() => void loadMore()}>
            {loadingMore ? '加载中…' : '加载更多邮件'}
          </Button>
        </FrameFooter>
      )}
    </Frame>
  );
}
