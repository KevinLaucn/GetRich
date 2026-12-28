import { useInfiniteQuery } from '@tanstack/react-query';
import { Mail } from 'lucide-react';
import { DateTimeText } from '@/components/common/datetime/DateTimeText';
import {
  WorkspaceNavigation,
  WorkspaceNavigationCount,
} from '@/components/common/WorkspaceNavigation';
import { ListError, ListLoadingMore } from '@/components/list';
import { Skeleton } from '@/components/ui/skeleton';
import { isMailThreadId } from '@/config/page-paths';
import type { CrmMailListResponse } from '@/generated/api/types.gen';
import { cachePolicies, queryKeys } from '@/lib/query-client';
import { crmScopeKey, fetchCrmAddressMailApi, fetchCrmMailApi } from '@/services/crm';
import { enterMailThread } from '@/services/mail-routing';

export interface ContactThreadsProps {
  email: string;
  contactId?: string;
  live: boolean;
  currentThreadId?: string;
  onNavigate?: () => void;
}

export function ContactThreads({
  email,
  contactId,
  live,
  currentThreadId,
  onNavigate,
}: ContactThreadsProps) {
  const address = email.trim().toLowerCase();
  const threadId = currentThreadId ?? '';
  const mode = live ? 'live' : 'sample';
  const available = Boolean(contactId || (address && (!live || isMailThreadId(threadId))));
  const query = useInfiniteQuery({
    queryKey: [
      ...queryKeys.crm.mail(crmScopeKey(), contactId ? 'contact' : 'email', contactId ?? address),
      'recent',
      mode,
      contactId ? '' : threadId,
    ],
    enabled: available,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ signal, pageParam: cursor }): Promise<CrmMailListResponse> => {
      const params = { limit: 6, cursor };
      if (contactId) {
        return fetchCrmMailApi('contact', contactId, params, { dataSource: mode }, signal);
      }
      if (live) return fetchCrmAddressMailApi(address, { ...params, threadId }, signal);
      const { listDemoContactMail } = await import('@/services/mock/contact-mail');
      return listDemoContactMail([address], params);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    gcTime: cachePolicies.crmList.gcTime,
  });
  if (!available) return null;
  const failed = query.isError && !query.isFetchNextPageError;
  const threads = new Map(
    query.data?.pages.flatMap((page) =>
      page.threads.map(({ thread }) => [thread.id, thread] as const),
    ),
  );
  const rows = Array.from(threads.values(), (thread) => ({
    id: thread.id,
    name: thread.customSubject?.trim() || thread.subject || '（无主题）',
    icon: Mail,
    disabled: !isMailThreadId(thread.id),
    compact: true,
    trailing: (
      <>
        {thread.count != null && (
          <WorkspaceNavigationCount>{thread.count} 封</WorkspaceNavigationCount>
        )}
        {thread.timestamp != null && (
          <DateTimeText
            value={thread.timestamp * 1000}
            mode="compact"
            tooltip={false}
            className="text-xs text-(--color-text-muted)"
          />
        )}
      </>
    ),
  }));
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center gap-2">
        <h3 className="text-sm font-medium">最近往来</h3>
        {!failed && query.data && (
          <WorkspaceNavigationCount>
            {query.data.pages[0].totalCount} 个线程
          </WorkspaceNavigationCount>
        )}
      </div>
      {query.isPending ? (
        <div className="grid gap-1" aria-busy="true">
          {[0, 1, 2].map((item) => (
            <Skeleton key={item} className="h-8 w-full" />
          ))}
        </div>
      ) : failed ? (
        <ListError
          className="min-w-0"
          message="暂时无法读取往来邮件。"
          onRetry={() => void query.refetch()}
        />
      ) : !rows.length ? (
        <p className="text-xs text-(--color-text-muted)">暂无往来邮件</p>
      ) : (
        <WorkspaceNavigation
          label="最近往来"
          rows={rows}
          current={threadId}
          onSelect={(id) => {
            onNavigate?.();
            enterMailThread(id);
          }}
        />
      )}
      {!failed && query.hasNextPage && (
        <ListLoadingMore
          hasNextPage
          isFetchingNextPage={query.isFetchingNextPage}
          isError={query.isFetchNextPageError}
          onLoadMore={() => void query.fetchNextPage()}
        />
      )}
    </section>
  );
}
