import { useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { ChevronDown, Mail } from 'lucide-react';
import { DateTimeText } from '@/components/common/datetime/DateTimeText';
import { SegmentedControl } from '@/components/common/SegmentedControl';
import { WorkspaceNavigation } from '@/components/common/WorkspaceNavigation';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuRadioGroup,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ListError, ListLoadingMore } from '@/components/list';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { isMailThreadId } from '@/config/page-paths';
import { useContactConversations } from '@/hooks/useContactConversations';
import type { CrmIdentityInput, CrmMailListResponse } from '@/generated/api/types.gen';
import { cachePolicies, queryKeys } from '@/lib/query-client';
import { crmScopeKey, fetchCrmAddressMailApi, fetchCrmMailApi } from '@/services/crm';
import { enterMailThread } from '@/services/mail-routing';
import { ContactSection } from './ContactSection';
import { channelNames, MethodIcon } from './contact-channels';

export interface ContactThreadsProps {
  email: string;
  contactId?: string;
  identities?: readonly CrmIdentityInput[];
  live: boolean;
  canChat: boolean;
  currentThreadId?: string;
  currentChatId?: string;
  onNavigate?: () => void;
  detailed?: boolean;
}

export function ContactThreads({
  email,
  contactId,
  identities = [],
  live,
  canChat,
  currentThreadId,
  currentChatId,
  onNavigate,
  detailed,
}: ContactThreadsProps) {
  const [filter, setFilter] = useState('all');
  const address = email.trim().toLowerCase();
  const threadId = currentThreadId ?? '';
  const mode = live ? 'live' : 'sample';
  const available = Boolean(address && (contactId || !live || isMailThreadId(threadId)));
  const social = identities.filter(
    (item) =>
      item.channel !== 'email' &&
      item.externalValue &&
      (!live || (canChat && item.identityScope && item.integrationAccountId)),
  );
  const channels = new Set([
    ...(available ? ['email'] : []),
    ...social.map((item) => (detailed ? 'chat' : item.channel)),
  ]);
  const channel = channels.has(filter) ? filter : 'all';
  const showMail = available && (channel === 'all' || channel === 'email');
  const showChat = social.length > 0 && channel !== 'email';
  const chats = useContactConversations({
    live,
    enabled: showChat,
    identities:
      channel === 'all' || (detailed && channel === 'chat')
        ? social
        : social.filter((item) => item.channel === channel),
  });
  const query = useInfiniteQuery({
    queryKey: [
      ...queryKeys.crm.mail(crmScopeKey(), contactId ? 'contact' : 'email', contactId ?? address),
      'recent',
      identities.filter((item) => item.channel === 'email').map((item) => item.externalValue),
      mode,
      contactId ? '' : threadId,
    ],
    enabled: showMail,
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

  const failed = showMail && query.isError && !query.isFetchNextPageError;
  const threads = new Map(
    showMail
      ? query.data?.pages.flatMap((page) =>
          page.threads.map(({ thread }) => [thread.id, thread] as const),
        )
      : [],
  );
  const timeline = [
    ...Array.from(threads.values(), (thread) => ({
      id: thread.id,
      channel: 'email',
      title: thread.customSubject?.trim() || thread.subject || '（无主题）',
      preview: thread.snippet,
      timestamp: (thread.timestamp ?? 0) * 1000,
      disabled: !isMailThreadId(thread.id),
      hint: thread.count ? thread.count + ' 封邮件' : '邮件',
      open: () => enterMailThread(thread.id),
    })),
    ...chats.items.map((item) => ({
      id: 'chat:' + item.id,
      channel: item.identity.channel,
      title: detailed
        ? [channelNames[item.identity.channel] || item.identity.channel, item.account]
            .filter(Boolean)
            .join(' · ')
        : item.title,
      preview: item.title,
      timestamp: item.timestamp,
      disabled: false,
      hint: [channelNames[item.identity.channel], item.account].filter(Boolean).join(' · '),
      open: item.open,
    })),
  ].sort((a, b) => b.timestamp - a.timestamp);
  const rows = timeline.map((item) => ({
    id: item.id,
    name: detailed ? (
      <span className="flex min-w-0 flex-col gap-1">
        <span className="truncate text-sm font-medium">{item.title}</span>
        {item.preview && (
          <span className="truncate text-xs text-muted-foreground">{item.preview}</span>
        )}
      </span>
    ) : (
      item.title
    ),
    title: detailed
      ? [item.title, item.preview].filter(Boolean).join(' · ')
      : item.hint + ' · ' + item.title,
    icon: item.channel === 'email' ? Mail : () => <MethodIcon channel={item.channel} />,
    compact: !detailed,
    disabled: item.disabled,
    trailing:
      item.timestamp > 0 ? (
        <DateTimeText
          value={item.timestamp}
          mode="compact"
          tooltip={false}
          className="shrink-0 text-xs text-muted-foreground"
        />
      ) : null,
  }));
  const loading = (showMail && query.isPending) || chats.loading;
  const total = (showMail ? (query.data?.pages[0]?.totalCount ?? 0) : 0) + chats.items.length;
  const options = ['all', ...channels];
  const moreMail = showMail && query.hasNextPage;
  const moreChat = showChat && chats.more;
  const menu = (expand: () => void) =>
    channels.size > 1 && (
      <DropdownMenu>
        <DropdownMenuTrigger
          render={<Button size="xs" variant="ghost" className="text-muted-foreground" />}
          aria-label="按渠道筛选往来"
        >
          {channelNames[channel] ?? '全部'}
          <ChevronDown />
        </DropdownMenuTrigger>
        <WorkspaceMenuContent align="end">
          <DropdownMenuRadioGroup
            value={channel}
            onValueChange={(value: string) => {
              expand();
              setFilter(value);
            }}
          >
            {options.map((key) => (
              <WorkspaceMenuItem
                key={key}
                kind="radio"
                value={key}
                label={channelNames[key] ?? '全部'}
                closeOnClick
              />
            ))}
          </DropdownMenuRadioGroup>
        </WorkspaceMenuContent>
      </DropdownMenu>
    );
  return (
    <ContactSection
      title={detailed ? '最近沟通' : '最近往来'}
      detailed={detailed}
      action={
        detailed
          ? () =>
              channels.size > 1 && (
                <SegmentedControl
                  label="筛选沟通渠道"
                  items={options.map((value) => ({
                    value,
                    label: value === 'all' ? '全部' : value === 'chat' ? '聊天' : '邮件',
                  }))}
                  active={channel}
                  select={setFilter}
                />
              )
          : menu
      }
      count={loading || failed || chats.error || moreChat ? undefined : total}
    >
      {rows.length > 0 && (
        <WorkspaceNavigation
          label="最近往来"
          rows={rows}
          current={currentChatId ? 'chat:' + currentChatId : threadId}
          onSelect={(id) => {
            const entry = timeline.find((row) => row.id === id);
            if (!entry || entry.disabled) return;
            onNavigate?.();
            entry.open();
          }}
        />
      )}
      {loading && !rows.length && (
        <div className="grid gap-1" aria-busy="true">
          {[0, 1, 2].map((item) => (
            <Skeleton key={item} className={detailed ? 'h-14 w-full' : 'h-8 w-full'} />
          ))}
        </div>
      )}
      {failed && (
        <ListError
          className="min-w-0"
          message="暂时无法读取往来邮件。"
          onRetry={() => void query.refetch()}
        />
      )}
      {chats.error && (
        <ListError className="min-w-0" message="部分聊天记录读取失败。" onRetry={chats.retry} />
      )}
      {!loading && !failed && !chats.error && !rows.length && (
        <p className="py-2 text-xs text-muted-foreground">
          {moreChat ? '当前页没有匹配的会话' : '暂无往来记录'}
        </p>
      )}
      {moreMail && !moreChat && !failed && (
        <ListLoadingMore
          hasNextPage
          isFetchingNextPage={query.isFetchingNextPage}
          isError={query.isFetchNextPageError}
          onLoadMore={() => void query.fetchNextPage()}
        />
      )}
      {moreChat && (
        <div className="flex flex-wrap justify-center">
          {moreMail && (
            <Button
              variant="ghost"
              size="xs"
              disabled={query.isFetchingNextPage}
              onClick={() => void query.fetchNextPage()}
            >
              {query.isFetchingNextPage && <Spinner />}{' '}
              {query.isFetchNextPageError ? '重试加载邮件' : '更多邮件'}
            </Button>
          )}
          <Button variant="ghost" size="xs" disabled={chats.loadingMore} onClick={chats.loadMore}>
            {chats.loadingMore && <Spinner />} 更多聊天
          </Button>
        </div>
      )}
    </ContactSection>
  );
}
