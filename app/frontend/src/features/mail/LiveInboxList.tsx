import { Spinner } from '@/components/ui/spinner';
import { useScrollTopFade } from '@/hooks/useScrollTopFade';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import { notify } from '@/components/common/notifications';
import { EmptyTrayIllustration, VirtualList } from '@/components/list';
import { useListScrollRestoration, useListVirtualizer } from '@/hooks/list';
import { listHeadQueryKey } from '@/lib/list/head-refresh';
import { LIST_DEFAULTS, shouldAutoFillContainer, shouldAutoPrefetch, type VirtualListRow } from '@/lib/list';
import { appQueryClient, cachePolicies, getActiveCacheScopeKey, getCacheSessionGeneration, getMemoryCacheScope, subscribeCacheScope, queryKeys, readPersistentIdbEntry, showPagedMailSnapshot, removePersistentIdbEntry, writePersistentIdbEntry } from '@/lib/query-client';
import { ariaShortcut, mailListBindings, mailNavigationBindings } from '@/lib/shortcuts/bindings';
import { listenForShortcuts, matchShortcut } from '@/lib/shortcuts/events';
import { hasOpenKeyboardLayer } from '@/lib/focus/modalTabEntry';
import { MailBulkToolbar } from './MailBulkToolbar';
import type { MailBatchAction } from './mail-action-state';
import { useMailNavigationKeys } from './useMailNavigationKeys';
import { useMailSyncStatus } from './MailSyncProvider';
import { isSyncInProgress, lastSyncTimestamp, syncFreshnessAdvanced, type NormalizedMailSyncStatus } from './mail-sync-status';
import { MailSyncStatus } from './MailSyncStatus';
import {
  DEFAULT_MAIL_VIEW_FILTER,
  MailSidebarToggleButton,
  MailToolbarComposeButton,
  MailToolbarFilter,
  applyMailViewFilter,
  hasActiveMailCondition,
  type MailViewFilter,
} from './MailSidebar';
import { projectMailSendFailures, projectOptimisticSentAttempts, type MailSendHistoryEntry } from './mail-send-failures';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { WorkspaceSplitMain } from '@/components/common/WorkspaceSplit';
import { DateGroupHeader } from '@/components/common/datetime';
import { resolveEffectiveTimeZone, useDateTimeState } from '@/lib/datetime';
import { Button } from '@/components/ui/button';
import { mailSearchInputError, normalizeMailSearch, readMailInbox, readMailSendStatus } from '@/services/integrations/mail';
import { isMailThreadId } from '@/config/page-paths';
import { isClassifiedMailFolder, isInboxMailFolder, mailLocation, openMailWindow } from './mail-location';
import { useMailReadingScrollAnchor } from './MailThreadReader';
import { startMailMutation, useMailMutations } from './useOptimisticMailMutations';
import { mailBatchFeedback, type MailMutationResult } from './mail-mutation-feedback';
import { hasMailFeedback, markMailFeedback } from './mail-feedback-receipts';
import { mutationUnread, projectMailMutationRows, projectMutationThread } from './mail-mutation-projection';
import { type ResolvedBlockSender } from './mail-block-sender';
import { type LiveMailComposerSpec } from './LiveMailComposer';
import { MailListRow } from './MailListRow';
import { mailExternalContacts, mailListCorrespondent } from './mail-list-correspondent';
import { useMailContact } from './useMailContact';
import { dateGroup, dayKey } from './mail-time';
import { useLiveMailPage, type FetchLiveMailPage, type LiveMailPageResponse } from './useLiveMailPage';
import { mailThreadRevision } from './mail-read-queries';
import { clearMailReadProjection, getMailReadProjection, mailReadSummary, subscribeMailReadProjection } from './mail-read-projection';
import type { BaseThread } from '@/services/http-client';
import { projectThreadDrafts, projectThreadDraftSummaries, type MailDraftIndexRow } from './local-mail-drafts';
import { type LiveThreadItem, type BlockedSenderEntry, type OptimisticMailReply, type LocalSentAttempt, type MailContactSelection, liveViews, dateFields, subject, getErrorInfo, folderEmptyCopy, MailState, MailLoading, MailReadError, type OpenedThread, readMailBlockSender, readLatestMailSource } from './live-mail-workspace-shared';
import { LiveThread } from './LiveThreadView';
import type { MailAccountMenuOption } from './MailAccountMenu';

interface LiveInboxProps {
  account: string;
  address: string;
  replyIdentity: MailAccountMenuOption;
  aliases?: string[];
  folder: string;
  query: string;
  searchControl: ReactNode;
  searchComposing?: boolean;
  opened: OpenedThread | null;
  openThread: (thread: LiveThreadItem) => void;
  closeThread: () => void;
  onContactChange?: (contact: MailContactSelection | null) => void;
  refreshTotal: () => void;
  canWrite: boolean;
  onCompose: (spec: Omit<LiveMailComposerSpec, 'accountId'>) => void;
  sendFailures: ReturnType<typeof projectMailSendFailures>;
  sentAttempts: LocalSentAttempt[];
  onOpenSentAttempt: (attempt: LocalSentAttempt) => void;
  onSettleSentAttempts: (keys: readonly string[]) => void;
  onSentThreadId: (requestKey: string, threadId: string) => void;
  onOpenFailedAttempt: (jobId: string) => void;
  remoteImages?: boolean | 'manual' | 'always' | 'never';
  blockTrackers?: boolean;
  showTracking?: boolean;
  showUnreadDot?: boolean;
  blockedSenders?: BlockedSenderEntry[];
  onUpdateBlockedSenders?: (next: BlockedSenderEntry[]) => Promise<boolean>;
  optimisticReplies?: OptimisticMailReply[];
  onClearOptimisticReply?: (requestKey: string) => void;
  formalDrafts?: readonly MailDraftIndexRow[];
  activeComposerDraftId?: string | null;
  activeComposerThreadId?: string | null;
  onResumeDraft?: (draft: MailDraftIndexRow) => void;
  onDeleteDraft?: (draft: MailDraftIndexRow) => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  onComposeNew?: () => void;
}

