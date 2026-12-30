import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import { notify } from '@/components/common/notifications';
import { isWindowsDesktopRuntime } from '@/lib/platform';
import { QuickTaskDialog, type QuickTaskDraft } from '@/components/common/QuickTaskDialog';
import { batchLookupTaskLinks, createTaskAndRefresh } from '@/services/tasks';
import { appQueryClient, cachePolicies, getMemoryCacheScope, subscribeCacheScope, queryKeys } from '@/lib/query-client';
import { useMailReaderSyncStatus } from './MailSyncProvider';
import { syncFreshnessAdvanced, type NormalizedMailSyncStatus } from './mail-sync-status';
import { refreshCommittedMailReader } from './mail-committed-reader';
import { useMailReplyReconcile } from './useMailReplyReconcile';
import { useMailVisibleReadAck } from './useMailVisibleReadAck';
import { Button } from '@/components/ui/button';
import { mergeMailConversations, readMailConversationMeta, readMailRawMessage, renameMailConversation, splitMailConversation, unlinkMailThread } from '@/services/integrations/mail';
import { isMailThreadId } from '@/config/page-paths';
import { MailThreadDraftCards, MailThreadReader, type MailThreadReaderMessage } from './MailThreadReader';
import type { MailAccountMenuOption } from './MailAccountMenu';
import { useMailSource } from './use-mail-source';
import { useMailMutations } from './useOptimisticMailMutations';
import { mutationUnread } from './mail-mutation-projection';
import { type ResolvedBlockSender } from './mail-block-sender';
import { MailDetailActions, MailThreadHeader } from './MailDetailActions';
import { MailConversationPopover } from './MailConversationPopover';
import { MailConversationMergeDialog } from './MailConversationMergeDialog';
import { LiveProviderBody, type LiveReaderMessageExtra } from './LiveMailProviderBody';
import { isExportArchivePage } from './mail-thread-export';
import { type LiveMailComposerSpec } from './LiveMailComposer';
import { liveMailConversationTitle } from './mail-threads';
import { mailExternalContacts } from './mail-list-correspondent';
import { useMailContact } from './useMailContact';
import { invalidateContactMail } from './invalidate-contact-mail';
import { useLiveMailPage, type FetchLiveMailPage } from './useLiveMailPage';
import { hydrateThreadFromIdb, mailBodyQuery, mailMessageBodyRevision, mailThreadQuery, previousThreadReaderPages, transientMailReadError, mailThreadRevision, prefetchThreadMessageBodies } from './mail-read-queries';
import { getMailReadProjection, mailReadObservations, subscribeMailReadProjection } from './mail-read-projection';
import { useLiveContactPictures } from './useLiveContactPictures';
import type { BaseThread, MailThreadResponse } from '@/services/http-client';
import { projectThreadDrafts, type MailDraftIndexRow } from './local-mail-drafts';
import { type LiveMessageDetail, type BlockedSenderEntry, type OptimisticMailReply, type MailContactSelection, dateFields, subject, display, addressList, getErrorInfo, MailState, MailLoading, MailReadError, type OpenedThread, readMailBlockSender, readLatestMailSource } from './live-mail-workspace-shared';

interface LiveThreadProps {
  account: string;
  address: string;
  replyIdentity: MailAccountMenuOption;
  aliases?: string[];
  thread: OpenedThread;
  folder: string;
  onContactChange?: (contact: MailContactSelection | null) => void;
  canWrite: boolean;
  setUnread: (thread: BaseThread, unread: boolean, beforeSubmit?: Promise<unknown>, knownMessageIds?: readonly string[]) => Promise<boolean>;
  onStar?: (thread: BaseThread) => void;
  onTrash?: (thread: BaseThread) => Promise<void> | void;
  onArchive?: (thread: BaseThread) => Promise<void> | void;
  onCompose: (spec: Omit<LiveMailComposerSpec, 'accountId'>) => void;
  remoteImages?: boolean | 'manual' | 'always' | 'never';
  blockTrackers?: boolean;
  showTracking?: boolean;
  onPopout: (id: string) => void;
  blockedSenders?: BlockedSenderEntry[];
  onBlockSender?: (
    thread: BaseThread,
    payload: { sender: ResolvedBlockSender; moveToSpam?: boolean },
  ) => Promise<void>;
  onUnblockSender?: (sender: ResolvedBlockSender) => Promise<void>;
  optimisticReplies?: OptimisticMailReply[];
  onClearOptimisticReply?: (requestKey: string) => void;
  formalDrafts: readonly MailDraftIndexRow[];
  originalThreadIds?: readonly string[];
  activeComposerDraftId?: string | null;
  activeComposerThreadId?: string | null;
  onResumeDraft?: (draft: MailDraftIndexRow) => void;
  onDeleteDraft?: (draft: MailDraftIndexRow) => void;
}

