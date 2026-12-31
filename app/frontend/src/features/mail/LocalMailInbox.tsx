import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Archive, Send } from 'lucide-react';
import { NOTIFICATION_INTERACTION_POLICY, notify } from '@/components/common/notifications';
import { EmptyTrayIllustration } from '@/components/list';
import { desktopPlatform, isDesktopRuntime } from '@/lib/platform';
import { getActiveCacheScopeKey, getCacheSessionGeneration, getMemoryCacheScope, subscribeCacheScope, getUiViewState, invalidateMailAfterSend, removePersistentIdbEntries, setUiViewState } from '@/lib/query-client';
import { readMailSentReceipts, recordMailSentReceipt, removeMailSentReceipts, updateMailSentReceiptThread } from '@/lib/mail-receipt-journal';
import { useLiveMailTotal, useLiveUnreadCount } from './useLiveMailCount';
import { useMailSendQueue, useMailLastCompletedAt, useWatchMailSyncAccounts } from './MailSyncProvider';
import { createMailConfirmation, isRejectedMailAdmission, type MailConfirmationReason } from './mail-send-confirmation';
import { mailSendPresentation } from './mail-send-failures';
import { invalidateOutboxHistory, MailOutboxHistory, useMailOutboxHistory } from './MailOutboxHistory';
import { projectMailSendFailures, optimisticMailInlineImages, type OptimisticMailReplyStatus } from './mail-send-failures';
import { WorkspaceSplit, WorkspaceSplitMain, WorkspaceSplitSidebar, useWorkspaceSidebarCollapsed } from '@/components/common/WorkspaceSplit';
import { WorkspaceSearch } from '@/components/common/WorkspaceField';
import { DateGroupHeader } from '@/components/common/datetime';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { resolveMailThreadRoute, cancelMailSend, readMailSendStatus, releaseMailSend, sendMailMessage } from '@/services/integrations/mail';
import { navigateTo, subscribeToPath } from '@/lib/browser-navigation';
import { isMailThreadId, workspaceSettingsPath } from '@/config/page-paths';
import { defaultMailFolder, isClassifiedMailFolder, supportsInboxClassification, enterMailThread, mailFolderRoutes, mailLocation, readMailFolderFromUrl, readMailThreadRoute, writeMailFolderToUrl } from './mail-location';
import { defaultMailView } from '@/config/mail-views';
import {
  MailSidebar,
  MailSidebarToggleButton,
  MailToolbarComposeButton,
  MailToolbarSearch,
} from './MailSidebar';
import { useMailMutations } from './useOptimisticMailMutations';
import { LiveMailComposer, type LiveMailComposerSpec, type MailDraftSendSource } from './LiveMailComposer';
import { MailListRow } from './MailListRow';
import { mailListCorrespondent } from './mail-list-correspondent';
import { mailRecipients, recipientIdentity } from './mail-recipients';
import { useLiveMailboxPictures } from './useLiveMailboxPictures';
import type { MailSendRequest } from '@/services/http-client';
import { previewMailDraftIndex, localMailDraftStore, drainDraftAttachmentCleanup, type MailDraftIndexRow, type StoredMailDraft } from './local-mail-drafts';
import { useCachedMailAccounts } from './useAccountMailPreferences';
import type { MailComposeDraft } from './MailComposeForm';
import { type LiveThreadItem, type LiveMessageDetail, type LiveMailbox, type OptimisticMailReply, type LocalSentAttempt, pendingSentAttempt, optimisticReplySnippet, type LiveMailWorkspaceProps, dateFields, subject, getErrorInfo, folderEmptyCopy, MailState, MailLoading, MailReadError, type OpenedThread } from './live-mail-workspace-shared';
import { LiveInbox } from './LiveInboxList';
import { useMailDraftProjections } from './useMailDraftProjections';
import { changeScheduledMail, type ScheduledMailItem } from '@/services/mail-scheduled';
import { invalidateScheduledMail, useScheduledMail } from './useScheduledMail';
import { ScheduledMailList, type ScheduleAction } from './ScheduledMailList';
import { hasMailFeedback, markMailFeedback } from './mail-feedback-receipts';
import { consumeMailTarget, openMailTarget, useMailTarget } from './mail-feedback-navigation';

function reopenSavedDraft(spec: LiveMailComposerSpec, scope: string) {
  const { localDraftMailbox: mailbox, localDraftId: id, localDraftUpdatedAt: updatedAt } = spec;
  if (mailbox && id && updatedAt !== undefined) openMailTarget({ folder: '草稿', mailbox, id, updatedAt }, scope);
}