export function LiveInbox({
  account,
  address,
  replyIdentity,
  aliases,
  folder,
  query,
  searchControl,
  searchComposing = false,
  opened,
  openThread,
  closeThread,
  onContactChange,
  refreshTotal,
  canWrite,
  onCompose,
  sendFailures,
  sentAttempts,
  onOpenSentAttempt,
  onSettleSentAttempts,
  onSentThreadId,
  onOpenFailedAttempt,
  remoteImages,
  blockTrackers,
  showTracking,
  showUnreadDot,
  blockedSenders = [],
  onUpdateBlockedSenders,
  optimisticReplies = [],
  onClearOptimisticReply,
  formalDrafts = [],
  activeComposerDraftId = null,
  activeComposerThreadId = null,
  onResumeDraft,
  onDeleteDraft,
  sidebarCollapsed = false,
  onExpandSidebar,
  onComposeNew,
}: LiveInboxProps) {
  const readerReplies = useMemo(() => opened
    ? optimisticReplies.filter((item) => item.threadId === opened.id) : [], [optimisticReplies, opened?.id]);
  const readerDrafts = useMemo(() => opened
    ? projectThreadDrafts(formalDrafts, opened.id, activeComposerDraftId) : [], [formalDrafts, opened?.id, activeComposerDraftId]);
  const draftSummaries = useMemo(() => projectThreadDraftSummaries(formalDrafts), [formalDrafts]);
  const { changes: pendingMutations } = useMailMutations(account);
  const canBlockSender = typeof onUpdateBlockedSenders === 'function';
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [bulkMenuOpen, setBulkMenuOpen] = useState(false);
  const [mailFilter, setMailFilter] = useState<MailViewFilter>(DEFAULT_MAIL_VIEW_FILTER);
  const hasFilterCondition = hasActiveMailCondition(mailFilter);
  const { status: syncStatus } = useMailSyncStatus(account);
  const classifiedFolder = isClassifiedMailFolder(folder);
  const syncInProgress = Boolean(syncStatus?.enabled && isSyncInProgress(syncStatus));
  const syncMarker = syncStatus?.enabled
    ? `${syncStatus.dataRevision ?? syncStatus.processedHistoryId ?? lastSyncTimestamp(syncStatus) ?? ''}:${syncStatus.lastCompletedAt ?? ''}:${syncStatus.unresolvedBadMessages ?? ''}:${syncStatus.syncedCount ?? ''}:${syncStatus.state}`
    : '';
  const lastSyncMarker = useRef<{ scope: string; marker: string; status?: NormalizedMailSyncStatus }>({ scope: '', marker: '' });
  const navigation = useMailNavigationKeys(opened?.id, closeThread);
  const readerScroll = useRef<HTMLDivElement>(null);
  useScrollTopFade(navigation.list, opened?.id);
  useScrollTopFade(readerScroll, opened?.id);
  useMailReadingScrollAnchor(readerScroll, opened?.id);
  const view = liveViews.get(folder) ?? 'all';
  const currentSearch = normalizeMailSearch(query);
  const searchError = mailSearchInputError(currentSearch);
  const [debouncedSearch, setDebouncedSearch] = useState(currentSearch);
  useEffect(() => {
    if (searchComposing || searchError) return;
    if (!currentSearch) {
      setDebouncedSearch('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedSearch(currentSearch), 250);
    return () => window.clearTimeout(timer);
  }, [currentSearch, searchComposing, searchError]);
  const filterQuery = currentSearch ? debouncedSearch : '';
  const searchSettling = searchComposing || currentSearch !== filterQuery;
  const searchBlocked = searchSettling || Boolean(searchError);
  const scrollScope = `mail:${account}:${view}:${filterQuery}`;
  const inboxScope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const inboxQueryKey = useMemo(() => queryKeys.mail.inbox(account, view, { search: filterQuery }), [account, view, filterQuery]);
  useEffect(() => {
    if (!filterQuery || !searchBlocked) return;
    // While the user is still typing or composing, retire the old keyword's
    // in-flight requests, including the independently cached head refresh.
    void appQueryClient.cancelQueries({ queryKey: inboxQueryKey, exact: true });
    void appQueryClient.cancelQueries({ queryKey: listHeadQueryKey(inboxQueryKey), exact: true });
  }, [filterQuery, inboxQueryKey, searchBlocked]);
  useEffect(() => {
    if (!filterQuery) return;
    return () => {
      void appQueryClient.cancelQueries({ queryKey: listHeadQueryKey(inboxQueryKey), exact: true });
    };
  }, [filterQuery, inboxQueryKey]);
  useEffect(() => {
    if (!account || filterQuery || searchBlocked || appQueryClient.getQueryData(inboxQueryKey) !== undefined) return;
    const expectedScope = inboxScope;
    const generation = getCacheSessionGeneration();
    void readPersistentIdbEntry<
      LiveMailPageResponse<LiveThreadItem, 'threads'> & { threads: LiveThreadItem[] }
    >('mailLists', `${account}:${view}`, Date.now(), generation).then((cached) => {
      if (!cached || getMemoryCacheScope() !== expectedScope) return;
      showPagedMailSnapshot(inboxQueryKey, cached.data, cached.updatedAt);
    });
  }, [inboxScope, account, view, inboxQueryKey, filterQuery, searchBlocked]);
  const fetchPage = useCallback<FetchLiveMailPage<LiveThreadItem, 'threads'>>(
    async (cursor, signal) => {
      const generation = getCacheSessionGeneration();
      const expectedScope = getMemoryCacheScope();
      const expectedScopeKey = getActiveCacheScopeKey();
      try {
        const result = (await readMailInbox(
          account,
          cursor,
          signal,
          view as Parameters<typeof readMailInbox>[3],
          filterQuery,
        )) as unknown as LiveMailPageResponse<LiveThreadItem, 'threads'> & {
          threads: LiveThreadItem[];
        };
        signal.throwIfAborted();
        if (getMemoryCacheScope() !== expectedScope) {
          throw new DOMException('Mail scope changed.', 'AbortError');
        }
        if (cursor === null && !filterQuery) {
          void writePersistentIdbEntry(
            'mailLists',
            `${account}:${view}`,
            result,
            generation,
            Date.now(),
            expectedScopeKey,
            account,
          );
        }
        return result;
      } catch (error) {
        if (!filterQuery && cursor !== null && (error as { code?: string } | null)?.code === 'mail_cursor_expired') {
          void removePersistentIdbEntry('mailLists', `${account}:${view}`, expectedScopeKey);
        }
        throw error;
      }
    },
    [account, view, filterQuery],
  );
  const page = useLiveMailPage(inboxQueryKey, fetchPage, 'threads', {
    staleTime: cachePolicies.mailList.staleTime,
    gcTime: cachePolicies.mailList.gcTime,
    refreshHeadOnly: true,
    enabled: !searchBlocked,
    networkMode: filterQuery ? 'always' : undefined,
  });
  const openedMutation = opened ? pendingMutations.get(opened.id) : undefined;
  const openedRow = opened ? page.entries.find((entry) => entry.id === opened.id) : undefined;
  const projectedOpened = opened ? projectMutationThread(
    openedRow ? { ...opened, unread: openedRow.unread, starred: openedRow.starred } : opened,
    openedMutation,
  ) : null;

  function setStar(thread: BaseThread, starred: boolean, failureIds?: Map<string, string>): Promise<MailMutationResult> {
    if (!canWrite || pendingMutations.has(thread.id) || thread.starred === starred) return Promise.resolve('unknown');
    const row = page.entries.find((entry) => entry.id === thread.id);
    return startMailMutation({ account, thread, row, view, action: starred ? 'star' : 'unstar', failureIds });
  }
  useEffect(() => {
    if (!account || filterQuery || searchBlocked || view !== 'inbox' || page.fetching || !page.pages || page.error || opened) return;
    if (document.visibilityState !== 'visible') return;
    const expectedScope = inboxScope;
    const generation = getCacheSessionGeneration();
    let cancelled = false;
    let idleId: number | undefined;
    const warmFromDisk = async () => {
      for (const targetView of ['sent', 'archive'] as const) {
        if (cancelled || getMemoryCacheScope() !== expectedScope || document.visibilityState !== 'visible') return;
        const targetKey = queryKeys.mail.inbox(account, targetView);
        const state = appQueryClient.getQueryState(targetKey);
        if (state?.fetchStatus === 'fetching' || state?.data) continue;
        const cached = await readPersistentIdbEntry<
          LiveMailPageResponse<LiveThreadItem, 'threads'> & { threads: LiveThreadItem[] }
        >('mailLists', `${account}:${targetView}`, Date.now(), generation);
        if (cancelled || getMemoryCacheScope() !== expectedScope || document.visibilityState !== 'visible') return;
        if (cached && Date.now() - cached.updatedAt <= cachePolicies.mailList.staleTime) {
          showPagedMailSnapshot(targetKey, cached.data, cached.updatedAt);
        }
      }
    };
    // No off-screen server reads: a fresh disk snapshot can make switching instant,
    // while an authoritative fetch belongs to the selected folder.
    const timer = setTimeout(() => {
      if (typeof window.requestIdleCallback === 'function') {
        idleId = window.requestIdleCallback(() => void warmFromDisk());
      } else {
        void warmFromDisk();
      }
    }, 1500);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (idleId !== undefined) window.cancelIdleCallback?.(idleId);
    };
  }, [account, inboxScope, opened, page.error, page.fetching, page.pages, view, filterQuery, searchBlocked]);
  const classificationPending = classifiedFolder &&
    getErrorInfo(page.error).code === 'mail_inbox_classification_pending';
  const waitingForRows = classificationPending || (!filterQuery && syncInProgress);
  const autoFilledRef = useRef(0);
  useEffect(() => {
    autoFilledRef.current = 0;
  }, [scrollScope]);
  useEffect(() => {
    const el = navigation.list.current;
    if (!el || searchBlocked || page.pending) return;
    if (
      shouldAutoFillContainer({
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        hasNextPage: Boolean(page.cursor),
        isFetchingNextPage: page.pending,
        autoFilledPages: autoFilledRef.current,
        maxAutoFillPages: LIST_DEFAULTS.autoFillMaxPages,
        hasError: Boolean(page.error),
      })
    ) {
      autoFilledRef.current += 1;
      void page.load(page.cursor);
    }
  }, [navigation.list, page.cursor, page.entries.length, page.error, page.load, page.pending, searchBlocked]);
  useEffect(() => {
    if (!syncMarker || searchBlocked) return;
    const scope = scrollScope;
    if (lastSyncMarker.current.scope !== scope) {
      lastSyncMarker.current = { scope, marker: syncMarker, status: syncStatus };
      return;
    }
    if (lastSyncMarker.current.marker === syncMarker || page.pending) return;
    const before = lastSyncMarker.current.status;
    lastSyncMarker.current = { scope, marker: syncMarker, status: syncStatus };
    const completed = syncStatus?.enabled && syncFreshnessAdvanced(before, syncStatus);
    if (completed) {
      void appQueryClient.invalidateQueries({
        queryKey: queryKeys.mail.threads(account),
        type: 'inactive',
        refetchType: 'none',
      });
    }
    // Do not replay a long pagination chain on every progress tick.
    const progressChanged = before?.enabled && syncStatus?.enabled && before.syncedCount !== syncStatus.syncedCount;
    if (completed || (syncInProgress && page.pages <= 1 && progressChanged)) {
      void page.refresh();
      void refreshTotal();
    }
  }, [
    account, scrollScope, searchBlocked, syncMarker, syncStatus, syncInProgress,
    page.pending, page.pages, page.refresh, refreshTotal,
  ]);
  function moveThread(
    thread: BaseThread,
    kind: 'trash' | 'restore' | 'spam' | 'archive' | 'restoreArchive',
    failureIds?: Map<string, string>,
  ): Promise<MailMutationResult> {
    if (!canWrite || pendingMutations.has(thread.id)) return Promise.resolve('unknown');
    const row = page.entries.find((item) => item.id === thread.id);
    return startMailMutation({
      account, thread, row, view, action: kind, failureIds,
      onStage: () => {
        if (opened?.id === thread.id) closeThread();
      },
    });
  }

  async function handleBlockSender(
    thread: BaseThread,
    { sender, moveToSpam }: { sender: ResolvedBlockSender; moveToSpam?: boolean },
  ): Promise<void> {
    if (!sender?.email || !onUpdateBlockedSenders) return;
    const session = getCacheSessionGeneration();
    const normalizedEmail = sender.email.trim().toLowerCase();
    const existing = blockedSenders.filter(
      (item) => item.email?.toLowerCase() !== normalizedEmail,
    );
    const next: BlockedSenderEntry[] = [
      {
        email: normalizedEmail,
        name: sender.name || normalizedEmail,
        blockedAt: new Date().toISOString(),
      },
      ...existing,
    ];
    const saved = await onUpdateBlockedSenders(next);
    if (session !== getCacheSessionGeneration()) return;
    if (!saved) {
      notify.error({ title: '保存屏蔽列表失败，请重试' });
      return;
    }
    if (moveToSpam && thread) {
      const failureIds = new Map<string, string>();
      const moved = await moveThread(thread, 'spam', failureIds);
      if (session !== getCacheSessionGeneration()) return;
      const job = failureIds.get(thread.id);
      if (job && hasMailFeedback(job, inboxScope)) return;
      if (job) markMailFeedback(job, inboxScope);
      if (moved === 'success') {
        notify.success({ title: '已屏蔽发件人并移至垃圾邮件' });
      } else if (moved === 'unknown') {
        notify.info({ placement: 'top', title: '已屏蔽发件人，移动结果待确认' });
      } else {
        notify.warning({ title: '已屏蔽该发件人，但未能将当前邮件移入垃圾邮件。' });
      }
    } else {
      notify.success({ title: '已屏蔽该发件人' });
    }
  }

  async function handleUnblockSender(sender: ResolvedBlockSender): Promise<void> {
    const session = getCacheSessionGeneration();
    const email = sender.email;
    if (!email || !onUpdateBlockedSenders) return;
    const normalizedEmail = email.trim().toLowerCase();
    const next = blockedSenders.filter((item) => item.email?.toLowerCase() !== normalizedEmail);
    const saved = await onUpdateBlockedSenders(next);
    if (session !== getCacheSessionGeneration()) return;
    if (saved) notify.success({ title: '已取消屏蔽' });
    else notify.error({ title: '取消屏蔽失败，请重试' });
  }

  function setUnread(
    thread: BaseThread,
    desiredUnread: boolean,
    options?: { failureIds?: Map<string, string>; beforeSubmit?: Promise<unknown>; knownMessageIds?: readonly string[] },
  ): Promise<MailMutationResult> {
    if (!canWrite || pendingMutations.has(thread.id) || thread.unread === desiredUnread) return Promise.resolve('unknown');
    clearMailReadProjection(inboxScope, account, thread.id);
    const row = page.entries.find(item => item.id === thread.id);
    return startMailMutation({
      account, thread, row, view, action: desiredUnread ? 'unread' : 'read',
      failureIds: options?.failureIds, beforeSubmit: options?.beforeSubmit, knownMessageIds: options?.knownMessageIds,
    });
  }

  const { prefs, nowMs } = useDateTimeState();
  const timeZone = resolveEffectiveTimeZone(prefs.timeZone);
  const today = dayKey(nowMs);
  const group = useMemo(() => dateGroup(new Date(nowMs)), [today, timeZone]);
  const itemDayIndex = useMemo(() => new WeakMap<object, string>(), [timeZone]);
  const term = filterQuery.toLocaleLowerCase();
  const readProjection = useSyncExternalStore(subscribeMailReadProjection, getMailReadProjection);
  const ordered = useMemo(() => {
    if (searchBlocked) return [];
    // A search hit may match an older message not represented in this row's
    // summary. Keep server membership; only project known rows, never inject
    // unrelated optimistic rows into search results.
    return projectMailMutationRows(page.entries, view, pendingMutations, !filterQuery)
      .map((row) => pendingMutations.has(row.id) && mutationUnread(pendingMutations.get(row.id)!.action) !== undefined
        ? row : mailReadSummary(readProjection, inboxScope, account, row, mailThreadRevision(row)))
      .sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
  }, [account, inboxScope, page.entries, readProjection, pendingMutations, view, filterQuery, searchBlocked]);
  const sentProjection = useMemo(() => projectOptimisticSentAttempts(
    view === 'sent' ? sentAttempts : [],
    new Set(page.entries.map(({ id }) => id)),
  ), [view, sentAttempts, page.entries]);
  useEffect(() => {
    if (sentProjection.settled.length) onSettleSentAttempts(sentProjection.settled.map(({ requestKey }) => requestKey));
  }, [sentProjection.settled, onSettleSentAttempts]);
  const syncingSent = JSON.stringify(sentProjection.visible.flatMap(({ requestKey, jobId, status }) =>
    status === 'sent_syncing' && jobId ? [[requestKey, jobId]] : [],
  ));
  const refreshSentHead = useRef(page.refreshHead);
  refreshSentHead.current = page.refreshHead;
  useEffect(() => {
    const attempts = JSON.parse(syncingSent) as [string, string][];
    if (!attempts.length) return;
    const controller = new AbortController();
    const generation = getCacheSessionGeneration();
    let timer: number | undefined;
    let checks = 0;
    const canRead = () => !controller.signal.aborted && generation === getCacheSessionGeneration() &&
      document.visibilityState === 'visible' && navigator.onLine;
    let checking = false;
    const schedule = () => {
      if (!canRead() || checking || timer !== undefined || checks >= 16) return;
      timer = window.setTimeout(() => { timer = undefined; void readBack(); }, Math.min(900 * 2 ** Math.min(checks, 5), 20_000));
    };
    async function readBack() {
      if (!canRead()) return;
      checking = true;
      try {
        checks++;
        const results = await Promise.all(attempts.map(async ([key, jobId]) => {
          const status = await readMailSendStatus(jobId, controller.signal).catch(() => null);
          return { key, status };
        }));
        if (controller.signal.aborted || generation !== getCacheSessionGeneration()) return;
        for (const { key, status } of results) {
          if (status?.state === 'sent' && status.threadId) onSentThreadId(key, status.threadId);
        }
        await refreshSentHead.current({ reportError: false });
      } finally {
        checking = false;
        schedule();
      }
    }
    schedule();
    const resume = () => {
      if (canRead() && checks >= 16) checks = 0;
      schedule();
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
    };
  }, [syncingSent, inboxScope, account, onSentThreadId]);
  type ListItem = LiveThreadItem | { id: string; timestamp: number; failedAttempt: MailSendHistoryEntry } |
    { id: string; timestamp: number; sentAttempt: LocalSentAttempt };
  const listEntries = useMemo((): ListItem[] => {
    if (searchBlocked) return [];
    const filteredOrdered = applyMailViewFilter(ordered, mailFilter, {
      unread: (item) => item.unread,
      starred: (item) => item.starred,
      attachments: (item) => item.hasAttachments,
      timestampMs: (item) => (item.timestamp ? item.timestamp * 1000 : null),
    });
    if (view !== 'sent') return filteredOrdered;
    const localJobs = new Set(sentProjection.visible.map(({ jobId }) => jobId).filter(Boolean));
    const local =
      !hasFilterCondition
        ? sentProjection.visible
            .filter((attempt) => !term || [attempt.subject, attempt.recipient, attempt.snippet, '发送中', '待确认', '发送失败']
              .some((part) => part.toLowerCase().includes(term)))
            .map((sentAttempt) => ({
              id: `send-attempt:${sentAttempt.requestKey}`, timestamp: sentAttempt.timestamp, sentAttempt,
            }))
        : [];
    const attempts =
      !hasFilterCondition
        ? sendFailures.failedAttempts
            .filter(({ jobId }) => !localJobs.has(jobId))
            .filter(({ jobId }) => !term || ['发送失败', '邮件未发送', jobId.toLowerCase()].some((part) => part.includes(term)))
            .map((failedAttempt) => {
              const submitted = Date.parse(failedAttempt.submittedAt);
              return {
                id: `send-failed:${failedAttempt.jobId}`,
                timestamp: Number.isFinite(submitted) ? Math.floor(submitted / 1000) : 0,
                failedAttempt,
              };
            })
        : [];
    const combined = [...filteredOrdered, ...local, ...attempts];
    if (mailFilter.sort === 'oldest') {
      return combined.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
    }
    if (mailFilter.sort === 'unreadFirst') {
      return combined.sort((a, b) => {
        const unreadA = 'unread' in a ? Number(a.unread) : 0;
        const unreadB = 'unread' in b ? Number(b.unread) : 0;
        if (unreadB !== unreadA) return unreadB - unreadA;
        return (b.timestamp ?? 0) - (a.timestamp ?? 0);
      });
    }
    return combined.sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
  }, [view, sentProjection.visible, sendFailures.failedAttempts, ordered, term, searchBlocked, mailFilter, hasFilterCondition]);
  useEffect(() => {
    setPicked(new Set());
    setBulkMenuOpen(false);
  }, [account, folder, view, currentSearch, mailFilter]);
  useEffect(() => {
    setMailFilter(DEFAULT_MAIL_VIEW_FILTER);
  }, [account, folder, view]);
  const selecting = canWrite && !opened && picked.size > 0;
  const clearSelection = useCallback(() => {
    setPicked(new Set());
    setBulkMenuOpen(false);
  }, []);
  const togglePick = useCallback((id: string) => {
    if (!canWrite) return;
    setPicked((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, [canWrite]);
  const selectedThreads = useMemo(
    () => ordered.filter((item) => picked.has(item.id) && !pendingMutations.has(item.id)),
    [ordered, picked, pendingMutations],
  );
  const selectedThread = selecting && selectedThreads.length === 1 ? selectedThreads[0] : null;
  useMailContact(
    opened ? undefined : onContactChange,
    selectedThread && { id: selectedThread.id, name: subject(selectedThread), live: true },
    selectedThread ? mailExternalContacts([
      ...(selectedThread.representativeFrom ?? []),
      ...(selectedThread.representativeTo ?? []),
      ...selectedThread.participants,
    ], address, aliases) : [],
  );
  useEffect(() => {
    if (!canWrite || opened) return;
    function onListKey(event: KeyboardEvent) {
      const target = event.target;
      if (
        !(target instanceof Element) ||
        (target !== document.body && !navigation.list.current?.contains(target)) ||
        hasOpenKeyboardLayer()
      ) {
        return;
      }
      const action = matchShortcut(event, mailListBindings, { allowCheckbox: true });
      if (action === 'selectAll' && ordered.length > 0) {
        event.preventDefault();
        setPicked(new Set(ordered.filter(item => !pendingMutations.has(item.id)).map((item) => item.id)));
        setBulkMenuOpen(false);
      } else if (action === 'bulkMenu' && selecting) {
        event.preventDefault();
        setBulkMenuOpen(true);
      } else if (action === 'clear' && selecting) {
        event.preventDefault();
        clearSelection();
      }
    }
    return listenForShortcuts(document, onListKey, { capture: true });
  }, [canWrite, opened, ordered, pendingMutations, selecting, clearSelection, navigation.list]);
  async function applyBatch(actionId: MailBatchAction) {
    if (!canWrite || selectedThreads.length === 0) return;
    const session = getCacheSessionGeneration();
    const targets = selectedThreads.filter((item) => {
      if (actionId === 'read') return item.unread;
      if (actionId === 'unread') return !item.unread;
      if (actionId === 'star') return !item.starred;
      if (actionId === 'unstar') return item.starred;
      return true;
    });
    clearSelection();
    if (!targets.length) return;
    const failureIds = new Map<string, string>();
    const results = await Promise.all(
      targets.map((item) => {
        if (actionId === 'read') return setUnread(item, false, { failureIds });
        if (actionId === 'unread') return setUnread(item, true, { failureIds });
        if (actionId === 'star' || actionId === 'unstar') return setStar(item, actionId === 'star', failureIds);
        return moveThread(item, actionId === 'restoreTrash' ? 'restore' : actionId, failureIds);
      }),
    );
    if (session !== getCacheSessionGeneration()) return;
    const failures = targets.filter((_, index) => results[index] === 'failed' || results[index] === 'partial');
    const unseen = failures.filter(({ id }) => {
      const job = failureIds.get(id);
      if (!job) return true;
      if (hasMailFeedback(job, inboxScope)) return false;
      markMailFeedback(job, inboxScope);
      return true;
    });
    if (failures.length && !unseen.length && !results.includes('unknown')) return;
    const first = unseen[0]?.id;
    notify.show({
      source: 'mail',
      ...mailBatchFeedback(actionId === 'restoreTrash' ? 'restore' : actionId, results),
      ...(first && isMailThreadId(first) ? {
        href: mailLocation(first),
        linkLabel: unseen.length === 1 ? '查看未完成项' : '查看首个未完成项',
      } : {}),
    });
  }
  const groups = useMemo(
    () => Map.groupBy(listEntries, (item) => {
      if (mailFilter.sort === 'unreadFirst') {
        return 'unread' in item && item.unread ? '未读' : '已读';
      }
      let key = itemDayIndex.get(item);
      if (key === undefined) {
        key = item.timestamp ? dayKey(item.timestamp * 1000) : '';
        itemDayIndex.set(item, key);
      }
      return group(key);
    }),
    [group, itemDayIndex, listEntries, mailFilter.sort],
  );
  const virtualRows = useMemo<VirtualListRow<ListItem>[]>(() => {
    const rows: VirtualListRow<ListItem>[] = [];
    let itemIndex = 0;
    let groupIndex = 0;
    for (const [label, items] of groups) {
      rows.push({
        kind: 'header',
        key: `header:${label}`,
        label,
        groupIndex,
      });
      for (const item of items) {
        rows.push({
          kind: 'item',
          key: item.id,
          item,
          itemIndex,
          groupIndex,
        });
        itemIndex += 1;
      }
      groupIndex += 1;
    }
    return rows;
  }, [groups]);
  const isVirtualized = listEntries.length >= LIST_DEFAULTS.virtualizeThreshold;
  const { virtualizer, keyToIndex } = useListVirtualizer({
    rows: virtualRows,
    scrollElementRef: navigation.list,
    estimateRowHeight: LIST_DEFAULTS.mailEstimateRowHeight,
    estimateHeaderHeight: 36,
    overscanPx: LIST_DEFAULTS.overscanPx,
    focusedKey: opened?.id ?? null,
    enabled: isVirtualized,
  });
  const getAnchorItemTop = useCallback(
    (anchorKey: string) => {
      const idx = keyToIndex.get(anchorKey);
      if (idx === undefined) return null;
      const offset = virtualizer.getOffsetForIndex(idx, 'start');
      return offset ? offset[0] : null;
    },
    [keyToIndex, virtualizer],
  );
  const findVisibleAnchor = useCallback(
    (scrollTop: number) => {
      if (!isVirtualized) return null;
      const first = virtualizer
        .getVirtualItems()
        .find((v) => v.end > scrollTop && virtualRows[v.index]?.kind === 'item');
      const row = first ? virtualRows[first.index] : undefined;
      if (!first || !row || row.kind !== 'item') return null;
      return { key: row.key, offsetPx: first.start - scrollTop };
    },
    [isVirtualized, virtualRows, virtualizer],
  );
  const { save: saveScroll } = useListScrollRestoration({
    scopeKey: scrollScope,
    scrollElementRef: navigation.list,
    ready: !page.pending && !searchBlocked,
    getAnchorItemTop,
    findVisibleAnchor,
    focusedKey: opened?.id ?? null,
  });

  return (
    <WorkspaceSplitMain
      className="mx-main"
      ref={navigation.detail}
      aria-label={opened ? '邮件详情' : folder}
    >
      <header className="mx-toolbar workspace-split-toolbar">
        <div className="mx-heading">
          {sidebarCollapsed && onExpandSidebar && (
            <MailSidebarToggleButton collapsed onToggle={onExpandSidebar} />
          )}
          {opened ? (
            <>
              <WorkspaceAction
                type="button"
                className="mx-back"
                onClick={closeThread}
                aria-label="返回列表"
                aria-keyshortcuts={ariaShortcut(mailNavigationBindings.back)}
              >
                <ArrowLeft className="size-4.25" />
              </WorkspaceAction>
              <h1>邮件详情</h1>
            </>
          ) : <h1>{folder}</h1>}
          <div className="mx-toolbar-sync">
              {!opened && account && (
                <MailSyncStatus
                  account={{ id: account, email: address }}
                  align="start"
                  busy={!searchError && (page.pending || searchSettling)}
                  showStatus={syncInProgress}
                  onRefresh={() => {
                    if (searchBlocked) return;
                    void (page.entries.length ? page.refresh({ manual: true }) : page.load());
                    refreshTotal();
                  }}
                />
              )}
              {!opened && classificationPending && !syncInProgress && (
                <span role="status" className="text-xs text-muted-foreground">分类尚未就绪</span>
              )}
          </div>
          <div className="mx-toolbar-actions">
            {onComposeNew && (
              <MailToolbarComposeButton
                onClick={onComposeNew}
                disabled={!canWrite}
                title={!canWrite ? '未启用真实邮箱发信' : undefined}
              />
            )}
            {!opened && <MailToolbarFilter value={mailFilter} onChange={setMailFilter} />}
            {searchControl}
          </div>
        </div>
      </header>
      {opened ? (
        <div ref={readerScroll} className="mx-scroll workspace-split-scroll workspace-scroll-no-gutter">
          <LiveThread
            key={opened.id}
            account={account}
            address={address}
            replyIdentity={replyIdentity}
            aliases={aliases}
            thread={projectedOpened ?? opened}
            folder={folder}
            canWrite={canWrite}
            setUnread={async (thread, unread, beforeSubmit, knownMessageIds) =>
              (await setUnread(thread, unread, { beforeSubmit, knownMessageIds })) === 'success'}
            onStar={canWrite && !openedMutation ? (item) => void setStar(item, !item.starred) : undefined}
            onArchive={(isInboxMailFolder(folder) || folder === '已归档') && canWrite && !openedMutation ? (item) => {
              void moveThread(item, folder === '已归档' ? 'restoreArchive' : 'archive');
            } : undefined}
            onTrash={canWrite && !openedMutation ? (item) => {
              const restoring = folder === '废纸篓';
              void moveThread(item, restoring ? 'restore' : 'trash');
            } : undefined}
            onCompose={onCompose}
            remoteImages={remoteImages}
            blockTrackers={blockTrackers}
            showTracking={showTracking}
            onPopout={(id) => {
              if (!openMailWindow(id)) notify.error({ source: 'mail', title: '浏览器拦截了新窗口', description: '请允许此站点弹出窗口。' });
            }}
            onContactChange={onContactChange}
            blockedSenders={blockedSenders}
            onBlockSender={canBlockSender ? handleBlockSender : undefined}
            onUnblockSender={canBlockSender ? handleUnblockSender : undefined}
            optimisticReplies={readerReplies}
            onClearOptimisticReply={onClearOptimisticReply}
            threadDrafts={readerDrafts}
            isReplying={activeComposerThreadId === opened.id}
            onResumeDraft={onResumeDraft}
            onDeleteDraft={onDeleteDraft}
          />
        </div>
      ) : (
        <div
          className={`mx-scroll workspace-split-scroll workspace-row-list mx-message-list workspace-pane-inset workspace-scroll-no-gutter${selecting ? ' mx-selecting' : ''}`}
          onScroll={(event) => {
            saveScroll();
            const el = event.currentTarget;
            if (!searchBlocked &&
              shouldAutoPrefetch({
                scrollHeight: el.scrollHeight,
                scrollTop: el.scrollTop,
                clientHeight: el.clientHeight,
                thresholdPx: LIST_DEFAULTS.prefetchDistancePx,
                hasNextPage: Boolean(page.cursor),
                isFetchingNextPage: page.pending,
                hasError: Boolean(page.error),
              })
            ) {
              void page.load(page.cursor);
            }
          }}
          ref={navigation.list}
          aria-busy={(!searchError && (searchSettling || page.pending)) || undefined}
        >

          {searchError && <MailState isSearchResult title={searchError} />}
          {!searchBlocked && page.error != null && !classificationPending && (
            <div className={listEntries.length ? 'px-(--space-workspace-toolbar-inline)' : 'flex min-h-full items-center justify-center workspace-pane-inset'}>
              <MailReadError centered={!listEntries.length} error={page.error} retry={() => void page.load(page.cursor)} />
            </div>
          )}
          {!searchError && (searchSettling || (page.pending && !page.error && !listEntries.length && !waitingForRows)) && <MailLoading fillList grouped />}
          {!searchBlocked && !page.pending && !page.error && !waitingForRows && !listEntries.length && (hasFilterCondition || !page.cursor) && (
            hasFilterCondition ? (
              <MailState
                centered
                title="当前筛选条件下暂无邮件"
                action={
                  <Button type="button" variant="outline" size="sm" onClick={() => setMailFilter(DEFAULT_MAIL_VIEW_FILTER)}>
                    清除筛选
                  </Button>
                }
              />
            ) : term ? (
              <MailState isSearchResult title="已同步邮件中没有匹配项" />
            ) : (
              <MailState
                centered
                media={<EmptyTrayIllustration />}
                title={folderEmptyCopy[folder]?.title ?? '此视图没有邮件'}
                description={folderEmptyCopy[folder]?.description}
              />
            )
          )}
          <VirtualList
            rows={virtualRows}
            isVirtualized={isVirtualized}
            virtualizer={virtualizer}
            renderGroupHeader={(label, groupIndex) => (
              <div className="mx-group" aria-label={label} data-mail-following-group={groupIndex > 0 || undefined}>
                <DateGroupHeader label={label} />
              </div>
            )}
            renderItem={(item) => {
              const date = dateFields(item.timestamp);
              if ('sentAttempt' in item) {
                const attempt = item.sentAttempt;
                const label = { sending: '发送中', sent_syncing: '已受理', unconfirmed: '待确认', failed: '发送失败' }[attempt.status];
                return (
                  <MailListRow
                    key={item.id}
                    readOnly
                    showActions={false}
                    message={{ ...date, id: item.id, name: attempt.subject, folder, from: attempt.recipient || '我', body: attempt.snippet }}
                    direction={{ kind: 'outgoing', counterpart: attempt.recipient || '我' }}
                    unread={false}
                    count={1}
                    sendStatus={label}
                    sendFailure={attempt.status === 'failed' ? '未发送' : undefined}
                    onOpen={() => onOpenSentAttempt(attempt)}
                    onAction={() => {}}
                  />
                );
              }
              if ('failedAttempt' in item) {
                return (
                  <MailListRow
                    key={item.id}
                    readOnly
                    showActions={false}
                    message={{ ...date, id: item.id, name: '邮件未发送', folder, from: '发送失败',
                      body: `编号 ${item.failedAttempt.jobId.slice(-8).toUpperCase()}` }}
                    unread={false}
                    count={1}
                    sendFailure="未发送"
                    onOpen={() => onOpenFailedAttempt(item.failedAttempt.jobId)}
                    onAction={() => {}}
                  />
                );
              }
              const correspondent = mailListCorrespondent(item, address, aliases);
              const draftSummary = draftSummaries.get(item.id);
              return (
                <MailListRow
                  key={item.id}
                  readOnly={!canWrite || pendingMutations.has(item.id)}
                  canDone={canWrite && !pendingMutations.has(item.id) && (isInboxMailFolder(folder) || folder === '已归档')}
                  picked={picked.has(item.id)}
                  selecting={selecting}
                  onToggle={() => togglePick(item.id)}
                  canSetUnread={canWrite && !pendingMutations.has(item.id)}
                  canSetStar={canWrite && !pendingMutations.has(item.id)}
                  canCopyThreadLink={isMailThreadId(item.id)}
                  showTracking={showTracking}
                  sendFailure={view === 'sent' && sendFailures.bouncedThreadIds.has(item.id) ? '退信' : undefined}
                  message={{
                    ...item,
                    ...date,
                    name: subject(item),
                    from: correspondent.label,
                    body: item.snippet,
                    star: item.starred,
                    folder,
                  }}
                  fromTitle={correspondent.title}
                  direction={correspondent.direction}
                  unread={item.unread}
                  showUnreadDot={showUnreadDot}
                  count={item.count ?? 1}
                  mergedThreadCount={item.isMerged ? (item.providerThreadCount ?? undefined) : undefined}
                  hasAttachments={item.hasAttachments}
                  draftCount={draftSummary?.count}
                  draftSnippet={draftSummary?.latestSnippet}
                  blockedSenders={blockedSenders.map((b) => b.email)}
                  loadBlockSender={
                    canBlockSender
                      ? (signal) =>
                          readMailBlockSender(account, item.id, address, aliases, signal)
                      : undefined
                  }
                  canMoveBlockedThread={canWrite && !pendingMutations.has(item.id)}
                  onBlockSender={
                    canBlockSender ? (payload) => handleBlockSender(item, payload) : undefined
                  }
                  onUnblockSender={
                    canBlockSender
                      ? (sender) =>
                          handleUnblockSender(
                            typeof sender === 'string'
                              ? { email: sender, name: sender }
                              : sender,
                          )
                      : undefined
                  }
                  readSource={(signal) => readLatestMailSource(account, item.id, signal)}
                  onOpen={() => openThread(item)}
                  onAction={async (action) => {
                    if (action === 'open') openThread(item);
                    if (action === 'popout') {
                      if (!openMailWindow(item.id)) notify.error({ source: 'mail', title: '浏览器拦截了新窗口', description: '请允许此站点弹出窗口。' });
                    }
                    if (action === 'unread') void setUnread(item, !item.unread);
                    if (action === 'star') void setStar(item, !item.starred);
                    if (action === 'archive') void moveThread(item, folder === '已归档' ? 'restoreArchive' : 'archive');
                    if (action === 'trash') {
                      const restoring = folder === '废纸篓';
                      void moveThread(item, restoring ? 'restore' : 'trash');
                    }
                    if (
                      action === 'copySubject' ||
                      action === 'copyThreadLink' ||
                      action === 'copyId'
                    ) {
                      const session = getCacheSessionGeneration();
                      try {
                        const text =
                          action === 'copyThreadLink'
                            ? new URL(mailLocation(item.id), location.origin).href
                            : action === 'copyId'
                              ? item.id
                              : subject(item);
                        await navigator.clipboard.writeText(text);
                        if (session !== getCacheSessionGeneration()) return;
                        notify.success({
                          source: 'mail',
                          title: action === 'copyThreadLink'
                            ? '已复制线程链接'
                            : action === 'copyId'
                              ? '已复制邮件 ID'
                              : '已复制邮件主题',
                        });
                      } catch {
                        if (session === getCacheSessionGeneration()) notify.error({ source: 'mail', title: '未能访问剪贴板' });
                      }
                    }
                  }}
                />
              );
            }}
          />
          {!searchBlocked && page.cursor && (
            <div className="flex justify-center p-3">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={page.pending || Boolean(page.error)}
                onClick={() => void page.load(page.cursor)}
              >
                {page.pending ? <><Spinner aria-hidden="true" />正在加载…</> : '加载更多'}
              </Button>
            </div>
          )}
        </div>
      )}
      {selecting && (
        <MailBulkToolbar
          messages={selectedThreads.map((item) => ({
            id: item.id,
            folder,
            unread: item.unread,
            star: item.starred,
          }))}
          selectionCount={selectedThreads.length}
          open={bulkMenuOpen}
          setOpen={setBulkMenuOpen}
          onClear={clearSelection}
          onApply={(actionId) => void applyBatch(actionId)}
        />
      )}
    </WorkspaceSplitMain>
  );
}
