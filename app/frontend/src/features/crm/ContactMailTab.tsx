import { Spinner } from '@/components/ui/spinner';
import { useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Mail, Paperclip, PenSquare } from 'lucide-react';
import { Frame, FrameFooter, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { WorkspaceNavigationCount } from '@/components/common/WorkspaceNavigation';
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
import { readMailAccounts } from '@/services/integrations/mail';
import { cachePolicies, queryKeys } from '@/lib/query-client';
import { isMailThreadId, mailThreadPath, workspacePaths } from '@/config/page-paths';
import { navigateTo } from '@/lib/browser-navigation';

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
  const scope = crmScopeKey();
  const mode = resolveCrmMode(profile);
  const isLive = mode === 'live';
  const accountId = isLive && accountFilter !== 'all' ? accountFilter : undefined;

  const accountsQuery = useQuery({
    queryKey: queryKeys.integrations.mailAccounts(scope),
    queryFn: ({ signal }) => readMailAccounts(signal),
    enabled: isLive,
    staleTime: cachePolicies.staticConfig.staleTime,
    gcTime: cachePolicies.staticConfig.gcTime,
  });

  const mailQuery = useInfiniteQuery({
    queryKey: [
      ...queryKeys.crm.mail(scope, kind, recordId, accountId, search.trim()),
      'directory', mode,
    ],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ signal, pageParam: cursor }) =>
      fetchCrmMailApi(
        kind,
        recordId,
        {
          accountId,
          search: search.trim() || undefined,
          cursor,
          limit: 25,
        },
        profile,
        signal,
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    staleTime: isLive ? cachePolicies.crmList.staleTime : 0,
    gcTime: cachePolicies.crmList.gcTime,
  });
  const allThreads = Array.from(new Map(mailQuery.data?.pages.flatMap((page) =>
    page.threads.map((item) => [item.thread.id, item] as const),
  )).values());

  const failed = mailQuery.isError && !mailQuery.isFetchNextPageError;
  const accounts = isLive && !accountsQuery.isError ? accountsQuery.data?.accounts ?? [] : [];

  return (
    <Frame spacing="sm">
      <FrameHeader className="flex-row flex-wrap items-center justify-between gap-3">
        <FrameTitle>往来邮件</FrameTitle>
        <div className="flex flex-wrap items-center gap-2">
          <div className="w-56 max-w-full">
            <WorkspaceSearch
              appearance="surface"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索主题或摘要…"
              aria-label="搜索往来邮件"
            />
          </div>
          {accounts.length > 0 && (
            <Select
              value={accountFilter}
              onValueChange={(next: string) => setAccountFilter(next)}
            >
              <SelectTrigger className="w-48 max-w-full" aria-label="筛选邮箱账号">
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
        {mailQuery.isLoading ? (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
        ) : failed ? (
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
                disabled={!isMailThreadId(thread.id)}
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
                        {thread.customSubject?.trim() || thread.subject || '（无主题）'}
                      </span>
                      {thread.count != null && <WorkspaceNavigationCount>{thread.count} 封</WorkspaceNavigationCount>}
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
                    <DateTimeText value={thread.timestamp * 1000} mode="compact" tooltip={false} />
                  ) : (
                    '—'
                  )}
                </span>
              </WorkspaceAction>
            );
          })
        )}
      </FramePanel>

      {!failed && mailQuery.hasNextPage && (
        <FrameFooter className="justify-center">
          <Button type="button" variant="outline" size="sm" disabled={mailQuery.isFetching} onClick={() => void mailQuery.fetchNextPage()}>
            {mailQuery.isFetchingNextPage ? <><Spinner aria-hidden="true" />加载中…</> : mailQuery.isFetchNextPageError ? '加载失败，重试' : '加载更多邮件'}
          </Button>
        </FrameFooter>
      )}
    </Frame>
  );
}