export function LocalInbox({
  accountEmail,
  onContactChange,
  renderEmpty,
  view = defaultMailView,
  selectView,
  showUnreadCount,
  remoteImages,
  blockTrackers,
  showTracking,
  sendPreferences,
  blockedSenders = [],
  onUpdateBlockedSenders,
}: LiveMailWorkspaceProps) {
  const accountsQuery = useCachedMailAccounts<LiveMailbox>(true);
  useWatchMailSyncAccounts(
    accountsQuery.isPending || accountsQuery.error ? null : accountsQuery.accounts,
  );
  const [selectedId, setSelectedId] = useState<string | null>(() =>
    getUiViewState<string | null>('mail:selectedAccountId', null),
  );
  const [requestedFolder, setFolder] = useState(() => {
    const fromUrl = readMailFolderFromUrl({ onlyLive: true });
    if (new URLSearchParams(window.location.search).has('tab')) return fromUrl;
    const saved = getUiViewState<string>('mail:folder', fromUrl);
    return mailFolderRoutes.some(([name]) => name === saved) ? saved : fromUrl;
  });
  const [query, setQuery] = useState(() => getUiViewState<string>('mail:query', ''));
  const [searchComposing, setSearchComposing] = useState(false);
  useEffect(() => {
    setUiViewState('mail:selectedAccountId', selectedId);
  }, [selectedId]);
  useEffect(() => {
    setUiViewState('mail:folder', requestedFolder);
  }, [requestedFolder]);
  useEffect(() => {
    setUiViewState('mail:query', query);
  }, [query]);
  const routeId = useSyncExternalStore(subscribeToPath, readMailThreadRoute);
  const [sidebarCollapsed, toggleSidebarCollapsed, setCompact] = useWorkspaceSidebarCollapsed(
    'getrich.mail.sidebar.collapsed',
  );
  const [openRecord, setOpened] = useState<OpenedThread | null>(null);
  const [routeFailure, setRouteFailure] = useState<{ id: string; error: unknown } | null>(null);
  const [routeAttempt, setRouteAttempt] = useState(0);
  const opened = routeId
    ? openRecord?.id === routeId
      ? openRecord
      : null
    : !isMailThreadId(openRecord?.id ?? '')
      ? openRecord
      : null;
  const [composer, setComposer] = useState<LiveMailComposerSpec | null>(null);
  // Only a reply/forward resumed from the Drafts list owns this temporary
  // navigation. Closing an ordinary reply from a thread must stay in that thread.
  const draftReturn = useRef<{ owner: string; mailbox: string; draftId: string; thread: string } | null>(null);
  const [optimisticReplies, setOptimisticReplies] = useState<OptimisticMailReply[]>([]);
  const [localSentAttempts, setLocalSentAttempts] = useState<LocalSentAttempt[]>(() => readMailSentReceipts());
  const addSentAttempt = useCallback((payload: MailSendRequest, accountId: string, jobId?: string) => {
    if (payload.kind !== 'new') return;
    setLocalSentAttempts((current) => {
      const existing = current.find((attempt) => attempt.requestKey === payload.requestKey);
      if (existing) return jobId && existing.jobId !== jobId
        ? current.map((attempt) => attempt === existing ? { ...attempt, jobId } : attempt)
        : current;
      return [...current, { ...pendingSentAttempt(payload, accountId), jobId }];
    });
  }, []);
  const updateSentAttempt = useCallback((key: string, change: Partial<LocalSentAttempt>) => {
    setLocalSentAttempts((current) => current.map((attempt) =>
      attempt.requestKey === key ? { ...attempt, ...change } : attempt,
    ));
  }, []);
  const settleSentAttempts = useCallback((keys: readonly string[]) => {
    removeMailSentReceipts(keys);
    const resolved = new Set(keys);
    setLocalSentAttempts((current) => current.filter(({ requestKey }) => !resolved.has(requestKey)));
  }, []);
  const updateSentThreadId = useCallback((key: string, threadId: string) => {
    updateMailSentReceiptThread(key, threadId);
    setLocalSentAttempts((current) => current.map((attempt) =>
      attempt.requestKey === key && attempt.threadId !== threadId ? { ...attempt, threadId } : attempt,
    ));
  }, []);
  const clearOptimisticReply = useCallback((requestKey: string) => {
    setOptimisticReplies((current) => current.filter((item) => item.requestKey !== requestKey));
  }, []);
  const upsertOptimisticReply = useCallback((next: OptimisticMailReply) => {
    setOptimisticReplies((current) => [
      ...current.filter((item) => item.requestKey !== next.requestKey),
      next,
    ]);
  }, []);
  const updateOptimisticReplyStatus = useCallback(
    (
      requestKey: string,
      status: OptimisticMailReplyStatus,
      extra?: { jobId?: string; matchedMessageId?: string },
    ) => {
      setOptimisticReplies((current) =>
        current.map((item) =>
          item.requestKey === requestKey
            ? {
                ...item,
                status,
                ...(extra?.jobId ? { jobId: extra.jobId } : {}),
                ...(extra?.matchedMessageId ? { matchedMessageId: extra.matchedMessageId } : {}),
              }
            : item,
        ),
      );
    },
    [],
  );
  useEffect(() => {
    setOptimisticReplies([]);
  }, [accountEmail]);
  const sendQueue = useMailSendQueue();
  const restoredDrafts = useSyncExternalStore(sendQueue.subscribe, sendQueue.snapshot);
  const previousView = useRef(view);
  const workflow = !routeId && view !== defaultMailView;

  useEffect(() => subscribeToPath(() => setFolder(readMailFolderFromUrl({ onlyLive: true }))), []);
  useEffect(() => {
    if (previousView.current === view) return;
    previousView.current = view;
    setOpened(null);
    if (readMailThreadRoute()) navigateTo(mailLocation(null), { replace: true });
    setQuery('');
    setSearchComposing(false);
  }, [view]);
  useEffect(() => {
    if (!routeId || opened?.id === routeId) return;
    const controller = new AbortController();
    setRouteFailure(null);
    resolveMailThreadRoute(routeId, controller.signal).then(
      ({ thread, account }) => {
        if (controller.signal.aborted || readMailThreadRoute() !== routeId) return;
        setSelectedId(account);
        setOpened({ ...thread, account });
      },
      (error: unknown) => {
        if (!controller.signal.aborted && readMailThreadRoute() === routeId) setRouteFailure({ id: routeId, error });
      },
    );
    const composeToolbarButton = (
    <MailToolbarComposeButton
      onClick={() => setComposer({ kind: 'new', accountId: (preferredSender ?? account).id })}
      disabled={!account}
      title={!account ? '暂无可用发件账号' : undefined}
    />
  );
  return () => controller.abort();
  }, [routeId, opened?.id, routeAttempt]);

  const mailboxPictures = useLiveMailboxPictures(accountsQuery.accounts);
  const accounts = useMemo(() => accountsQuery.accounts.map(
    (
      {
        id,
        email,
        provider,
        canWrite,
        canTrack,
        senderName,
        signatureHtml,
        defaultNewSignature,
        defaultReplySignature,
        aliases,
      },
      i,
    ) => ({
      id,
      provider,
      avatarUrl: mailboxPictures[id]?.url ?? null,
      avatarPending: mailboxPictures[id]?.pending ?? false,
      email: email || `已授权邮箱 ${i + 1}`,
      name: senderName || '',
      aliases,
      initial: (senderName || email)?.[0]?.toUpperCase() || '邮',
      canWrite: canWrite === true,
      canTrack: canTrack === true,
      signatureHtml,
      defaultNewSignature,
      defaultReplySignature,
    }),
  ), [accountsQuery.accounts, mailboxPictures]);

  const defaultAccountId =
    sendPreferences?.defaultSendAccount && sendPreferences.defaultSendAccount !== 'primary'
      ? sendPreferences.defaultSendAccount
      : undefined;
  const account =
    accounts.find(({ id }) => id === (opened?.account || selectedId)) ??
    accounts.find(({ id }) => id === defaultAccountId) ??
    accounts[0];

  const classifyInbox = supportsInboxClassification(account?.provider);
  const folder = isClassifiedMailFolder(requestedFolder) && !classifyInbox
    ? defaultMailFolder
    : requestedFolder;
  const mailboxId = account?.id;
  const [outboxSelection, setOutboxSelection] = useState<{ mailbox: string; owner: string; jobId: string | null } | null>(null);
  const selectedOutbox = outboxSelection?.mailbox === mailboxId && outboxSelection?.owner === accountEmail
    ? outboxSelection : null;
  const outboxHistory = useMailOutboxHistory(accountEmail, mailboxId ?? '', Boolean(selectedOutbox));
  const refreshOutbox = outboxHistory.refetch;
  const openOutboxHistory = useCallback((jobId: string | null = null) => {
    if (!mailboxId) return;
    setOutboxSelection({ mailbox: mailboxId, owner: accountEmail, jobId });
    void refreshOutbox();
  }, [accountEmail, mailboxId, refreshOutbox]);
  const sendFailures = useMemo(() => {
    const result = projectMailSendFailures(outboxHistory.data?.items ?? []);
    const durableFailures = new Set(result.failedAttempts.map(({ jobId }) => jobId));
    const immediate = localSentAttempts.filter(({ status, accountId, jobId }) =>
      status === 'failed' && accountId === mailboxId && (!jobId || !durableFailures.has(jobId)),
    ).length;
    return { ...result, failureCount: result.failureCount + immediate, hasFailure: result.hasFailure || immediate > 0 };
  }, [outboxHistory.data, localSentAttempts, mailboxId]);
  useEffect(() => {
    if (!mailboxId || !isDesktopRuntime()) return;
    void desktopPlatform.triggerMailSync(mailboxId).catch(() => {});
  }, [mailboxId]);
  const [draftFeedback, setDraftFeedback] = useState<{ id: string; text: string }>();
  const openDraftAttempt = useRef<AbortController | null>(null);
  const inDrafts = folder === '草稿' && !workflow && !opened && !routeId;
  const inScheduled = folder === '定时发送' && !workflow && !opened && !routeId;
  const recoveryMailboxes = JSON.stringify(accounts.map(({ id }) => id).sort());
  const scheduledMail = useScheduledMail(accountEmail, recoveryMailboxes, inScheduled ? mailboxId : undefined);
  const refreshScheduled = scheduledMail.refresh;
  const {
    setDraftRevision, deletedDraftIds, draftTombstone, draftProjections, stageDraftPreview,
    updateDraftIndex, currentDrafts, formalDraftList, draftRows, visibleDrafts,
    draftSelection, draftSelectionScope, selectedDrafts, selectingDrafts, setDraftSelection,
    toggleDraftSelection, stillSearchingDraftBodies, groupedDrafts,
  } = useMailDraftProjections({ accountEmail, mailboxId, inDrafts, query, scheduled: scheduledMail.scheduled });
  const currentDraftOwner = useRef(accountEmail);
  currentDraftOwner.current = accountEmail;
  const activeDraftMailbox = useRef(mailboxId);
  activeDraftMailbox.current = mailboxId;
  const connectedDraftMailboxes = useRef<string[]>([]);
  connectedDraftMailboxes.current = accounts.map(({ id }) => id);
  useEffect(() => () => {
    openDraftAttempt.current?.abort();
  }, [accountEmail, mailboxId]);

  const drainAttachmentCleanup = useCallback((signal?: AbortSignal) => {
    const generation = getCacheSessionGeneration();
    const active = () => !signal?.aborted && accountEmail === currentDraftOwner.current &&
      generation === getCacheSessionGeneration();
    if (!active()) return Promise.resolve();
    return drainDraftAttachmentCleanup(accountEmail, connectedDraftMailboxes.current, active, signal)
      .catch(() => { /* The durable outbox remains pending for the next retry. */ });
  }, [accountEmail]);

  useEffect(() => {
    const controller = new AbortController();
    const run = () => { void drainAttachmentCleanup(controller.signal); };
    run();
    window.addEventListener('online', run);
    const timer = setInterval(run, 60_000);
    const composeToolbarButton = (
    <MailToolbarComposeButton
      onClick={() => setComposer({ kind: 'new', accountId: (preferredSender ?? account).id })}
      disabled={!account}
      title={!account ? '暂无可用发件账号' : undefined}
    />
  );
  return () => {
      controller.abort();
      clearInterval(timer);
      window.removeEventListener('online', run);
    };
  }, [drainAttachmentCleanup, accounts.length]);

  const persistDraft = useCallback(async (spec: LiveMailComposerSpec, expectedIntent?: string) => {
    const mailbox = spec.localDraftMailbox;
    const id = spec.localDraftId;
    if (!id || !mailbox || accountEmail !== currentDraftOwner.current ||
        !connectedDraftMailboxes.current.includes(mailbox)) return;
    const tombstone = draftTombstone(mailbox, id);
    if (deletedDraftIds.current.has(tombstone)) return;
    const store = localMailDraftStore(accountEmail, mailbox);
    const generation = getCacheSessionGeneration();
    const clearPreview = !spec.temporary && !expectedIntent && !spec.retryPayload
      ? stageDraftPreview(mailbox, id, previewMailDraftIndex({ id, updatedAt: Date.now(), composer: spec }))
      : undefined;
    try {
      const saved = await store.update(id, (previous) => {
        if (generation !== getCacheSessionGeneration() || accountEmail !== currentDraftOwner.current ||
            !connectedDraftMailboxes.current.includes(mailbox)) return undefined;
        if (deletedDraftIds.current.has(tombstone)) return undefined;
        if (expectedIntent) {
          if (previous?.composer.retryPayload?.requestKey !== expectedIntent) return undefined;
        } else if (previous?.composer.retryPayload || previous?.updatedAt !== spec.localDraftUpdatedAt) {
          return undefined;
        }
        const savedVersion = Math.max(Date.now(), (previous?.updatedAt ?? 0) + 1);
        // A checkpoint is a durable formal draft, even when the unsent new
        // compose was temporary; authoritative release keeps it visible.
        const temporary = spec.temporary && !spec.retryPayload && !expectedIntent ? true : undefined;
        return {
          ...previous,
          id,
          updatedAt: savedVersion,
          temporary,
          draftKind: spec.draftKind,
          remote: undefined,
          composer: {
            ...spec,
            temporary,
            localDraftUpdatedAt: savedVersion,
            remoteDraftConflict: false,
            remoteDraftVersion: undefined,
          },
        };
      });
      if (!saved) {
        if (expectedIntent) return;
        setDraftRevision((revision) => revision + 1);
        throw Object.assign(new Error('本机草稿已在别处更改。请重新打开草稿，避免覆盖其他修改。'), { draftConflict: true });
      }
      if (generation !== getCacheSessionGeneration() || accountEmail !== currentDraftOwner.current) return;
      // A temporary edit is not a row in the Drafts or Inbox views.
      if (saved.cleanupPending) void drainAttachmentCleanup();
      if (!saved.temporary || expectedIntent) updateDraftIndex(mailbox, id, saved);
      if (!saved.temporary) setDraftFeedback({ id, text: '已保存到本机' });
      return saved.updatedAt;
    } finally {
      clearPreview?.();
    }
  }, [accountEmail, draftTombstone, stageDraftPreview, updateDraftIndex, drainAttachmentCleanup]);

  async function checkProviderDraftBeforeSend(spec: LiveMailComposerSpec): Promise<MailDraftSendSource> {
    if (!spec.localDraftId || !spec.localDraftMailbox) throw new Error('无法确定草稿，邮件未发送。');
    const session = getCacheSessionGeneration();
    const mailbox = spec.localDraftMailbox;
    if (!connectedDraftMailboxes.current.includes(mailbox)) throw new Error('邮箱已移除，邮件未发送。');
    const local = await localMailDraftStore(accountEmail, mailbox).getIndex(spec.localDraftId);
    if (session !== getCacheSessionGeneration() || accountEmail !== currentDraftOwner.current) {
      throw new Error('登录已切换，邮件未发送。请重新打开草稿。');
    }
    if (!connectedDraftMailboxes.current.includes(mailbox)) throw new Error('邮箱已移除，邮件未发送。');
    if (local?.sendIntent || local?.updatedAt !== spec.localDraftUpdatedAt) {
      throw new Error('本机草稿已在别处更改，请重新打开草稿。');
    }
    return { localId: spec.localDraftId, mailbox };
  }

  const removeLocalDraft = useCallback(async (
    mailbox: string,
    id: string,
    expectedUpdatedAt?: number,
  ): Promise<boolean> => {
    const session = getCacheSessionGeneration();
    const sameSession = () => session === getCacheSessionGeneration() &&
      accountEmail === currentDraftOwner.current;
    const clearPreview = stageDraftPreview(mailbox, id, null);
    try {
      if (!sameSession()) return false;
      const store = localMailDraftStore(accountEmail, mailbox);
      const local = await store.getIndex(id);
      if (!sameSession()) return false;
      if (local?.sendIntent) {
        notify.warning({ title: '此草稿的发送结果待确认，请先查看发送状态。' });
        return false;
      }
      if (local && local.updatedAt !== expectedUpdatedAt) {
        notify.warning({ title: '本机草稿已在别处更新，请刷新后再删除。' });
        setDraftRevision((revision) => revision + 1);
        return false;
      }
      if (local) {
        const removed = await store.removeIf(
          id,
          (current) => sameSession() && current.updatedAt === expectedUpdatedAt && !current.sendIntent,
          true,
        );
        if (!sameSession()) return false;
        if (!removed) {
          notify.warning({ title: '本机草稿已在别处更新，请刷新后再删除。' });
          setDraftRevision((revision) => revision + 1);
          return false;
        }
      }
      deletedDraftIds.current.add(draftTombstone(mailbox, id));
      updateDraftIndex(mailbox, id);
      void drainAttachmentCleanup();
      return true;
    } catch {
      if (sameSession()) notify.error({ title: '未能移除本机草稿，请重试。' });
      return false;
    } finally {
      clearPreview();
    }
  }, [accountEmail, draftTombstone, stageDraftPreview, updateDraftIndex, drainAttachmentCleanup]);

  const removeSentDraft = useCallback(async (mailbox?: string, id?: string, intent?: string) => {
    if (!mailbox || !id || !intent || accountEmail !== currentDraftOwner.current) return;
    // Draft DELETE is unconditional: it could erase an external edit
    // between a revision read and the delete. Server projects exact sent-copy
    // matches; only remove the exact locally checkpointed intent here.
    const store = localMailDraftStore(accountEmail, mailbox);
    const generation = getCacheSessionGeneration();
    try {
      if (!await store.removeIf(id, (current) => current.sendIntent === intent)) return;
      deletedDraftIds.current.add(draftTombstone(mailbox, id));
      if (generation !== getCacheSessionGeneration() || accountEmail !== currentDraftOwner.current) return;
      updateDraftIndex(mailbox, id);
      setComposer((active) => active?.retryPayload?.requestKey === intent ? null : active);
    } catch {
      if (generation === getCacheSessionGeneration() && accountEmail === currentDraftOwner.current) notify.error({ title: '确认发送后未能移除本机草稿，请刷新后查看。' });
    }
  }, [accountEmail, draftTombstone, updateDraftIndex]);

  const missingCheckpoints = scheduledMail.missing;
  const departures = useRef(missingCheckpoints);
  departures.current = missingCheckpoints;
  const reconcileSentDrafts = useCallback((sender: string, jobs: ReadonlySet<string>, signal: AbortSignal) => {
    const generation = getCacheSessionGeneration();
    const active = () => !signal.aborted && generation === getCacheSessionGeneration() &&
      accountEmail === currentDraftOwner.current;
    const eligible = new Set<string>(JSON.parse(departures.current));
    void (async () => {
      for (const mailbox of connectedDraftMailboxes.current) {
        if (!active()) return;
        const store = localMailDraftStore(accountEmail, mailbox);
        const rows = await store.listPending().catch(() => []);
        for (const row of rows) {
          if (!active()) return;
          const intent = row.sendIntent;
          // Avoid polling each future job. Late sent proof can still settle
          // an unconfirmed checkpoint once it leaves the scheduled list.
          if (!intent || row.accountId !== sender ||
              (row.scheduledAt && (!eligible.has(intent) || sendQueue.hasPending(intent)))) continue;
          const status = await readMailSendStatus(intent, signal).catch(() => null);
          if (active() && status?.state === 'sent' && jobs.has(status.jobId)) {
            await removeSentDraft(mailbox, row.id, intent);
            if (row.scheduledAt && active()) refreshScheduled();
          }
        }
      }
    })();
  }, [accountEmail, refreshScheduled, removeSentDraft, sendQueue]);

  const archiveCompletedAt = useMailLastCompletedAt(account?.id ?? '');
  const sidebarCounts = useLiveMailTotal(
    account?.id,
    archiveCompletedAt,
  );
  const inboxUnread = useLiveUnreadCount(account?.id);
  const { counts: pendingMutationCounts } = useMailMutations(account?.id);
  const goSettings = () => navigateTo(workspaceSettingsPath('mail'));
  const closeThread = () => {
    setOpened(null);
    if (routeId) navigateTo(mailLocation(null), { replace: true });
  };
  const closeComposer = () => {
    const target = draftReturn.current;
    draftReturn.current = null;
    setComposer(null);
    if (target && target.owner === accountEmail && accounts.some(({ id }) => id === target.mailbox) &&
        target.draftId === composer?.localDraftId && readMailThreadRoute() === target.thread) {
      setOpened(null);
      setSelectedId(target.mailbox);
      setFolder('草稿');
      writeMailFolderToUrl('草稿', { replace: true });
    }
  };
  const openThread = (thread: LiveThreadItem) => {
    if (!account) return;
    setOpened({ ...thread, account: account.id });
    if (isMailThreadId(thread.id)) enterMailThread(thread.id);
  };

  async function openMailDraft(target: Pick<MailDraftIndexRow, 'id' | 'updatedAt'> | { reply: LiveMailComposerSpec }, stayInReader = false) {
    if (!mailboxId) return;
    const saving = 'reply' in target
      ? Object.values(draftProjections).some(({ owner, mailbox, row }) =>
        owner === accountEmail && mailbox === mailboxId && row?.kind === 'reply' &&
        row.thread === target.reply.thread && row.sourceMessageId === target.reply.sourceMessageId)
      : draftProjections[draftTombstone(mailboxId, target.id)];
    if (saving) {
      notify.info({ title: '草稿正在保存，请稍候。' });
      return;
    }
    openDraftAttempt.current?.abort();
    const attempt = new AbortController();
    openDraftAttempt.current = attempt;
    const generation = getCacheSessionGeneration();
    const originRoute = readMailThreadRoute();
    const scope = getMemoryCacheScope();
    const originFolder = readMailFolderFromUrl({ onlyLive: true });
    const current = () => !attempt.signal.aborted && generation === getCacheSessionGeneration()
      && scope === getMemoryCacheScope() && connectedDraftMailboxes.current.includes(mailboxId)
      && activeDraftMailbox.current === mailboxId && currentDraftOwner.current === accountEmail
      && readMailThreadRoute() === originRoute && readMailFolderFromUrl({ onlyLive: true }) === originFolder;
    let latest: StoredMailDraft | undefined;
    try {
      const store = localMailDraftStore(accountEmail, mailboxId);
      if ('reply' in target) {
        const { thread, sourceMessageId } = target.reply;
        if (!thread || !sourceMessageId) return;
        let found = await store.findReply(thread, sourceMessageId);
        if (!current()) return;
        if (found === 'check-reservation') {
          const reservations = await scheduledMail.verifyReservations(mailboxId);
          if (!current()) return;
          if (!reservations) {
            notify.info({ title: '暂时无法确认预约状态，请稍后重试。' });
            return;
          }
          // Re-read the same mailbox snapshot after the network boundary.
          // A peer may have cancelled and edited this draft in the meantime.
          found = await store.findReply(thread, sourceMessageId,
            key => reservations.some(row => row.requestKey === key && Date.parse(row.scheduledAt) > Date.now()));
        }
        if (!current()) return;
        if (found === 'multiple') {
          setDraftRevision((revision) => revision + 1);
          notify.info({ title: '这封邮件有多份回复草稿，请在草稿箱选择要继续编辑的一份。' });
          return;
        }
        if (found === 'pending' || found === 'check-reservation') {
          notify.info({ title: '此草稿正在发送，请等待完成或撤销发送。' });
          return;
        }
        if (!found) {
          setComposer(active => active ?? target.reply);
          return;
        }
        latest = found;
      } else {
        latest = await store.get(target.id);
      }
    } catch {
      if (current()) notify.error({ title: '无法读取本机草稿，请重试。' });
      return;
    }
    if (!current()) return;
    const sendIntent = latest?.composer.retryPayload?.requestKey;
    if (sendIntent && sendQueue.hasPending(sendIntent) && !sendQueue.isBackground(sendIntent)) {
      notify.info({ title: '此草稿正在发送，请等待完成或撤销发送。' });
      return;
    }
    if (!latest || ('id' in target && latest.updatedAt !== target.updatedAt) ||
        deletedDraftIds.current.has(draftTombstone(mailboxId, latest.id))) {
      setDraftRevision((revision) => revision + 1);
      notify.warning({ title: '本机草稿已在别处更改，请重新打开。' });
      return;
    }
    const item: LiveMailComposerSpec = {
      ...latest.composer,
      ...(sendIntent ? { temporary: undefined } : {}),
      localDraftId: latest.id,
      localDraftMailbox: mailboxId,
      localDraftUpdatedAt: latest.updatedAt,
      remoteDraftConflict: false,
      remoteDraftVersion: undefined,
    };
    if (!accounts.some(({ id }) => id === item.accountId)) {
      notify.warning({ title: '原发件邮箱未连接，草稿仍保存在本机。' });
      return;
    }
    // An automatic resume stays in the open conversation, even after a merge.
    const targetThread = !stayInReader && !('reply' in target) && item.thread && isMailThreadId(item.thread) ? item.thread : null;
    draftReturn.current = inDrafts && targetThread
      ? { owner: accountEmail, mailbox: mailboxId, draftId: latest.id, thread: targetThread }
      : null;
    if (targetThread && targetThread !== originRoute) enterMailThread(targetThread);
    setDraftFeedback({ id: latest.id, text: '已保存到本机' });
    setComposer(active => active ?? item);
  }

  const target = useMailTarget();
  useEffect(() => {
    if (!target || accountsQuery.isPending) return;
    if (composer || accountsQuery.error || !accounts.some(({ id }) => id === target.mailbox)) {
      if (consumeMailTarget(target)) notify.warning({
        source: 'mail',
        title: composer ? '请先关闭当前写信窗口' : accountsQuery.error ? '暂时无法读取邮箱，请稍后重试' : '原邮箱未连接',
      });
      return;
    }
    if (mailboxId !== target.mailbox || folder !== target.folder || opened || workflow) {
      setOpened(null);
      setSelectedId(target.mailbox);
      setFolder(target.folder);
      if (workflow) selectView?.(defaultMailView);
      return;
    }
    if (!consumeMailTarget(target)) return;
    setQuery('');
    setSearchComposing(false);
    if (target.folder === '已发送') openOutboxHistory(target.jobId);
    else {
      setOutboxSelection(null);
      if (target.folder === '草稿') void openMailDraft(target);
    }
  }, [target, accountsQuery.isPending, accountsQuery.error, accounts, mailboxId, folder, opened, workflow, composer, selectView, openOutboxHistory]);

  const finishSent = useCallback(
    ({ accountId, thread, archived }: { accountId: string; thread?: string; archived: boolean }) => {
      const scopePrefix = getActiveCacheScopeKey();
      if (scopePrefix) {
        void removePersistentIdbEntries(`mailLists:${scopePrefix}:${accountId}:`);
        if (thread) {
          void removePersistentIdbEntries(`mailThreads:${scopePrefix}:["${accountId}","${thread}"`);
        }
      }
      const refresh = invalidateMailAfterSend(accountId, thread);
      if (archived && thread) {
        setOpened((current) => (current?.id === thread ? null : current));
        if (readMailThreadRoute() === thread) navigateTo(mailLocation(null), { replace: true });
      }
      return refresh;
    },
    [],
  );

  const writableAccounts = accounts.filter(({ canWrite }) => canWrite);
  const preferredSender =
    writableAccounts.find(({ id }) => id === account?.id) ??
    writableAccounts.find(({ id }) => id === defaultAccountId) ??
    writableAccounts[0];
  const composerAccount = composer &&
    (!composer.localDraftMailbox || accounts.some(({ id }) => id === composer.localDraftMailbox))
    ? (accounts.find(({ id }) => id === composer.accountId) ?? (composer.localDraftId ? null : account))
    : null;

  useEffect(() => {
    if (composer || !account || !restoredDrafts.length) return;
    const restored = sendQueue.takeDraft() as LiveMailComposerSpec | undefined;
    if (restored) setComposer(restored);
  }, [account, composer, restoredDrafts, sendQueue]);

  const buildOptimisticReply = useCallback(
    (
      pendingComposer: LiveMailComposerSpec,
      payload: MailSendRequest,
      accountId: string,
      jobId?: string,
    ): OptimisticMailReply | null => {
      const targetThreadId = pendingComposer.thread;
      if (!targetThreadId) return null;
      const senderAccount = accounts.find((item) => item.id === accountId) ?? account;
      const bodyHtml = payload.body ?? '';
      const inlineImages = optimisticMailInlineImages(payload.files ?? []);
      const optimisticMessage: LiveMessageDetail = {
        id: `optimistic:${payload.requestKey}`,
        from: [{ email: senderAccount?.email ?? accountEmail, name: senderAccount?.name ?? '' }],
        to: (payload.to ?? []).map((item) => ({ email: item.email, name: item.name ?? '' })),
        cc: (payload.cc ?? []).map((item) => ({ email: item.email, name: item.name ?? '' })),
        replyTo: [],
        subject: payload.subject ?? '',
        snippet: optimisticReplySnippet(bodyHtml),
        body: bodyHtml,
        bodyMissing: false,
        timestamp: Math.floor(Date.now() / 1000),
        unread: false,
        sent: false,
        tracking: null,
        trackingOpenedAt: null,
        inlineIds: [],
        truncated: false,
        files: [],
        attachments: [],
      };
      return {
        requestKey: payload.requestKey,
        ...(jobId ? { jobId } : {}),
        accountId,
        threadId: targetThreadId,
        status: 'sending',
        ...(Object.keys(inlineImages).length ? { inlineImages } : {}),
        message: optimisticMessage,
      };
    },
    [account, accountEmail, accounts],
  );

  const watchSend = useCallback((
    pendingComposer: LiveMailComposerSpec,
    payload: MailSendRequest,
    accountId: string,
    initial: { jobId?: string; undoUntil?: string | null; messageId?: string | null; recovered?: boolean },
  ) => {
    const editableDraft = { ...pendingComposer, temporary: undefined, accountId, retryPayload: undefined, sendError: undefined };
    let jobId = initial.jobId;
    const scheduled = Boolean(payload.scheduledAt);
    if (!scheduled) addSentAttempt(payload, accountId, jobId);
    const scope = getMemoryCacheScope();
    const generation = getCacheSessionGeneration();
    const sameSession = () => generation === getCacheSessionGeneration() &&
      accountEmail === currentDraftOwner.current;
    let id = `mail-outbox:${jobId ?? payload.requestKey}`;
    const undoUntil = Date.parse(initial.undoUntil ?? '') || 0;
    const remainingMs = scheduled ? 0 : Math.max(0, undoUntil - Date.now());
    let cancellation: Promise<void> | undefined;
    const controller = new AbortController();
    const identifyJob = (confirmedJobId?: string | null) => {
      if (jobId || !confirmedJobId || !sameSession() || controller.signal.aborted) return;
      notify.dismiss(id);
      jobId = confirmedJobId;
      id = `mail-outbox:${jobId}`;
    };
    const reportCancellation = (restored: boolean) => {
      if (restored) notify.success({ id, source: 'mail', title: '已撤销发送' });
      else notify.warning({ id, source: 'mail', title: '已撤销发送，未能恢复草稿', description: '请刷新后查看本机草稿。' });
    };
    const viewHistory = () => {
      if (!sameSession()) return;
      openMailTarget({ folder: '已发送', mailbox: accountId, jobId: jobId ?? null }, scope);
    };
    const restoreReleasedDraft = async () => {
      const restoredAt = await persistDraft(editableDraft, payload.requestKey);
      if (restoredAt !== undefined && sameSession()) {
        if (scheduled) refreshScheduled();
        editableDraft.localDraftUpdatedAt = restoredAt;
        // An already open check-only composer must become an editable draft
        // using this exact persisted version, not a stale retry payload.
        setComposer(active => active?.retryPayload?.requestKey === payload.requestKey ? editableDraft : active);
        return true;
      }
      return false;
    };

    const reportConfirmedSend = (errorCode?: string | null, messageId?: string | null, threadId?: string | null) => {
      if (!jobId || !sameSession()) return;
      const archived = payload.archiveAfterSend === true && !errorCode;
      const copy = mailSendPresentation('sent', errorCode);
      if (copy.detail) {
        const thread = pendingComposer.thread;
        notify.warning({
          id, source: 'mail', placement: 'corner', title: copy.title, description: copy.detail,
          icon: <Archive aria-hidden="true" />,
          action: thread && isMailThreadId(thread)
            ? { label: '打开原会话', onClick: () => { if (sameSession()) enterMailThread(thread); } }
            : { label: '查看发送记录', onClick: viewHistory },
        });
      } else {
        notify.success({ id, event: 'mailSent', source: 'mail', placement: 'top',
          title: archived ? '发送已受理，原邮件已归档' : copy.title });
      }
      if (payload.kind === 'new') {
        if (scheduled) addSentAttempt(payload, accountId, jobId);
        const receipt = pendingSentAttempt(payload, accountId);
        recordMailSentReceipt({ ...receipt, jobId, ...(threadId ? { threadId } : {}) },
          getActiveCacheScopeKey(), getCacheSessionGeneration());
      }
      void removeSentDraft(pendingComposer.localDraftMailbox, pendingComposer.localDraftId, payload.requestKey)
        .then(() => { if (scheduled && sameSession()) refreshScheduled(); });
      updateSentAttempt(payload.requestKey, { status: 'sent_syncing', jobId, ...(threadId ? { threadId } : {}) });
      if (archived) {
        clearOptimisticReply(payload.requestKey);
      } else {
        updateOptimisticReplyStatus(payload.requestKey, 'sent_syncing', {
          jobId,
          ...(messageId ? { matchedMessageId: messageId } : {}),
        });
      }
      void finishSent({ accountId, thread: pendingComposer.thread, archived });
    };

    if (!scheduled && pendingComposer.thread) {
      setOptimisticReplies((current) => {
        const existing = current.find((item) => item.requestKey === payload.requestKey);
        if (existing) {
          return current.map((item) =>
            item.requestKey === payload.requestKey
              ? { ...item, jobId, status: item.status === 'sent_syncing' ? 'sent_syncing' : 'sending' }
              : item,
          );
        }
        const created = buildOptimisticReply(pendingComposer, payload, accountId, jobId);
        return created ? [...current, created] : current;
      });
    }

    const confirmation = createMailConfirmation({
      scheduled,
      read: async () => {
        const status = await readMailSendStatus(jobId ?? payload.requestKey, controller.signal);
        // A recovered request may acquire its canonical job ID on the first GET.
        identifyJob(status.jobId);
        return status;
      },
      signal: controller.signal,
      current: sameSession,
      releaseMissing: async () => {
        // An observed job was admitted; a later missing record is unknown.
        // Never attempt to release it. For an unacknowledged key, require the
        // exact scoped atomic server tombstone before allowing another send.
        if (jobId || !sameSession()) return false;
        const released = await releaseMailSend(accountId, payload.requestKey);
        return sameSession() && released.released === true;
      },
    });

    function showCheckAgain(reason: MailConfirmationReason) {
      if (!sameSession()) return;
      const accepted = reason === 'archive_pending';
      const acceptedReconciling = reason === 'accepted_reconciling';
      const waiting = reason.startsWith('waiting_');
      const optimisticState = (accepted || acceptedReconciling) ? 'sent_syncing' : waiting ? 'sending' : 'unconfirmed';
      updateOptimisticReplyStatus(payload.requestKey, optimisticState, { jobId });
      updateSentAttempt(payload.requestKey, { status: optimisticState, jobId });
      if (accepted || acceptedReconciling || reason === 'unconfirmed') {
        notify.info({
          id, source: 'mail', placement: 'top',
          title: accepted ? '已受理，正在核对归档状态' :
            acceptedReconciling ? '已受理，正在核对已发送箱' : '暂未确认邮件已发送',
          ...(reason === 'unconfirmed' ? {
            description: '系统将继续在后台检查状态，不会重新提交邮件。',
            action: { label: '立即查看状态', onClick: () => { if (sameSession()) sendQueue.wake(payload.requestKey); } },
          } : {}),
        });
        return;
      }
      notify.warning({
        id,
        event: waiting ? 'mailSending' : 'mailSendFailed',
        source: 'mail',
        placement: 'corner', duration: Infinity,
        title: reason === 'waiting_provider_limit' ? '邮箱服务暂时限流' : reason === 'waiting_database' ? '服务暂不可用，等待恢复' : reason === 'waiting_auth_retry' ? '凭据已刷新，等待重试' :
          reason === 'missing' ? '发送记录暂无法核实' : '发送状态待确认',
        description: waiting ? '系统会安全恢复原任务，无需再次发送。' : reason === 'missing' ? '请手动查看发送状态，未经确认不会重新提交邮件。' : '系统将继续在后台检查状态，不会重新提交邮件。',
        action: {
          label: '立即查看状态',
          onClick: () => {
            if (!sameSession()) return;
            if (!sendQueue.wake(payload.requestKey)) watchSend(pendingComposer, payload, accountId, { jobId, recovered: true });
          },
        },
      });
    }

    const undo = sendQueue.schedule({
      key: payload.requestKey,
      delay: remainingMs,
      draft: editableDraft,
      send: async (background) => {
        // A timely cancel may still be in flight at the deadline. Let its
        // authoritative answer settle before polling or restoring the draft.
        if (cancellation) await cancellation;
        return confirmation.run(background, !scheduled && initial.recovered === true);
      },
      wake: confirmation.wake,
      adoptExisting: true,
      onBackground: showCheckAgain,
      onStart: () => {
        if (scheduled || !sameSession() || cancellation || hasMailFeedback(id, scope)) return;
        notify.loading({ id, event: 'mailSending', source: 'mail', placement: 'top', title: '正在确认发送状态' });
      },
      onSuccess: (status) => {
        if (!sameSession() || !status) return;
        if (scheduled && status.state === 'pending') {
          refreshScheduled();
          invalidateScheduledMail(accountId);
          return;
        }
        if (status.state === 'not_admitted') {
          invalidateOutboxHistory();
          clearOptimisticReply(payload.requestKey);
          settleSentAttempts([payload.requestKey]);
          void restoreReleasedDraft().catch(() => false).then(restored => {
            if (!sameSession()) return;
            const copy = mailSendPresentation('failed', 'mail_send_intent_released', restored ? 'saved' : 'unknown');
            notify.error({ id, event: 'mailSendFailed', source: 'mail', duration: Infinity,
              title: '原邮件未进入发送队列', description: restored ? copy.detail ?? undefined : '未能恢复草稿，请刷新后查看本机草稿。',
              action: restored ? { label: '打开草稿', onClick: () => reopenSavedDraft(editableDraft, scope) } : undefined,
            });
          });
          return;
        }
        // A remounted inbox may adopt a watcher whose read callback still
        // belongs to the previous route.
        identifyJob(status.jobId);
        invalidateOutboxHistory();
        if (status.state === 'sent') {
          reportConfirmedSend(status.errorCode, status.messageId, status.threadId);
        } else if (status.state === 'unconfirmed') {
          // The server exhausted automatic reconciliation. Keep the exact
          // pending intent / checkpoint and never present a resend action.
          updateOptimisticReplyStatus(payload.requestKey, 'unconfirmed', { jobId });
          updateSentAttempt(payload.requestKey, { status: 'unconfirmed', jobId });
          const copy = mailSendPresentation('unconfirmed', status.errorCode);
          notify.warning({
            id, event: 'mailSendFailed', source: 'mail', placement: 'corner', duration: Infinity,
            title: copy.title, description: copy.detail ?? undefined,
            action: { label: '查看发送记录', onClick: viewHistory },
          });
        } else if (status?.state === 'cancelled' || status?.state === 'failed') {
          clearOptimisticReply(payload.requestKey);
          if (status.state === 'cancelled') settleSentAttempts([payload.requestKey]);
          else updateSentAttempt(payload.requestKey, { status: 'failed', jobId });
          void restoreReleasedDraft().catch(() => false).then((restored) => {
            if (!sameSession()) return;
            if (status.state === 'failed') {
              if (hasMailFeedback(id, scope) && !notify.has(id, 'mailSendFailed')) return;
              markMailFeedback(id, scope);
              const copy = mailSendPresentation('failed', status.errorCode, restored ? 'saved' : 'unknown');
              notify.error({
                id,
                event: 'mailSendFailed',
                source: 'mail',
                duration: Infinity,
                title: copy.title,
                description: restored ? copy.detail ?? undefined : `${copy.detail ?? ''}未能恢复草稿，请刷新后查看本机草稿。`,
                ...(copy.settingsHref ? { href: copy.settingsHref, linkLabel: copy.actionLabel } : {}),
                action: restored
                  ? { label: '打开草稿', onClick: () => reopenSavedDraft(editableDraft, scope) }
                  : { label: '查看发送记录', onClick: viewHistory },
              });
            } else {
              reportCancellation(restored);
            }
          });
        }
      },
      onFailure: (_error, _recover, discard) => {
        discard();
        if (sameSession()) showCheckAgain('pending');
      },
      onFinish: () => {
        controller.abort();
        notify.dismiss(id);
      },
    });
    if (!undo) return;
    if (remainingMs > 0 && jobId) {
      notify.info({
        id,
        event: 'mailSending',
        source: 'mail',
        placement: 'top',
        undoUntil,
        title: '等待发送',
        icon: <Send aria-hidden="true" />,
        action: {
          label: '撤销发送',
          dismissOnAction: false,
          onClick: () => {
            if (!sameSession() || !jobId || cancellation || controller.signal.aborted || Date.now() >= undoUntil) return;
            notify.loading({ id, source: 'mail', placement: 'top', title: '正在撤销发送' });
            cancellation = cancelMailSend(jobId)
              .then(async (result) => {
                if (!sameSession()) return;
                if (result.cancelled) {
                  invalidateOutboxHistory();
                  settleSentAttempts([payload.requestKey]);
                  const restored = await restoreReleasedDraft().catch(() => false);
                  if (!sameSession()) return;
                  clearOptimisticReply(payload.requestKey);
                  if (restored) undo(true);
                  else sendQueue.retire(payload.requestKey);
                  controller.abort();
                  reportCancellation(restored);
                } else {
                  notify.warning({ id, source: 'mail', title: '未能撤销发送，请查看发送状态' });
                }
              })
              .catch(() => { if (sameSession()) notify.error({ id, source: 'mail', title: '撤销结果待确认，请查看发送状态。' }); });
            return cancellation;
          },
        },
      });
    }
  }, [
    accountEmail,
    addSentAttempt,
    buildOptimisticReply,
    clearOptimisticReply,
    finishSent,
    persistDraft,
    refreshScheduled,
    removeSentDraft,
    sendQueue,
    settleSentAttempts,
    updateSentAttempt,
    updateOptimisticReplyStatus,
  ]);

  // A saved client intent is a recovery pointer, never an instruction to send.
  // Use GET even if the original POST response (including its job ID) was lost.
  const watchRecoveredDraft = useRef(watchSend);
  watchRecoveredDraft.current = watchSend;
  const sendRecoveryScope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  // The server list is authoritative for pending reservations only. Resolve
  // departures with the original request key, never submit the message again.
  const checkpointIndex = useRef(scheduledMail.byKey);
  checkpointIndex.current = scheduledMail.byKey;
  useEffect(() => {
    if (missingCheckpoints === '[]') return;
    const generation = getCacheSessionGeneration();
    let stopped = false;
    const current = () => !stopped && generation === getCacheSessionGeneration()
      && sendRecoveryScope === getMemoryCacheScope() && accountEmail === currentDraftOwner.current;
    const unresolved = new Set<string>(JSON.parse(missingCheckpoints));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let failures = 0;
    const resolveMissing = async () => {
      if (!current() || running || !unresolved.size) return;
      running = true;
      clearTimeout(timer);
      for (const key of unresolved) {
        const pointer = checkpointIndex.current.get(key);
        if (!current()) return;
        if (!pointer || sendQueue.hasPending(key)) {
          unresolved.delete(key);
          continue;
        }
        let saved: StoredMailDraft | undefined;
        try {
          saved = await localMailDraftStore(accountEmail, pointer.mailbox).get(pointer.id);
        } catch {
          // A transient IndexedDB failure must not orphan the checkpoint.
          continue;
        }
        unresolved.delete(key);
        const spec = saved?.composer;
        const payload = spec?.retryPayload;
        if (!current() || !spec || !payload?.scheduledAt || payload.requestKey !== key || spec.accountId !== pointer.accountId) continue;
        watchRecoveredDraft.current(spec, payload, pointer.accountId, { recovered: true });
      }
      running = false;
      if (current() && unresolved.size && failures < 3) {
        timer = setTimeout(resolveMissing, 1000 * 4 ** failures++);
      }
    };
    const resume = () => { failures = 0; void resolveMissing(); };
    void resolveMissing();
    window.addEventListener('online', resume);
    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener('online', resume);
    };
  }, [missingCheckpoints, accountEmail, sendRecoveryScope, sendQueue]);
  useEffect(() => {
    if (!accountEmail || recoveryMailboxes === '[]') return;
    const controller = new AbortController();
    const generation = getCacheSessionGeneration();
    const active = () => !controller.signal.aborted && generation === getCacheSessionGeneration()
      && sendRecoveryScope === getMemoryCacheScope() && accountEmail === currentDraftOwner.current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    const recovered = new Set<string>();
    async function recover() {
      if (!active() || running) return;
      running = true;
      clearTimeout(timer);
      let retryNeeded = false;
      try {
        for (const mailbox of JSON.parse(recoveryMailboxes) as string[]) {
          if (!active()) return;
          const store = localMailDraftStore(accountEmail, mailbox);
          const drafts = await store.listPending().catch(() => { retryNeeded = true; return []; });
          for (const row of drafts) {
            if (!active()) return;
            if (!row.sendIntent || !row.accountId || row.scheduledAt || recovered.has(row.sendIntent)) continue;
            // Adopt the app-owned watcher on re-entry; do not restart its GET loop.
            const draft = await store.get(row.id).catch(() => { retryNeeded = true; return undefined; });
            if (!active() || !draft || draft.composer.retryPayload?.requestKey !== row.sendIntent) continue;
            const item = draft.composer;
            const payload = item.retryPayload;
            if (!payload || !item.accountId) continue;
            try {
              const status = await readMailSendStatus(payload.requestKey, controller.signal);
              if (status?.jobId && active()) {
                recovered.add(row.sendIntent);
                watchRecoveredDraft.current(item, payload, item.accountId, { ...status, recovered: true });
              }
            } catch {
              // The request key is durable even if its enqueue acknowledgment
              // was lost. Start an app-owned status-only watcher.
              if (active()) {
                recovered.add(row.sendIntent);
                watchRecoveredDraft.current(item, payload, item.accountId, { recovered: true });
              }
            }
          }
        }
      } finally {
        running = false;
        if (active() && retryNeeded) timer = setTimeout(() => void recover(), 30_000);
      }
    }
    const resume = () => { if (navigator.onLine) void recover(); };
    window.addEventListener('online', resume);
    void recover();
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener('online', resume);
    };
  }, [accountEmail, recoveryMailboxes, sendRecoveryScope]);

  async function changeSchedule(item: ScheduledMailItem, action: ScheduleAction, at?: string) {
    const generation = getCacheSessionGeneration();
    const current = () => generation === getCacheSessionGeneration() && getMemoryCacheScope() === sendRecoveryScope &&
      currentDraftOwner.current === accountEmail && connectedDraftMailboxes.current.includes(mailboxId);
    const pointer = scheduledMail.byKey.get(item.requestKey);
    const cancelling = action === 'edit' || action === 'cancel';
    let original: LiveMailComposerSpec | undefined;
    if (cancelling && pointer?.accountId === mailboxId) {
      const local = await localMailDraftStore(accountEmail, pointer.mailbox).get(pointer.id).catch(() => undefined);
      const spec = local?.composer;
      if (spec?.draft && spec.retryPayload?.scheduledAt && spec.accountId === mailboxId &&
          spec.retryPayload.requestKey === item.requestKey && spec.localDraftId === pointer.id &&
          spec.localDraftMailbox === pointer.mailbox) original = spec;
    }
    if (action === 'edit' && !original) throw new Error('未找到完整的本机草稿，预约未取消。请回到原设备编辑。');
    if (!current() || activeDraftMailbox.current !== mailboxId) return;
    try {
      await changeScheduledMail(mailboxId, item, action === 'edit' ? 'cancel' : action, at);
    } catch (error) {
      if (!current()) return;
      invalidateScheduledMail(mailboxId);
      const conflict = error && typeof error === 'object' && 'status' in error && error.status === 409;
      throw new Error(conflict ? '预约已变更或已开始发送，请关闭后查看最新状态。' : '操作未确认，请刷新后查看最新状态。');
    }
    if (!current()) return;
    if (cancelling) {
      sendQueue.retire(item.requestKey);
      if (original) {
        const released = await persistDraft({ ...original, retryPayload: undefined, sendError: undefined }, item.requestKey)
          .catch(() => undefined);
        if (!current()) return;
        if (released !== undefined && action === 'edit' && activeDraftMailbox.current === mailboxId &&
            readMailFolderFromUrl({ onlyLive: true }) === '定时发送') {
          const draft = { ...original, retryPayload: undefined, sendError: undefined, localDraftUpdatedAt: released };
          setComposer(active => active ?? draft);
        }
        if (released === undefined) notify.warning({ source: 'mail', title: '已取消预约，请刷新后核对本机草稿。' });
        else if (action === 'cancel') notify.success({ source: 'mail', title: '已取消定时发送，邮件已恢复到草稿' });
      } else notify.success({ source: 'mail', title: '已取消定时发送' });
    } else {
      notify.success({ source: 'mail', title: action === 'sendNow' ? '已提交发送任务' : '已修改发送时间' });
    }
    invalidateOutboxHistory();
    invalidateScheduledMail(mailboxId);
    refreshScheduled();
  }

  async function scheduleSend({
    accountId,
    payload,
    draft,
    composer: pendingComposer,
    seconds,
    checkOnly,
  }: {
    accountId: string;
    payload: MailSendRequest;
    draft: MailComposeDraft;
    composer: LiveMailComposerSpec;
    seconds: number;
    checkOnly: boolean;
  }): Promise<number | undefined> {
    const generation = getCacheSessionGeneration();
    const sameSession = () => generation === getCacheSessionGeneration() &&
      accountEmail === currentDraftOwner.current;
    if (!sameSession()) throw new Error('登录已切换，请重新打开草稿。');
    const spec = { ...pendingComposer, temporary: undefined, accountId, draft: pendingComposer.draft ?? draft, retryPayload: payload };
    if (checkOnly) {
      const accepted = await readMailSendStatus(payload.requestKey).catch((error: unknown) => {
        if (sameSession()) {
          // Manual check only wakes the same bounded status-only recovery.
          // In particular, one 404 cannot free a pending intent.
          if (!sendQueue.wake(payload.requestKey)) watchSend(spec, payload, accountId, { recovered: true });
        }
        throw error;
      });
      if (!sameSession()) return undefined;
      if (!accepted.jobId) throw new Error('无法读取发送任务。');
      invalidateOutboxHistory();
      draftReturn.current = null;
      setComposer(null);
      if (payload.scheduledAt && accepted.state === 'pending' && Date.parse(accepted.undoUntil ?? '') > Date.now()) {
        refreshScheduled();
        invalidateScheduledMail(accountId);
        openMailTarget({ folder: '定时发送', mailbox: accountId }, sendRecoveryScope);
        return undefined;
      }
      watchSend(spec, payload, accountId, { ...accepted, jobId: accepted.jobId });
      sendQueue.wake(payload.requestKey);
      return undefined;
    }

    const notifyId = `mail-send:${payload.requestKey}`;
    if (!payload.scheduledAt) addSentAttempt(payload, accountId);
    if (!payload.scheduledAt && pendingComposer.thread) {
      const immediate = buildOptimisticReply(pendingComposer, payload, accountId);
      if (immediate) upsertOptimisticReply(immediate);
    }
    draftReturn.current = null;
    setComposer(null);
    notify.loading({
      id: notifyId,
      event: 'mailSending',
      source: 'mail',
      placement: 'top',
      loadingDelayMs: NOTIFICATION_INTERACTION_POLICY.loadingDelayMs,
      title: payload.scheduledAt ? '正在安排定时发送' : '正在提交邮件',
    });

    void sendMailMessage(accountId, payload.scheduledAt ? payload : { ...payload, delaySeconds: seconds })
      .then(async (accepted) => {
        if (!sameSession()) return;
        if (isRejectedMailAdmission(accepted, payload.requestKey)) {
          clearOptimisticReply(payload.requestKey);
          sendQueue.retire(payload.requestKey);
          invalidateOutboxHistory();
          let reopenSpec: LiveMailComposerSpec | undefined;
          try {
            const releasedAt = await persistDraft({ ...spec, retryPayload: undefined, sendError: undefined }, payload.requestKey);
            if (releasedAt !== undefined) reopenSpec = { ...spec, localDraftUpdatedAt: releasedAt, retryPayload: undefined, sendError: undefined };
          } catch { /* preserve the exact pending draft on persistence failure */ }
          if (!sameSession()) return;
          if (reopenSpec) setComposer(active => active?.retryPayload?.requestKey === payload.requestKey ? reopenSpec! : active);
          updateSentAttempt(payload.requestKey, { status: 'failed', recoveryDraft: reopenSpec ?? spec });
          const copy = mailSendPresentation('failed', accepted.errorCode, reopenSpec ? 'saved' : 'unknown');
          notify.error({ id: notifyId, event: 'mailSendFailed', source: 'mail', duration: Infinity,
            title: copy.title, description: copy.detail ?? undefined,
            ...(copy.settingsHref ? { href: copy.settingsHref, linkLabel: copy.actionLabel } : {}),
            action: { label: reopenSpec ? '打开草稿' : '查看状态', onClick: () => {
              if (!sameSession()) return;
              if (reopenSpec) reopenSavedDraft(reopenSpec, sendRecoveryScope);
              else watchSend(spec, payload, accountId, { recovered: true });
            } },
          });
          return;
        }
        if (!accepted.jobId || ('admissionRejected' in accepted && accepted.admissionRejected === true)) throw new Error('无法读取发送任务。');
        invalidateOutboxHistory();
        notify.dismiss(notifyId);
        if (payload.scheduledAt && accepted.state === 'pending') {
          refreshScheduled();
          invalidateScheduledMail(accountId);
          notify.success({
            id: notifyId, source: 'mail', title: '已安排定时发送',
            action: { label: '查看', onClick: () => openMailTarget({ folder: '定时发送', mailbox: accountId }, sendRecoveryScope) },
          });
          return;
        }
        watchSend(spec, payload, accountId, { ...accepted, jobId: accepted.jobId });
      })
      .catch(async (_cause: unknown) => {
        if (!sameSession()) return;
        updateOptimisticReplyStatus(payload.requestKey, 'unconfirmed');
        updateSentAttempt(payload.requestKey, { status: 'unconfirmed', recoveryDraft: spec });
        notify.dismiss(notifyId);
        // The provider may already have accepted this exact request key.
        // Observe it by GET immediately, and continue at the background cadence.
        watchSend(spec, payload, accountId, { recovered: true });
      });
    return undefined;
  }

  if (!account) {
    if (accountsQuery.isPending) {
      const composeToolbarButton = (
    <MailToolbarComposeButton
      onClick={() => setComposer({ kind: 'new', accountId: (preferredSender ?? account).id })}
      disabled={!account}
      title={!account ? '暂无可用发件账号' : undefined}
    />
  );
  return (
        <WorkspaceSplit
          className="mx"
          sheetEdges="start end"
          narrow={routeId ? 'switch' : 'stack'}
          activePane="main"
          onCompactChange={setCompact}
        >
          {!sidebarCollapsed && (
            <WorkspaceSplitSidebar
              className="mx-nav workspace-split-scroll"
              aria-label="正在读取邮件侧栏"
              aria-busy="true"
            >
              <header className="mx-toolbar workspace-split-toolbar mx-nav-header" aria-hidden="true">
                <h2 className="mx-nav-title">邮件</h2>
                <Skeleton className="size-7 rounded-md motion-reduce:animate-none" />
              </header>
              <div className="mt-3 grid gap-3">
                <Skeleton className="h-9 w-full rounded-full motion-reduce:animate-none" aria-hidden="true" />
                <Skeleton className="h-9 w-full motion-reduce:animate-none" aria-hidden="true" />
              </div>
            </WorkspaceSplitSidebar>
          )}
          <WorkspaceSplitMain className="mx-main" aria-label={routeId ? '邮件详情' : '邮件列表'}>
              <header className="mx-toolbar workspace-split-toolbar" aria-hidden="true">
                <Skeleton className="h-4 w-12 motion-reduce:animate-none" />
                <div className="mx-toolbar-actions"><Skeleton className="size-7 rounded-md motion-reduce:animate-none" /></div>
              </header>
            <div className={`mx-scroll workspace-split-scroll workspace-pane-inset${routeId ? '' : ' mx-message-list workspace-scroll-no-gutter'}`}>
              <MailLoading fillList={!routeId} grouped={!routeId} />
            </div>
          </WorkspaceSplitMain>
        </WorkspaceSplit>
      );
    }
    if (accountsQuery.error != null && getErrorInfo(accountsQuery.error).code !== 'mail_not_connected') {
      const composeToolbarButton = (
    <MailToolbarComposeButton
      onClick={() => setComposer({ kind: 'new', accountId: (preferredSender ?? account).id })}
      disabled={!account}
      title={!account ? '暂无可用发件账号' : undefined}
    />
  );
  return (
        <div className="workspace-pane-inset">
          <MailReadError error={accountsQuery.error} retry={() => void accountsQuery.refetch()} />
        </div>
      );
    }
    const composeToolbarButton = (
    <MailToolbarComposeButton
      onClick={() => setComposer({ kind: 'new', accountId: (preferredSender ?? account).id })}
      disabled={!account}
      title={!account ? '暂无可用发件账号' : undefined}
    />
  );
  return (
      <>
        {renderEmpty ? renderEmpty('暂无已授权邮箱。') : (
          <MailState
            title="还没有连接邮箱"
            action={
              <Button type="button" variant="outline" onClick={goSettings}>
                前往邮箱连接
              </Button>
            }
          />
        )}
      </>
    );
  }

  const searchLabel = inDrafts ? '搜索草稿' : inScheduled ? '搜索定时邮件' : '搜索邮件';
  const changeSearch = (value: string) => { setQuery(value); closeThread(); };
  const searchControl = (
    <MailToolbarSearch
      ariaLabel={searchLabel}
      placeholder={searchLabel}
      value={query}
      onChangeValue={changeSearch}
      onCompositionStart={() => setSearchComposing(true)}
      onBlur={() => setSearchComposing(false)}
      onCompositionEnd={(nextValue) => {
        changeSearch(nextValue);
        setSearchComposing(false);
      }}
    />
  );
  const composeToolbarButton = (
    <MailToolbarComposeButton
      onClick={() => setComposer({ kind: 'new', accountId: (preferredSender ?? account).id })}
      disabled={!account}
      title={!account ? '暂无可用发件账号' : undefined}
    />
  );
  return (
    <WorkspaceSplit
      className="mx"
      sheetEdges="start end"
      narrow={opened || routeId ? 'switch' : 'stack'}
      activePane="main"
      onCompactChange={setCompact}
    >
      {!sidebarCollapsed && (
        <MailSidebar
          readOnly
          hasSendFailure={sendFailures.hasFailure}
          sendFailureCount={sendFailures.failureCount}
          onOpenOutbox={() => openOutboxHistory()}
          canCompose={Boolean(account)}
          onCollapseSidebar={() => toggleSidebarCollapsed(true)}
          onCompose={() => {
            setComposer({ kind: 'new', accountId: (preferredSender ?? account).id });
          }}
          folder={workflow ? null : folder}
          workflowView={workflow ? view : undefined}
          onWorkflowChange={selectView}
          accounts={accounts}
          selected={account}
          onAccountChange={(id) => {
            setSelectedId(id);
            setOutboxSelection(null);
            draftReturn.current = null;
            setComposer(null);
            closeThread();
            setQuery('');
            setSearchComposing(false);
            setFolder(defaultMailFolder);
            writeMailFolderToUrl(defaultMailFolder, { replace: true });
            selectView?.(defaultMailView);
          }}
          onFolderChange={(name) => {
            if (folder !== name) {
              setQuery('');
              setSearchComposing(false);
            }
            setFolder(name);
            writeMailFolderToUrl(name);
            closeThread();
            selectView?.(defaultMailView);
          }}
          onConnect={goSettings}
          inboxUnreadCount={pendingMutationCounts?.inbox ?? inboxUnread.count}
          draftCount={currentDrafts?.rows ? formalDraftList.length : null}
          junkUnreadCount={pendingMutationCounts?.junk ?? sidebarCounts.junkUnreadCount}
          trashUnreadCount={pendingMutationCounts?.trash ?? sidebarCounts.trashUnreadCount}
        />
      )}
      <MailOutboxHistory
        key={JSON.stringify([accountEmail, account.id])}
        owner={accountEmail}
        mailbox={account.id}
        address={account.email}
        history={outboxHistory}
        open={Boolean(selectedOutbox)}
        focusedJobId={selectedOutbox?.jobId ?? null}
        onClose={() => setOutboxSelection(null)}
        onSentJobs={reconcileSentDrafts}
      />
      {routeId && !opened ? (
        <WorkspaceSplitMain className="mx-main" aria-label="邮件详情">
          <header className="mx-toolbar workspace-split-toolbar"><div className="mx-heading">{sidebarCollapsed && <MailSidebarToggleButton collapsed onToggle={() => toggleSidebarCollapsed(false)} />}<h1>邮件详情</h1><div className="mx-toolbar-actions">{composeToolbarButton}{searchControl}</div></div></header>
          <div className="mx-scroll workspace-split-scroll workspace-pane-inset">
            {routeFailure?.id === routeId ? (
              <>
                <MailReadError
                  error={routeFailure.error}
                  retry={() => setRouteAttempt((n) => n + 1)}
                />
                <Button type="button" variant="outline" onClick={closeThread}>
                  返回邮件列表
                </Button>
              </>
            ) : (
              <MailLoading />
            )}
          </div>
        </WorkspaceSplitMain>
      ) : workflow ? (
        <WorkspaceSplitMain className="mx-main" aria-label={view}>
          <header className="mx-toolbar workspace-split-toolbar"><div className="mx-heading">{sidebarCollapsed && <MailSidebarToggleButton collapsed onToggle={() => toggleSidebarCollapsed(false)} />}<h1>{view}</h1><div className="mx-toolbar-actions">{composeToolbarButton}{searchControl}</div></div></header>
          <div className="mx-scroll workspace-split-scroll mx-message-list workspace-pane-inset">
            <MailState
              centered
              media={<EmptyTrayIllustration />}
              title={`暂无${view}邮件`}
              description="真实邮箱暂未接入此工作流。"
            />
          </div>
        </WorkspaceSplitMain>
      ) : inScheduled ? (
        <ScheduledMailList key={JSON.stringify([accountEmail, account.id, sendRecoveryScope])}
          state={scheduledMail} mailbox={account.id} query={query} change={changeSchedule}
          heading={sidebarCollapsed && <MailSidebarToggleButton collapsed onToggle={() => toggleSidebarCollapsed(false)} />}
          toolbar={<>{composeToolbarButton}{searchControl}</>} />
      ) : inDrafts ? (
        <WorkspaceSplitMain className="mx-main" aria-label="草稿">
          <header className="mx-toolbar workspace-split-toolbar">
            <div className="mx-heading">
              {sidebarCollapsed && (
                <MailSidebarToggleButton collapsed onToggle={() => toggleSidebarCollapsed(false)} />
              )}
              <h1>草稿</h1>
              <div className="mx-toolbar-actions">{composeToolbarButton}{searchControl}</div>
            </div>
          </header>
          <div className={`mx-scroll workspace-split-scroll workspace-row-list mx-message-list workspace-pane-inset${selectingDrafts ? ' mx-selecting' : ''}`}>
            {currentDrafts?.error && <MailState title="无法读取本机草稿" action={
              <Button type="button" variant="outline" onClick={() => {
                setDraftRevision((revision) => revision + 1);
              }}>重试</Button>
            } />}
            {!draftRows.length && !currentDrafts && <MailLoading fillList />}
            {groupedDrafts.map(([label, groupRows], groupIndex) => (
              <div
                key={label}
                className="mx-group"
                aria-label={label}
                data-mail-following-group={groupIndex > 0 || undefined}
              >
                <DateGroupHeader label={label} />
                <div className="mx-group-rows">
                  {groupRows.map((row) => {
                    const title = row.subject.trim() || '（无主题）';
                    const saving = Boolean(draftProjections[draftTombstone(account.id, row.id)]?.row);
                    const senderAccount = accounts.find((item) => item.id === row.accountId) ?? account;
                    const toList = mailRecipients(row.to).map((entry) =>
                      recipientIdentity(entry, row.recipientNames),
                    );
                    const correspondent = toList.length
                      ? mailListCorrespondent(
                          {
                            participants: toList,
                            representativeFrom: [{ email: senderAccount.email }],
                            representativeTo: toList,
                          },
                          senderAccount.email,
                          senderAccount.aliases ?? [],
                        )
                      : {
                          label: '我 → 无收件人',
                          title: '我 → 无收件人',
                          direction: { kind: 'outgoing' as const, counterpart: '无收件人' },
                        };
                    const time = Math.floor(row.updatedAt / 1000);
                    const canSelect = !row.sendIntent && !saving;
                    const composeToolbarButton = (
    <MailToolbarComposeButton
      onClick={() => setComposer({ kind: 'new', accountId: (preferredSender ?? account).id })}
      disabled={!account}
      title={!account ? '暂无可用发件账号' : undefined}
    />
  );
  return (
                      <MailListRow
                        key={row.id}
                        readOnly={!canSelect}
                        showActions={false}
                        selecting={selectingDrafts && canSelect}
                        picked={draftSelection?.scope === draftSelectionScope && draftSelection.ids.has(row.id)}
                        onToggle={() => toggleDraftSelection(row.id)}
                        message={{ id: row.id, name: title, folder, from: correspondent.label, body: row.bodyPreview, ...dateFields(time) }}
                        fromTitle={correspondent.title}
                        direction={correspondent.direction}
                        unread={false}
                        count={1}
                        hasAttachments={row.attachmentCount > 0}
                        sendStatus={saving ? '正在保存草稿' : undefined}
                        onOpen={() => void openMailDraft(row)}
                        onAction={() => {}}
                        trailingAction={canSelect && !selectingDrafts ? (
                          <Button type="button" variant="ghost"
                            aria-label={`删除草稿：${title}`}
                            onClick={() => void removeLocalDraft(account.id, row.id, row.updatedAt)}>
                            删除
                          </Button>
                        ) : undefined}
                      />
                    );
                  })}
                </div>
              </div>
            ))}
            {draftRows.length > 0 && !visibleDrafts.length &&
              (stillSearchingDraftBodies ? <MailLoading fillList /> : <MailState title="没有匹配的草稿" />)}
            {currentDrafts && !currentDrafts.error && !draftRows.length &&
              <MailState centered media={<EmptyTrayIllustration />}
                title={folderEmptyCopy.草稿.title} description={folderEmptyCopy.草稿.description} />}
          </div>
          {selectingDrafts && (
            <div className="mx-bulk-position">
              <div className="mx-bulk-toolbar" role="toolbar" aria-label="批量草稿操作">
                <span role="status">已选择 {selectedDrafts.length} 项</span>
                <Button type="button" size="sm" variant="outline" onClick={() => setDraftSelection(undefined)}>清除</Button>
                <Button type="button" size="sm" variant="outline" onClick={() => {
                  setDraftSelection(undefined);
                  for (const row of selectedDrafts) void removeLocalDraft(account.id, row.id, row.updatedAt);
                }}>删除所选草稿</Button>
              </div>
            </div>
          )}
        </WorkspaceSplitMain>
      ) : (
        <LiveInbox
          key={account.id + ':' + folder}
          account={account.id}
          address={account.email}
          replyIdentity={account}
          aliases={account.aliases ?? undefined}
          folder={folder}
          query={query}
          searchControl={searchControl}
          searchComposing={searchComposing}
          refreshTotal={async () => {
            await Promise.all([inboxUnread.refresh(), sidebarCounts.refresh()]);
          }}
          opened={opened}
          openThread={openThread}
          closeThread={closeThread}
          onContactChange={onContactChange}
          canWrite={account.canWrite}
          onCompose={(next) => {
            const spec = { ...next, accountId: account.id };
            if (spec.kind === 'reply') void openMailDraft({ reply: spec });
            else {
              openDraftAttempt.current?.abort();
              setComposer(spec);
            }
          }}
          sendFailures={sendFailures}
          sentAttempts={localSentAttempts.filter((attempt) => attempt.accountId === account.id)}
          onSettleSentAttempts={settleSentAttempts}
          onSentThreadId={updateSentThreadId}
          onOpenSentAttempt={(attempt) => {
            if (attempt.jobId) openOutboxHistory(attempt.jobId);
            else if (attempt.recoveryDraft) setComposer((current) => current ?? attempt.recoveryDraft ?? null);
            else notify.info({ title: '正在提交邮件，请稍候。' });
          }}
          onOpenFailedAttempt={openOutboxHistory}
          remoteImages={remoteImages}
          blockTrackers={blockTrackers}
          showTracking={showTracking}
          showUnreadDot={showUnreadCount}
          blockedSenders={blockedSenders}
          onUpdateBlockedSenders={onUpdateBlockedSenders}
          optimisticReplies={optimisticReplies.filter((item) => item.accountId === account.id)}
          onClearOptimisticReply={clearOptimisticReply}
          formalDrafts={formalDraftList}
          activeComposerDraftId={composer?.localDraftId ?? null}
          activeComposerThreadId={composer && composer.kind !== 'new' ? (composer.thread ?? null) : null}
          onResumeDraft={(draft) => void openMailDraft(draft, true)}
          onDeleteDraft={(draft) => void removeLocalDraft(account.id, draft.id, draft.updatedAt)}
          sidebarCollapsed={sidebarCollapsed}
          onExpandSidebar={() => toggleSidebarCollapsed(false)}
          onComposeNew={() => setComposer({ kind: 'new', accountId: (preferredSender ?? account).id })}
        />
      )}
      {composer && composerAccount && (
        <LiveMailComposer
          key={JSON.stringify([composer.localDraftId ?? [composer.kind, composer.accountId, composer.thread, composer.sourceMessageId], composer.retryPayload?.requestKey])}
          account={composerAccount}
          accounts={accounts}
          composer={composer}
          trackingRequested={showTracking}
          replyMode={sendPreferences?.defaultReplyMode ?? 'reply'}
          defaultSendArchive={sendPreferences?.autoArchiveOnSend !== false}
          undoSendSeconds={sendPreferences?.undoSendSeconds ?? 5}
          onClose={closeComposer}
          draftMailbox={account.id}
          onPersistDraft={persistDraft}
          onDiscardDraft={removeLocalDraft}
          onCheckDraftRevision={checkProviderDraftBeforeSend}
          draftFeedback={draftFeedback}
          onScheduleSend={scheduleSend}
        />
      )}
    </WorkspaceSplit>
  );
}