export function LiveThread({
  account,
  address,
  replyIdentity,
  aliases,
  thread,
  folder,
  onContactChange,
  canWrite,
  setUnread,
  onStar,
  onTrash,
  onArchive,
  onCompose,
  remoteImages,
  blockTrackers,
  showTracking,
  onPopout,
  blockedSenders = [],
  onBlockSender,
  onUnblockSender,
  optimisticReplies = [],
  onClearOptimisticReply,
  formalDrafts,
  originalThreadIds,
  activeComposerDraftId,
  activeComposerThreadId,
  onResumeDraft,
  onDeleteDraft,
}: LiveThreadProps) {
  const mailSource = useMailSource();
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const revision = mailThreadRevision(thread);
  const [activeOriginalThreadId, setActiveOriginalThreadId] = useState<string | null>(null);
  const [mergeDialogOpen, setMergeDialogOpen] = useState(false);
  const [convBusy, setConvBusy] = useState(false);

  useEffect(() => {
    setActiveOriginalThreadId(null);
    setMergeDialogOpen(false);
  }, [thread.id]);

  const effectiveThreadTarget = activeOriginalThreadId ?? thread.id;
  const effectiveScopeMode = activeOriginalThreadId ? 'original_thread' : 'conversation';

  const activeThreadQuery = useMemo(
    () =>
      mailThreadQuery(
        scope,
        account,
        effectiveThreadTarget,
        revision,
        effectiveScopeMode,
      ),
    [scope, account, effectiveThreadTarget, revision, effectiveScopeMode],
  );
  const fetchPage = useCallback<FetchLiveMailPage<LiveMessageDetail, 'messages'>>(
    (pageParam, signal) => activeThreadQuery.queryFn({ pageParam, signal }),
    [activeThreadQuery],
  );
  const livePage = useLiveMailPage(activeThreadQuery.queryKey, fetchPage, 'messages', activeThreadQuery);
  const previousPages = !livePage.pages && transientMailReadError(livePage.error) &&
    (livePage.pending || livePage.error) ? previousThreadReaderPages(activeThreadQuery.queryKey) : undefined;
  // Preserve a readable old revision during transport failure; old pagination
  // cursors cannot be used and this is never treated as an authoritative read.
  const previousMessages = previousPages
    ? [...new Map(previousPages.pages.flatMap(({ messages }) => messages).map((message) => [message.id, message])).values()]
    : undefined;
  const page = livePage.error && !transientMailReadError(livePage.error)
    ? { ...livePage, entries: [], cursor: null }
    : previousMessages
      ? { ...livePage, entries: previousMessages, cursor: null, pending: livePage.pending, source: 'previous-revision' }
      : livePage;

  useEffect(() => {
    if (!account || !effectiveThreadTarget) return;
    void hydrateThreadFromIdb(
      activeThreadQuery.queryKey,
      scope,
      account,
      effectiveThreadTarget,
      revision,
      effectiveScopeMode,
    );
  }, [scope, account, effectiveThreadTarget, revision, effectiveScopeMode, activeThreadQuery.queryKey]);

  const convMetaQuery = useQuery({
    queryKey: queryKeys.mail.conversationMeta(account, thread.id),
    queryFn: ({ signal }) => readMailConversationMeta(account, thread.id, signal),
    enabled: Boolean(account && thread.id),
    staleTime: cachePolicies.mailDetail.staleTime,
    gcTime: cachePolicies.mailDetail.gcTime,
  });

  const invalidateConversationQueries = useCallback(async () => {
    await Promise.all([
      invalidateContactMail(scope),
      appQueryClient.invalidateQueries({ queryKey: queryKeys.mail.lists(account) }),
      appQueryClient.invalidateQueries({ queryKey: queryKeys.mail.threads(account) }),
      appQueryClient.invalidateQueries({
        queryKey: queryKeys.mail.conversationMeta(account, thread.id),
      }),
    ]);
  }, [account, scope, thread.id]);

  const handleMergeConversations = useCallback(
    async (targets: string[]) => {
      setConvBusy(true);
      try {
        await mergeMailConversations(account, targets);
        notify.success({ title: '会话已归并。' });
        await invalidateConversationQueries();
      } catch (err: unknown) {
        notify.error({ title: getErrorInfo(err).message });
      } finally {
        setConvBusy(false);
      }
    },
    [account, invalidateConversationQueries],
  );

  const handleUnlinkThread = useCallback(
    async (targetThreadId: string) => {
      const convId = convMetaQuery.data?.conversationId;
      if (!convId) return;
      setConvBusy(true);
      try {
        const res = await unlinkMailThread(account, convId, targetThreadId);
        if (activeOriginalThreadId === targetThreadId || res.dissolved) {
          setActiveOriginalThreadId(null);
        }
        notify.success({ title: res.dissolved ? '已解除关联并恢复独立线程。' : '已解除该线程关联。' });
        await invalidateConversationQueries();
      } catch (err: unknown) {
        notify.error({ title: getErrorInfo(err).message });
      } finally {
        setConvBusy(false);
      }
    },
    [account, activeOriginalThreadId, convMetaQuery.data?.conversationId, invalidateConversationQueries],
  );

  const handleSplitConversation = useCallback(async () => {
    const convId = convMetaQuery.data?.conversationId;
    if (!convId) return;
    setConvBusy(true);
    try {
      await splitMailConversation(account, convId);
      setActiveOriginalThreadId(null);
      notify.success({ title: '已拆分内部会话，各原始线程已恢复独立展示。' });
      await invalidateConversationQueries();
    } catch (err: unknown) {
      notify.error({ title: getErrorInfo(err).message });
    } finally {
      setConvBusy(false);
    }
  }, [account, convMetaQuery.data?.conversationId, invalidateConversationQueries]);

  const handleRenameConversation = useCallback(
    async (customSubject: string | null) => {
      const prior = convMetaQuery.data;
      if (!prior?.conversationId) return;
      const next = customSubject?.trim() || null;
      const key = queryKeys.mail.conversationMeta(account, thread.id);
      setConvBusy(true);
      try {
        await appQueryClient.cancelQueries({ queryKey: key, exact: true });
        appQueryClient.setQueryData(key, { ...prior, customSubject: next });
        await renameMailConversation(account, prior.conversationId, next);
        notify.success({ title: next ? '已更新内部会话标题。' : '已恢复默认邮件标题。' });
        await invalidateConversationQueries();
      } catch (err: unknown) {
        appQueryClient.setQueryData<typeof prior>(key, (current) =>
          current && current.conversationId === prior.conversationId && current.customSubject === next ? prior : current,
        );
        notify.error({ title: getErrorInfo(err).message });
      } finally {
        setConvBusy(false);
      }
    },
    [account, thread.id, convMetaQuery.data, invalidateConversationQueries],
  );

  const bodyOptions = useCallback(
    (message: MailThreadReaderMessage) =>
      mailBodyQuery(
        scope,
        account,
        (message as LiveReaderMessageExtra).originalThreadId ?? thread.id,
        message.id,
        (message as LiveReaderMessageExtra).bodyRevision ?? null,
      ),
    [account, scope, thread.id],
  );
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [bulkMenuOpen, setBulkMenuOpen] = useState(false);
  const { marker: readerDataMarker, readStatus } = useMailReaderSyncStatus(account);
  const readerScope = JSON.stringify([scope, account, effectiveThreadTarget, effectiveScopeMode]);
  const previousSync = useRef<{ scope: string; status?: NormalizedMailSyncStatus }>({ scope: '' });
  useEffect(() => {
    const syncStatus = readStatus();
    const before = previousSync.current;
    previousSync.current = { scope: readerScope, status: syncStatus };
    if (before.scope !== readerScope || !syncStatus?.enabled || !syncFreshnessAdvanced(before.status, syncStatus)) return;
    // A reader may have many historical pages already open. Revalidate only
    // this exact live query; body and inactive cached revisions are untouched.
    const key = activeThreadQuery.queryKey;
    let active = true;
    void refreshCommittedMailReader(appQueryClient, key, () =>
      active && scope === getMemoryCacheScope() && previousSync.current.scope === readerScope);
    return () => { active = false; };
  }, [readerScope, scope, readerDataMarker, readStatus, activeThreadQuery.queryKey]);
  useEffect(() => {
    if (!page.refreshing) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void page.refresh();
    }, 1800);
    return () => clearInterval(timer);
  }, [page.refreshing, page.refresh]);

  const { rawMessages, currentInline, optimisticStatusById, settledInline, readerKey } = useMailReplyReconcile({
    scope, account, threadId: thread.id, effectiveThreadTarget,
    entries: page.entries, refreshHead: page.refreshHead, optimisticReplies, onClearOptimisticReply,
  });
  const observeReadThread = useCallback(() => mailReadObservations(getMailReadProjection(), scope, account, thread.id), [scope, account, thread.id]);
  const readObservations = useSyncExternalStore(subscribeMailReadProjection, observeReadThread);
  const { changes: readerMutations } = useMailMutations(account);
  const readerMutation = readerMutations.get(thread.id);
  const explicitUnread = readerMutation ? mutationUnread(readerMutation.action) : undefined;
  const messages = useMemo(() => rawMessages.map((message) =>
    readerMutation?.knownMessageIds?.has(message.id) && explicitUnread !== undefined ? { ...message, unread: explicitUnread } :
      message.unread && readObservations?.has(message.id) ? { ...message, unread: false } : message,
  ), [rawMessages, readObservations, explicitUnread, readerMutation]);
  const draftThreadIds = useMemo(() => {
    if (activeOriginalThreadId) return new Set([activeOriginalThreadId]);
    const ids = new Set([thread.id]);
    const members = convMetaQuery.data?.threads;
    if (members?.length && !convMetaQuery.isError) {
      for (const member of members) ids.add(member.threadId);
    } else {
      // Offline and older servers may only supply membership on messages.
      for (const id of originalThreadIds ?? []) ids.add(id);
      for (const message of messages) if (message.originalThreadId) ids.add(message.originalThreadId);
    }
    return ids;
  }, [activeOriginalThreadId, thread.id, convMetaQuery.data, convMetaQuery.isError, originalThreadIds, messages]);
  const threadDrafts = useMemo(() => projectThreadDrafts(formalDrafts, draftThreadIds, activeComposerDraftId),
    [formalDrafts, draftThreadIds, activeComposerDraftId]);
  const latest = useMemo(
    () => messages.findLast((item) => !item.id.startsWith('optimistic:')),
    [messages],
  );
  const contactHead = useRef<{ scope: string; messageId: string } | undefined>(undefined);
  useEffect(() => {
    if (!latest?.id) return;
    const previous = contactHead.current;
    contactHead.current = { scope: readerScope, messageId: latest.id };
    if (previous?.scope === readerScope && previous.messageId !== latest.id) {
      void invalidateContactMail(scope);
    }
  }, [latest?.id, readerScope, scope]);
  const liveConversationTitle = liveMailConversationTitle(
    subject(thread),
    activeOriginalThreadId ? undefined : messages.at(-1)?.subject,
    convMetaQuery.data?.customSubject,
  );
  useEffect(() => {
    if (messages.length <= 1) return;
    const latestId = latest?.id;
    const missing = messages.filter(
      (message) =>
        message.bodyMissing === true &&
        !message.id.startsWith('optimistic:') &&
        message.id !== latestId,
    );
    if (!missing.length) return;
    // Visible collapsed messages first (first message + recent tail), then older middle messages.
    const visibleFirst = missing[0];
    const recentTail = missing.slice(1).slice(-3).reverse();
    const visibleSet = new Set([visibleFirst.id, ...recentTail.map((item) => item.id)]);
    const middle = missing.filter((item) => !visibleSet.has(item.id)).reverse();
    const prioritized = [visibleFirst, ...recentTail, ...middle].slice(0, 12);
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      prefetchThreadMessageBodies(
        prioritized.map((message) =>
          mailBodyQuery(
            scope,
            account,
            message.originalThreadId ?? thread.id,
            message.id,
            mailMessageBodyRevision(revision, message),
          ),
        ),
        controller.signal,
        2,
      );
    }, 80);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [account, latest?.id, messages, revision, scope, thread.id]);
  const loadedPages = appQueryClient.getQueryData<{
    pages: Array<MailThreadResponse & { isDiskSnapshot?: boolean }>;
  }>(activeThreadQuery.queryKey)?.pages;
  const isDiskSnapshot =
    Boolean(previousPages) || (page.pages === 1 &&
    loadedPages?.[0]?.isDiskSnapshot === true);
  const incompleteExport = isDiskSnapshot || !loadedPages?.length || !loadedPages.every(isExportArchivePage);
  const { readRoot, effectiveUnread, toggleThreadUnread } = useMailVisibleReadAck({
    account, address, aliases, scope, thread, revision, canWrite, page,
    rawMessages, messages, isDiskSnapshot, activeOriginalThreadId,
    mutationPending: readerMutations.has(thread.id), readObservations, setUnread,
  });

  const contactPictures = useLiveContactPictures(account, messages);
  const [taskDialogDraft, setTaskDialogDraft] = useState<QuickTaskDraft | null>(null);

  const linkedTasksQuery = useQuery({
    queryKey: ['tasks', 'related', account, 'mail_thread', thread.id],
    queryFn: () =>
      batchLookupTaskLinks({
        entityType: 'mail_thread',
        entityRefs: [thread.id],
        sourceAccountRef: account,
      }),
    enabled: Boolean(account && thread.id),
    staleTime: cachePolicies.mailList.staleTime,
  });
  const linkedThreadSummary = linkedTasksQuery.data?.items[0] ?? null;

  function openMailTaskDialog(message?: { id?: string; from?: string; fromEmail?: string | null; name?: string }) {
    const formalMessage = message?.id?.startsWith('optimistic:') ? undefined : message;
    const senderLabel =
      (latest?.from?.[0]?.name || latest?.from?.[0]?.email) ??
      formalMessage?.from ??
      '';
    setTaskDialogDraft({
      title: `回复邮件：${subject(thread)}`,
      description: senderLabel ? `发件人：${senderLabel}` : undefined,
      actionType: 'reply_mail',
      originType: 'mail',
      customerLabel: senderLabel || undefined,
      links: [
        {
          entityType: 'mail_thread',
          entityRef: thread.id,
          sourceAccountRef: account,
          label: subject(thread),
          subtitle: senderLabel || undefined,
        },
        ...(formalMessage?.id
          ? [
              {
                entityType: 'mail_message' as const,
                entityRef: formalMessage.id,
                sourceAccountRef: account,
                label: formalMessage.name || subject(thread),
              },
            ]
          : []),
      ],
    });
  }

  function respond(
    action: string,
    message: { id: string; originalThreadId?: string | null } | undefined = latest,
  ): void {
    if (!canWrite || !message || message.id.startsWith('optimistic:') ||
      (action !== 'reply' && action !== 'forward')) return;
    const originalThread = message.originalThreadId ?? thread.id;
    const source = rawMessages.find((entry) => entry.id === message.id &&
      (entry.originalThreadId ?? thread.id) === originalThread);
    const sourceBodyRevision = source ? mailMessageBodyRevision(revision, source) : null;
    const cached = appQueryClient.getQueryData(
      mailBodyQuery(scope, account, originalThread, message.id, sourceBodyRevision).queryKey,
    );
    const preview = cached ?? source;
    onCompose({
      kind: action,
      thread: originalThread,
      sourceMessageId: message.id,
      sourceBodyRevision,
      // Reply addressing is available in the thread metadata even before the
      // body is fetched. Seed the draft without treating that metadata as a
      // verified original or displaying a missing body as a quote.
      sourcePreview: preview?.id === message.id && (action === 'reply' || !preview.bodyMissing)
        ? { ...preview, timestamp: preview.timestamp ?? null, replyTo: preview.replyTo ?? [] } : undefined,
    });
  }

  const candidates = useMemo(() => messages
    .filter((message) => !message.id.startsWith('optimistic:'))
    .reverse()
    .flatMap((message) => [...message.from, ...message.to, ...message.cc]),
  [messages]);
  const externalContacts = useMemo(
    () => mailExternalContacts(candidates, address, aliases, contactPictures),
    [candidates, address, aliases, contactPictures],
  );
  useMailContact(onContactChange, { id: thread.id, name: liveConversationTitle, live: true }, externalContacts);

  return (
    <article
      ref={readRoot}
      className="mx-letter mx-thread-letter workspace-content-width"
      data-content-width="reading"
    >
      <MailDetailActions
        readOnly
        message={{
          ...thread,
          unread: effectiveUnread,
          star: thread.starred,
          folder,
          taskAdded: Boolean(linkedThreadSummary && linkedThreadSummary.openCount > 0),
        }}
        allowedActions={[
          ...(isMailThreadId(thread.id) ? ['popout', 'task'] : []),
          ...(canWrite
            ? [...(!readerMutation ? ['unread', ...(onTrash ? ['trash'] : []), ...(onStar ? ['star'] : []), ...(onArchive ? ['archive'] : [])] : []), ...(latest ? ['reply', 'forward'] : [])]
            : []),
        ]}
        onAction={(action) => {
          if (action === 'popout') onPopout(thread.id);
          else if (action === 'task') openMailTaskDialog();
          else if (action === 'unread') void toggleThreadUnread();
          else if (action === 'star') onStar?.(thread);
          else if (action === 'trash') void onTrash?.(thread);
          else if (action === 'archive') void onArchive?.(thread);
          else void respond(action);
        }}
      />
      <MailThreadHeader
        title={liveConversationTitle}
        message={{ ...thread, unread: effectiveUnread, star: thread.starred, folder }}
        messages={messages.map((m) => ({
          ...m,
          unread: m.unread ?? undefined,
          folder,
          from: m.from.map((p) => ({ name: p.name, email: p.email })),
          to: m.to.map((p) => ({ name: p.name, email: p.email })),
          cc: m.cc.map((p) => ({ name: p.name, email: p.email })),
        }))}
        ownAddress={address}
        contactPictures={contactPictures}
        readOnly
        allowedActions={[
          ...(isMailThreadId(thread.id) ? ['popout'] : []),
          ...(canWrite && !readerMutation ? ['unread', ...(onTrash ? ['trash'] : [])] : []),
        ]}
        onAction={(action) => {
          if (action === 'popout') onPopout(thread.id);
          else if (action === 'unread') void toggleThreadUnread();
          else if (action === 'trash') void onTrash?.(thread);
        }}
        blockedSenders={blockedSenders}
        loadBlockSender={
          onBlockSender
            ? (signal) => readMailBlockSender(account, thread.id, address, aliases, signal)
            : undefined
        }
        canMoveBlockedThread={canWrite && !readerMutation}
        onBlockSender={onBlockSender ? (payload) => onBlockSender(thread, payload) : undefined}
        onUnblockSender={onUnblockSender}
        mailSource={mailSource}
        readSource={(signal) =>
          readLatestMailSource(
            account,
            latest?.originalThreadId ?? thread.id,
            signal,
          )
        }
        onMergeConversation={() => setMergeDialogOpen(true)}
        conversationSlot={
          convMetaQuery.data ? (
            <MailConversationPopover
              meta={convMetaQuery.data}
              activeOriginalThreadId={activeOriginalThreadId}
              busy={convBusy}
              onSelectOriginalThread={(tid) => setActiveOriginalThreadId(tid)}
              onReturnToFullConversation={() => setActiveOriginalThreadId(null)}
              onOpenMergeDialog={() => setMergeDialogOpen(true)}
              onUnlinkThread={handleUnlinkThread}
              onSplitConversation={handleSplitConversation}
              onRenameConversation={handleRenameConversation}
            />
          ) : undefined
        }
      />
      {page.error != null && (
        <MailReadError error={page.error} retry={() => void page.load(page.cursor)} />
      )}
      {page.pending && !messages.length && <MailLoading />}
      {!page.pending && !page.error && !messages.length && <MailState title="没有可显示的邮件" />}
      {page.cursor && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={page.pending}
          onClick={() => void page.load(page.cursor)}
        >
          加载更多对话邮件
        </Button>
      )}
      {messages.length > 0 && (
        <MailThreadReader
          readOnly
          conversationTitle={liveConversationTitle}
          translationSource={{
            scope: JSON.stringify([scope, account, thread.id, revision]),
            accountId: account,
            threadId: thread.id,
          }}
          canRespond={canWrite}
          onAction={(action, message) => {
            if (message.id.startsWith('optimistic:')) {
              if (action !== 'contactCopy' && action !== 'contactDraft') return;
            }
            if (action === 'task') {
              openMailTaskDialog(message);
              return;
            }
            const rawMsg = messages.find((m) => m.id === message.id);
            void respond(action, rawMsg ?? message);
          }}
          onViewSource={(message) => {
            if (message.id.startsWith('optimistic:')) return;
            void mailSource.open(
              (signal) =>
                readMailRawMessage(
                  account,
                  (message as LiveReaderMessageExtra).originalThreadId ?? thread.id,
                  message.id,
                  signal,
                ),
              message.name,
            );
          }}
          showTracking={showTracking}
          renderBody={(message, translationText, active) => (
            <LiveProviderBody
              key={JSON.stringify(bodyOptions(message).queryKey)}
              scope={scope}
              account={account}
              thread={(message as LiveReaderMessageExtra).originalThreadId ?? thread.id}
              message={message as LiveReaderMessageExtra}
              exportContext={isWindowsDesktopRuntime() ? {
                target: effectiveThreadTarget,
                originalOnly: Boolean(activeOriginalThreadId),
                subject: liveConversationTitle,
                messages,
                cursor: page.cursor,
                incomplete: incompleteExport,
              } : undefined}
              translationText={translationText}
              active={active}
              remoteImages={remoteImages}
              blockTrackers={blockTrackers}
            />
          )}
          address={address}
          focusId={messages.at(-1)?.id}
          messages={messages.map((message) => {
            const firstEmail = message.from[0]?.email?.trim().toLowerCase();
            const optimisticStatus = optimisticStatusById.get(message.id) ?? null;
            return {
              ...dateFields(message.timestamp),
              id: message.id,
              folder,
              name: subject(message),
              from: message.from.map(display).join('、') || '未知发件人',
              fromEmail: message.from[0]?.email,
              avatarUrl: firstEmail ? contactPictures[firstEmail] : undefined,
              to: message.to
                .map(({ email }) => email)
                .filter(Boolean)
                .join(', '),
              toName: addressList(message.to),
              cc: addressList(message.cc),
              direction:
                address &&
                message.from.some(({ email }) => email.toLowerCase() === address.toLowerCase())
                  ? 'outgoing'
                  : 'incoming',
              body: message.snippet,
              html: message.body,
              sent: optimisticStatus ? false : message.sent,
              tracking: optimisticStatus ? null : message.tracking,
              trackingOpenedAt: optimisticStatus ? null : message.trackingOpenedAt,
              trackingAccount: account,
              optimisticStatus,
              bodyMissing: optimisticStatus ? false : message.bodyMissing,
              bodyRevision: mailMessageBodyRevision(revision, message),
              inlineIds: message.inlineIds,
              inlineAssetRefs: (message as { inlineAssetRefs?: LiveReaderMessageExtra['inlineAssetRefs'] }).inlineAssetRefs,
              localInlineImages: currentInline.get(message.id) ??
                (settledInline?.scope === readerKey ? settledInline.images[message.id] : undefined),
              truncated: message.truncated,
              files: message.files,
              attachments: message.attachments,
              originalThreadId: message.originalThreadId,
              conversationId: message.conversationId,
            } as LiveReaderMessageExtra;
          })}
        />
      )}
      {onResumeDraft && onDeleteDraft && (
        <MailThreadDraftCards
          drafts={threadDrafts}
          replyIdentity={replyIdentity}
          canReply={canWrite && Boolean(latest) && folder !== '草稿' && folder !== '废纸篓'}
          replying={Boolean(activeComposerThreadId && draftThreadIds.has(activeComposerThreadId))}
          onQuickReply={() => void respond('reply')}
          onResume={onResumeDraft}
          onDelete={onDeleteDraft}
        />
      )}
      <QuickTaskDialog
        open={Boolean(taskDialogDraft)}
        onOpenChange={(open) => {
          if (!open) setTaskDialogDraft(null);
        }}
        draft={taskDialogDraft}
        onSubmit={(payload) => createTaskAndRefresh(payload)}
        onCreated={() => void linkedTasksQuery.refetch()}
      />
      <MailConversationMergeDialog
        open={mergeDialogOpen}
        accountId={account}
        baseTargetId={thread.id}
        baseSubject={liveConversationTitle}
        busy={convBusy}
        onClose={() => setMergeDialogOpen(false)}
        onConfirmMerge={handleMergeConversations}
      />
    </article>
  );
}
