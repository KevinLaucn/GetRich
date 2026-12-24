import { useScrollTopFade } from '@/hooks/useScrollTopFade';
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import type { InfiniteData } from '@tanstack/react-query';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { notify } from '@/components/common/notifications';
import { Modal } from '@/components/common/Modal';
import { downloadAttachmentBlob } from '@/lib/local-attachment-store';
import { exportUnboundMailDraft } from './local-mail-draft-recovery';
import { QuickTaskDialog, type QuickTaskDraft } from '@/components/common/QuickTaskDialog';
import { batchLookupTaskLinks, createTaskWithFeedback } from '@/services/tasks';
import {
  EmptyTrayIllustration,
  ListEmpty,
  VirtualList,
} from '@/components/list';
import { useListScrollRestoration, useListVirtualizer } from '@/hooks/list';
import {
  LIST_DEFAULTS,
  shouldAutoFillContainer,
  shouldAutoPrefetch,
  type VirtualListRow,
} from '@/lib/list';
import { desktopPlatform, isDesktopRuntime } from '@/lib/platform';
import {
  appQueryClient,
  cachePolicies,
  getActiveCacheScopeKey,
  getCacheSessionGeneration,
  getMemoryCacheScope,
  subscribeCacheScope,
  getUiViewState,
  invalidateMailAfterSend,
  queryKeys,
  readPersistentIdbEntry,
  showPagedMailSnapshot,
  removePersistentIdbEntries,
  removePersistentIdbEntry,
  setUiViewState,
  syncMailThreadUnreadCache,
  writePersistentIdbEntry,
} from '@/lib/query-client';
import { readMailSentReceipts, recordMailSentReceipt, removeMailSentReceipts, updateMailSentReceiptThread } from '@/lib/mail-receipt-journal';
import { ariaShortcut, mailListBindings, mailNavigationBindings } from '@/lib/shortcuts/bindings';
import { listenForShortcuts, matchShortcut } from '@/lib/shortcuts/events';
import { hasOpenKeyboardLayer } from '@/lib/focus/modalTabEntry';
import { MailBulkToolbar } from './MailBulkToolbar';
import type { MailBatchAction } from './mail-action-state';
import { useMailNavigationKeys } from './useMailNavigationKeys';
import { useLiveMailTotal, useLiveUnreadCount } from './useLiveMailCount';
import {
  useMailSendQueue,
  useMailSyncStatus,
  useWatchMailSyncAccounts,
} from './MailSyncProvider';
import { createMailConfirmation, isRejectedMailAdmission, type MailConfirmationReason } from './mail-send-confirmation';
import { mailSendPresentation } from './mail-send-failures';
import { isSyncInProgress, lastSyncTimestamp, syncFreshnessAdvanced, type NormalizedMailSyncStatus } from './mail-sync-status';
import { refreshCommittedMailReader } from './mail-committed-reader';
import { MailSyncStatus } from './MailSyncStatus';
import { invalidateOutboxHistory, MailOutboxHistory, useMailOutboxHistory } from './MailOutboxHistory';
import {
  projectMailSendFailures,
  projectOptimisticSentAttempts,
  reconcileOptimisticReplies,
  optimisticMailInlineImages,
  type MailSendHistoryEntry,
  type OptimisticMailReplyStatus,
  type OptimisticReplyItem,
  type OptimisticSentAttempt,
} from './mail-send-failures';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import {
  WorkspaceListHeader,
  WorkspaceSplit,
  WorkspaceSplitMain,
  WorkspaceSplitSidebar,
} from '@/components/common/WorkspaceSplit';
import { DateGroupHeader } from '@/components/common/datetime';
import { resolveEffectiveTimeZone, useDateTimeState } from '@/lib/datetime';
import { Button } from '@/components/ui/button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from '@/components/ui/empty';
import { Skeleton } from '@/components/ui/skeleton';
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert';
import {
  archiveMailThread,
  canUseMailEndpoint,
  readMailAccounts,
  readMailInbox,
  readMailThread,
  resolveMailThreadRoute,
  readMailInlineImage,
  readMailAttachment,
  mailPdfPreviewHref,
  readMailPdfPreview,
  cancelMailSend,
  mergeMailConversations,
  readMailConversationMeta,
  readMailRawMessage,
  readMailSendStatus,
  releaseMailSend,
  renameMailConversation,
  sendMailMessage,
  spamMailThread,
  splitMailConversation,
  trashMailThread,
  unlinkMailThread,
  updateMailUnread,
} from '@/services/integrations/mail';
import { navigateTo, subscribeToPath } from '@/lib/browser-navigation';
import { isMailThreadId, workspaceSettingsPath } from '@/config/page-paths';
import {
  defaultMailFolder,
  isClassifiedMailFolder,
  isInboxMailFolder,
  supportsInboxClassification,
  enterMailThread,
  mailFolderRoutes,
  mailLocation,
  openMailWindow,
  readMailFolderFromUrl,
  readMailThreadRoute,
  writeMailFolderToUrl,
} from './mail-location';
import { defaultMailView } from '@/config/mail-views';
import { MailSidebar } from './MailSidebar';
import {
  MailThreadDraftCards,
  MailThreadReader,
  useMailReadingScrollAnchor,
  type MailThreadReaderMessage,
} from './MailThreadReader';
import { isMailHeaderVisible } from './mail-visible-read';
import { useMailSource } from './use-mail-source';
import { useOptimisticMailStar, type OptimisticMailStarEntry } from './useOptimisticMailStar';
import { projectMailStarRows } from './mail-star-projection';
import { resolveMailBlockSender, type ResolvedBlockSender } from './mail-block-sender';
import { MailDetailActions, MailThreadHeader } from './MailDetailActions';
import { MailConversationPopover } from './MailConversationPopover';
import { MailConversationMergeDialog } from './MailConversationMergeDialog';
import { MailReaderDocument } from './MailReaderDocument';
import { queueMailInlineImage } from './mail-preview-queue';
import { MailFiles } from './MailMessageMeta';
import {
  LiveMailComposer,
  type LiveMailComposerSpec,
  type MailDraftSendSource,
} from './LiveMailComposer';
import { MailListRow } from './MailListRow';
import { mailListCorrespondent } from './mail-list-correspondent';
import { mailRecipients, recipientIdentity } from './mail-recipients';
import { liveMailConversationTitle } from './mail-threads';
import { dateGroup, dayKey, mailClock } from './mail-time';
import {
  useLiveMailPage,
  type FetchLiveMailPage,
  type LiveMailPageResponse,
} from './useLiveMailPage';
import {
  hydrateThreadFromIdb,
  mailBodyQuery,
  mailMessageBodyRevision,
  mailThreadQuery,
  previousThreadReaderPages,
  previousMailReaderBody,
  transientMailReadError,
  mailThreadRevision,
  prefetchThreadMessageBodies,
  type MailThreadRevision,
} from './mail-read-queries';
import {
  acknowledgeVisibleMessage,
  canClearThreadUnread,
  canRearmReadAck,
  isTransientReadAckFailure,
  readAckRetryCooldownMs,
} from './mail-read-state';
import {
  beginMailReadProjection,
  clearMailReadProjection,
  getMailReadProjection,
  mailReadObservations,
  mailReadSummary,
  subscribeMailReadProjection,
  updateMailReadProof,
} from './mail-read-projection';
import { useLiveContactPictures } from './useLiveContactPictures';
import { useLiveMailboxPictures } from './useLiveMailboxPictures';
import type { BaseThread, BlockedSender, MailAttachmentMeta, MailMessageDetail, MailSendRequest, MailThread, Mailbox } from '@/services/http-client';
import {
  draftIndexMatches,
  filterFormalMailDrafts,
  previewMailDraftIndex,
  localMailDraftStore,
  listUnboundMailDrafts,
  canRecoverUnboundMailDrafts,
  projectThreadDrafts,
  projectThreadDraftSummaries,
  type MailDraftIndexRow,
  type StoredMailDraft,
  type UnboundMailDraft,
} from './local-mail-drafts';
import {
  useCachedMailAccounts,
  type MailPreferences,
  type MailPreferencesPatch,
} from './useAccountMailPreferences';
import type { MailComposeDraft } from './MailComposeForm';
import './mail-workspace.css';

type LiveThreadItem = MailThread;
type LiveMessageDetail = MailMessageDetail;
type LiveMailbox = Mailbox;
type BlockedSenderEntry = BlockedSender;

type OptimisticMailReply = OptimisticReplyItem<LiveMessageDetail>;
type LocalSentAttempt = OptimisticSentAttempt & { recoveryDraft?: LiveMailComposerSpec };

function pendingSentAttempt(payload: MailSendRequest, accountId: string): LocalSentAttempt {
  return {
    requestKey: payload.requestKey,
    accountId,
    timestamp: Math.floor(Date.now() / 1000),
    subject: payload.subject || '（无主题）',
    recipient: (payload.to ?? []).map(({ name, email }) => name || email).filter(Boolean).join('、'),
    snippet: optimisticReplySnippet(payload.body ?? ''),
    status: 'sending',
  };
}

function optimisticReplySnippet(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
}

export interface MailContactSelection {
  id: string;
  from: string;
  email: string;
  name: string;
  live: boolean;
  externalContacts?: Array<{ name: string; email: string }>;
}

export interface LiveMailSendPreferences {
  defaultSendAccount?: string;
  defaultReplyMode?: 'reply' | 'replyAll';
  undoSendSeconds?: number;
  autoArchiveOnSend?: boolean;
}

export interface LiveMailWorkspaceProps {
  accountEmail: string;
  onContactChange?: (contact: MailContactSelection | null) => void;
  renderEmpty?: (message: string) => ReactNode;
  view?: string;
  selectView?: (view: string) => void;
  showUnreadCount?: boolean;
  remoteImages?: boolean | 'manual' | 'always' | 'never';
  blockTrackers?: boolean;
  showTracking?: boolean;
  sendPreferences?: LiveMailSendPreferences;
  blockedSenders?: BlockedSenderEntry[];
  onUpdateBlockedSenders?: (next: BlockedSenderEntry[]) => Promise<boolean>;
}

const liveViews = new Map<string, string>(
  mailFolderRoutes
    .filter((entry): entry is [string, string, string] => Boolean(entry[1]))
    .map(([name, view]) => [name, view]),
);

const dateFields = (timestamp?: number | null): { date?: string; clock?: string } => {
  if (!timestamp) return {};
  const instant = new Date(timestamp * 1000);
  return { date: dayKey(instant), clock: mailClock(instant) };
};

const subject = (item: { subject?: string | null }): string => item.subject || '（无主题）';
const display = ({ name, email }: { name?: string | null; email?: string | null }): string =>
  name || email || '';
const addressList = (items: Array<{ name?: string | null; email?: string | null }>): string =>
  items
    .map(({ name, email }) => (name && email ? `${name} <${email}>` : name || email || ''))
    .join('，');

function getErrorInfo(err: unknown): { message: string; retryAfter?: number; code?: string } {
  if (typeof err === 'object' && err !== null) {
    const obj = err as { message?: unknown; retryAfter?: unknown; code?: unknown };
    return {
      message: typeof obj.message === 'string' && obj.message ? obj.message : '请求失败，请稍后重试。',
      retryAfter: typeof obj.retryAfter === 'number' ? obj.retryAfter : undefined,
      code: typeof obj.code === 'string' ? obj.code : undefined,
    };
  }
  return { message: '请求失败，请稍后重试。' };
}

const folderEmptyCopy: Record<string, { title: string; description: string }> = {
  所有邮件: { title: '收件箱暂无邮件', description: '' },
  重要: { title: '暂无重要邮件', description: '' },
  其他: { title: '暂无其他邮件', description: '' },
  收藏: { title: '暂无收藏邮件', description: '标记星标或收藏的重要邮件将显示在此处。' },
  草稿: {
    title: '暂无草稿',
    description: '尚未发送的本机草稿与邮箱草稿会显示在这里。',
  },
  已发送: { title: '暂无已发送邮件', description: '您通过此工作台发送的邮件将显示在此处。' },
  定时发送: { title: '暂无定时邮件', description: '您预约稍后发送的邮件将显示在此处。' },
  提醒: { title: '暂无提醒邮件', description: '设置的待提醒跟进邮件将显示在此处。' },
  垃圾邮件: {
    title: '暂无垃圾邮件',
    description: '已连接收件箱中标记为垃圾或广告的邮件将显示在此处。',
  },
  废纸篓: { title: '废纸篓为空', description: '已删除的邮件将暂存在此处。' },
};

function MailState({
  title,
  description,
  media,
  action,
  centered = false,
  isSearchResult = false,
}: {
  title: string;
  description?: string;
  media?: ReactNode;
  action?: ReactNode;
  centered?: boolean;
  isSearchResult?: boolean;
}) {
  return (
    <ListEmpty
      title={title}
      description={description}
      media={media}
      centered={centered}
      isSearchResult={isSearchResult}
      action={action}
    />
  );
}

function MailLoading({ fillList = false, grouped = false }: { fillList?: boolean; grouped?: boolean }) {
  return (
    <div
      aria-busy="true"
      aria-label={fillList ? '正在读取邮件列表' : '正在读取邮件'}
    >
      {grouped && (
        <WorkspaceListHeader aria-hidden="true">
          <Skeleton aria-hidden="true" className="h-3 w-10 rounded-full motion-reduce:animate-none" />
        </WorkspaceListHeader>
      )}
      <div className={fillList ? 'mx-list-loading-rows' : 'grid gap-2'} aria-hidden="true">
        {Array.from({ length: fillList ? 8 : 4 }, (_, index) =>
          fillList ? (
            <div key={index} className="mx-list-loading-row">
              <Skeleton className="size-4 motion-reduce:animate-none" />
              <Skeleton className="mx-list-loading-line rounded-full motion-reduce:animate-none" />
            </div>
          ) : (
            <Skeleton key={index} className="h-9 w-full motion-reduce:animate-none" />
          ),
        )}
      </div>
    </div>
  );
}

function MailReadError({ error, retry }: { error: unknown; retry: () => void }) {
  const info = getErrorInfo(error);
  const [wait, setWait] = useState(false);
  useEffect(() => {
    if (!info.retryAfter) {
      setWait(false);
      return;
    }
    setWait(true);
    const timer = setTimeout(() => setWait(false), info.retryAfter * 1000);
    return () => clearTimeout(timer);
  }, [info.retryAfter]);
  return (
    <Alert variant="warning" className="mb-3">
      <AlertTitle>未能读取邮件</AlertTitle>
      <AlertDescription>
        <p>{info.message}</p>
        <Button type="button" size="sm" variant="outline" disabled={wait} onClick={retry}>
          重试
        </Button>
      </AlertDescription>
    </Alert>
  );
}

interface LiveReaderMessageExtra extends MailThreadReaderMessage {
  sent?: boolean | null;
  bodyMissing?: boolean;
  bodyRevision?: string | null;
  inlineIds?: string[];
  attachments?: MailAttachmentMeta[];
  originalThreadId?: string | null;
  conversationId?: string | null;
  localInlineImages?: Record<string, string>;
}

function LiveProviderBody({
  scope,
  account,
  thread,
  message,
  remoteImages,
  blockTrackers,
  translationText,
  active,
}: {
  scope: string;
  account: string;
  thread: string;
  message: LiveReaderMessageExtra;
  remoteImages?: boolean | 'manual' | 'always' | 'never';
  blockTrackers?: boolean;
  translationText?: string | null;
  active: boolean;
}) {
  const isOptimistic = message.id.startsWith('optimistic:');
  const bodyOptions = mailBodyQuery(scope, account, thread, message.id, message.bodyRevision ?? null);
  const bodyQuery = useQuery({
    ...bodyOptions,
    enabled: active && !isOptimistic && message.bodyMissing === true,
  });
  const bodyFallback = !bodyQuery.data && transientMailReadError(bodyQuery.error) &&
    (bodyQuery.isPending || bodyQuery.isError) ? previousMailReaderBody(bodyOptions.queryKey) : undefined;
  const loaded = !isOptimistic && message.bodyMissing ? bodyQuery.data ?? bodyFallback : undefined;
  const [inline, setInline] = useState<Record<string, string | null>>({});
  const resolvedInline = useRef<Record<string, string | null>>({});
  const inlineBytes = useRef(0);
  const inlineJobs = useRef(new Map<string, AbortController>());
  const [inlineDemand, setInlineDemand] = useState<readonly string[]>([]);
  const updateInlineDemand = useCallback((ids: readonly string[]) => {
    setInlineDemand((previous) => previous.length === ids.length && previous.every((id, i) => id === ids[i])
      ? previous : ids);
  }, []);
  const html = loaded?.body ?? message.html ?? '';
  const readerInline = useMemo(() => {
    if (!message.localInlineImages) return inline;
    return { ...message.localInlineImages, ...Object.fromEntries(
      Object.entries(inline).filter(([cid, data]) => data !== null || !message.localInlineImages?.[cid]),
    ) };
  }, [inline, message.localInlineImages]);
  const mediaEnabled = active;
  useEffect(() => () => {
    for (const job of inlineJobs.current.values()) job.abort();
    inlineJobs.current.clear();
  }, []);
  useEffect(() => {
    const desired = new Set(mediaEnabled ? inlineDemand : []);
    for (const [cid, job] of inlineJobs.current) {
      if (desired.has(cid)) continue;
      job.abort();
      inlineJobs.current.delete(cid);
    }
    for (const cid of desired) {
      if (inlineJobs.current.has(cid) || Object.hasOwn(resolvedInline.current, cid)) continue;
      const job = new AbortController();
      inlineJobs.current.set(cid, job);
      const save = (url: string | null) => {
        if (job.signal.aborted || inlineJobs.current.get(cid) !== job) return;
        // The aggregate data-URI budget applies when matching results arrive.
        const bounded = url && inlineBytes.current + url.length <= 12 * 1024 * 1024 ? url : null;
        inlineBytes.current += bounded?.length ?? 0;
        resolvedInline.current = { ...resolvedInline.current, [cid]: bounded };
        setInline(resolvedInline.current);
      };
      void queueMailInlineImage(job.signal, async () => {
        if (inlineBytes.current >= 12 * 1024 * 1024) return null;
        const result = await readMailInlineImage(account, thread, message.id, cid, job.signal) as { url?: unknown };
        return typeof result.url === 'string' ? result.url : null;
      }).then(save, () => save(null)).finally(() => {
        if (inlineJobs.current.get(cid) === job) inlineJobs.current.delete(cid);
      });
    }
  }, [account, thread, message.id, inlineDemand, mediaEnabled]);

  const attachments = (
    <MailFiles
      readOnly
      automaticPreviews={mediaEnabled && (!message.bodyMissing || Boolean(loaded && !loaded.bodyMissing))}
      files={loaded?.files ?? message.files}
      providerAttachments={loaded?.attachments ?? message.attachments}
      loadAttachment={(id, signal, maxBytes) => readMailAttachment(account, thread, message.id, id, signal, maxBytes)}
      pdfPreviewHref={isDesktopRuntime() ? undefined : (id) => mailPdfPreviewHref(account, thread, message.id, id)}
      loadPdfPreview={isDesktopRuntime() ? (id, signal) => readMailPdfPreview(account, thread, message.id, id, signal) : undefined}
    />
  );
  let body;
  if (message.bodyMissing && bodyQuery.isError &&
      (!loaded || !transientMailReadError(bodyQuery.error))) {
    body = <MailReadError error={bodyQuery.error} retry={() => void bodyQuery.refetch()} />;
  } else if (message.bodyMissing && !loaded) {
    body = <MailLoading />;
  } else if (loaded?.bodyMissing) {
    body = (
      <MailState
        title="此邮件正文暂不可用"
        description="该邮件的正文尚未缓存到本地，请联网后重试。"
        action={<Button type="button" variant="outline" onClick={() => void bodyQuery.refetch()}>重试</Button>}
      />
    );
  } else {
    body = (
      <>
      {bodyFallback && bodyQuery.isError && <MailReadError error={bodyQuery.error} retry={() => void bodyQuery.refetch()} />}
      <MailReaderDocument
        body={html}
        inlineImages={readerInline}
        snippet={loaded?.snippet || message.body}
        truncated={loaded?.truncated ?? message.truncated}
        remoteImages={remoteImages}
        sent={(loaded?.sent ?? message.sent) === true}
        inlineIds={loaded?.inlineIds ?? message.inlineIds}
        mediaEnabled={mediaEnabled}
        onInlineDemand={isOptimistic ? undefined : updateInlineDemand}
        blockTrackers={blockTrackers}
        translatedText={translationText}
      />
      </>
    );
  }
  return <>{body}{attachments}</>;
}

async function readLatestMailSource(account: string, threadId: string, signal: AbortSignal) {
  const page = await readMailThread(account, threadId, null, signal);
  const selected = page.messages.reduce<LiveMessageDetail | null>(
    (newest, candidate) =>
      !newest || (candidate.timestamp ?? 0) > (newest.timestamp ?? 0) ? candidate : newest,
    null,
  );
  if (!selected?.id) throw new Error('没有可读取原文的邮件。');
  return readMailRawMessage(account, threadId, selected.id, signal);
}

type OpenedThread = BaseThread & MailThreadRevision & {
  account?: string;
};

interface LiveThreadProps {
  account: string;
  address: string;
  aliases?: string[];
  thread: OpenedThread;
  folder: string;
  onContactChange?: (contact: MailContactSelection | null) => void;
  canWrite: boolean;
  setUnread: (thread: BaseThread, unread: boolean) => Promise<boolean>;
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
  threadDrafts?: readonly MailDraftIndexRow[];
  isReplying?: boolean;
  onResumeDraft?: (draft: MailDraftIndexRow) => void;
  onDeleteDraft?: (draft: MailDraftIndexRow) => void;
}

function LiveThread({
  account,
  address,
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
  threadDrafts = [],
  isReplying = false,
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
      appQueryClient.invalidateQueries({ queryKey: queryKeys.mail.lists(account) }),
      appQueryClient.invalidateQueries({ queryKey: queryKeys.mail.threads(account) }),
      appQueryClient.invalidateQueries({
        queryKey: queryKeys.mail.conversationMeta(account, thread.id),
      }),
    ]);
  }, [account, thread.id]);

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
  const { status: syncStatus } = useMailSyncStatus(account);
  const readerScope = JSON.stringify([scope, account, effectiveThreadTarget, effectiveScopeMode]);
  const latestReaderSync = useRef(syncStatus);
  latestReaderSync.current = syncStatus;
  const readerDataMarker = syncStatus?.enabled
    ? JSON.stringify([syncStatus.dataRevision ?? syncStatus.processedHistoryId ?? lastSyncTimestamp(syncStatus),
      syncStatus.dataRevision === null ? syncStatus.unresolvedBadMessages : null,
      syncStatus.dataRevision === null ? syncStatus.lastCompletedAt : null])
    : '';
  const previousSync = useRef<{ scope: string; status?: NormalizedMailSyncStatus }>({ scope: '' });
  useEffect(() => {
    const syncStatus = latestReaderSync.current;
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
  }, [readerScope, scope, readerDataMarker, activeThreadQuery.queryKey]);
  useEffect(() => {
    if (!page.refreshing) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void page.refresh();
    }, 1800);
    return () => clearInterval(timer);
  }, [page.refreshing, page.refresh]);

  const [replyReceipts, setReplyReceipts] = useState<Record<string, string>>({});
  const { visibleOptimistic, matchedRequestKeys, matchedReplies } = useMemo(
    () => reconcileOptimisticReplies(page.entries, optimisticReplies.map((item) =>
      item.jobId && replyReceipts[item.jobId]
        ? { ...item, matchedMessageId: replyReceipts[item.jobId] }
        : item,
    )),
    [page.entries, optimisticReplies, replyReceipts],
  );
  const acceptedReplyJobs = JSON.stringify(visibleOptimistic.flatMap(({ status, jobId }) =>
    status === 'sent_syncing' && jobId ? [jobId] : [],
  ));
  const refreshReplyHead = useRef(page.refreshHead);
  refreshReplyHead.current = page.refreshHead;
  useEffect(() => {
    const jobs = JSON.parse(acceptedReplyJobs) as string[];
    if (!jobs.length) return;
    const controller = new AbortController();
    const generation = getCacheSessionGeneration();
    let timer: number | undefined;
    let attempts = 0;
    let checking = false;
    const active = () => !controller.signal.aborted && generation === getCacheSessionGeneration();
    const visible = () => document.visibilityState === 'visible' && navigator.onLine;
    const schedule = () => {
      if (!active() || !visible() || checking || timer !== undefined || attempts >= 16) return;
      // Fast while the just-accepted reply is likely to sync, then back off.
      const delay = Math.min(900 * 2 ** Math.min(attempts, 5), 20_000);
      timer = window.setTimeout(() => { timer = undefined; void check(); }, delay);
    };
    async function check() {
      if (!active() || !visible()) return;
      checking = true;
      attempts++;
      try {
        const receipts = await Promise.all(jobs.map(async (jobId) => {
          const status = await readMailSendStatus(jobId, controller.signal).catch(() => null);
          return status?.state === 'sent' && status.messageId
            ? [jobId, status.messageId] as const
            : null;
        }));
        if (!active()) return;
        setReplyReceipts((current) => {
          const changed = receipts.filter((receipt) => receipt && current[receipt[0]] !== receipt[1]);
          return changed.length
            ? { ...current, ...Object.fromEntries(changed.filter((receipt) => receipt !== null)) }
            : current;
        });
        await refreshReplyHead.current({ reportError: false });
      } finally {
        checking = false;
        schedule();
      }
    }
    const resume = () => {
      if (!visible()) return;
      if (attempts >= 16) attempts = 0;
      schedule();
    };
    schedule();
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
    };
  }, [acceptedReplyJobs, scope, account, effectiveThreadTarget]);
  const [settledInline, setSettledInline] = useState<{
    scope: string;
    images: Record<string, Record<string, string>>;
  }>();
  const readerKey = JSON.stringify([scope, account, thread.id]);
  const currentInline = new Map<string, Record<string, string>>();
  for (const item of visibleOptimistic) {
    if (item.inlineImages) currentInline.set(item.message.id, item.inlineImages);
  }
  for (const { id, reply } of matchedReplies) {
    if (reply.inlineImages) currentInline.set(id, reply.inlineImages);
  }
  useEffect(() => {
    if (!matchedRequestKeys.length || !onClearOptimisticReply) return;
    // Carry the preview across the atomic row replacement, never into
    // the message query or its persisted snapshot. Bound the memory bridge.
    const images = matchedReplies.flatMap(({ id, reply }) => reply.inlineImages ? [[id, reply.inlineImages] as const] : []);
    if (images.length) setSettledInline((current) => ({
      scope: readerKey,
      images: Object.fromEntries([
        ...Object.entries(current?.scope === readerKey ? current.images : {}),
        ...images,
      ].slice(-4)),
    }));
    for (const key of matchedRequestKeys) {
      onClearOptimisticReply(key);
    }
  }, [matchedRequestKeys, matchedReplies, onClearOptimisticReply, readerKey]);
  const optimisticStatusById = useMemo(
    () => new Map(visibleOptimistic.map((item) => [item.message.id, item.status])),
    [visibleOptimistic],
  );
  const rawMessages = useMemo(
    () =>
      [...page.entries, ...visibleOptimistic.map((item) => item.message)].sort(
        (a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0),
      ),
    [page.entries, visibleOptimistic],
  );
  const readProjection = useSyncExternalStore(subscribeMailReadProjection, getMailReadProjection);
  const readObservations = mailReadObservations(readProjection, scope, account, thread.id);
  const messages = useMemo(() => rawMessages.map((message) =>
    message.unread && readObservations?.has(message.id) ? { ...message, unread: false } : message,
  ), [rawMessages, readObservations]);
  const latest = useMemo(
    () => [...messages].reverse().find((item) => !item.id.startsWith('optimistic:')),
    [messages],
  );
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
  const isDiskSnapshot =
    Boolean(previousPages) || (page.pages === 1 &&
    (appQueryClient.getQueryData<{ pages?: Array<{ isDiskSnapshot?: boolean }> }>(
      activeThreadQuery.queryKey,
    )?.pages?.[0]?.isDiskSnapshot === true));
  const readRoot = useRef<HTMLElement>(null);
  const readRequests = useRef(new Set<string>());
  const readRetryAfter = useRef(new Map<string, number>());
  const readQueue = useRef<Promise<unknown>>(Promise.resolve());
  const preserveManualUnread = useRef(false);
  const readUpdateEntry = useRef(page.updateEntry);
  readUpdateEntry.current = page.updateEntry;
  const readBlocked = Boolean(page.error);
  const ownAddresses = new Set([address, ...(aliases ?? [])].map((item) => item.trim().toLowerCase()).filter(Boolean));
  const candidates = new Map(rawMessages
    .filter((message) => message.unread === true && message.sent !== true &&
      message.from.some(({ email }) => Boolean(email.trim())) &&
      !message.from.some(({ email }) => ownAddresses.has(email.trim().toLowerCase())))
    .map((message) => [message.id, message.originalThreadId ?? thread.id]));
  const candidateRevision = JSON.stringify([...candidates]);
  const completeReadState = page.pages > 0 && !page.cursor && !page.error &&
    activeOriginalThreadId === null && !isDiskSnapshot && page.source !== 'sqlite';
  const currentReadState = useRef({ account, canWrite, scope, messages: rawMessages, completeReadState });
  currentReadState.current = { account, canWrite, scope, messages: rawMessages, completeReadState };
  useEffect(() => {
    if (!readObservations?.size) return;
    if (!completeReadState) {
      updateMailReadProof(scope, account, thread.id);
      return;
    }
    const unread = rawMessages.filter((message) => !message.id.startsWith('optimistic:') && message.unread !== false);
    if (unread.length) {
      updateMailReadProof(scope, account, thread.id,
        unread.every((message) => message.unread === true && readObservations.has(message.id))
          ? { revision, ids: unread.map(({ id }) => id) } : undefined);
    }
  }, [account, completeReadState, rawMessages, readObservations, revision, scope, thread.id]);
  const effectiveUnread = messages.some((message) => message.unread === true) ||
    ((!messages.length || !!page.cursor || !!page.error || activeOriginalThreadId !== null ||
      messages.some((message) => message.unread == null)) && thread.unread);

  async function toggleThreadUnread() {
    const desired = !effectiveUnread;
    // Serialize an explicit action after any in-flight view acknowledgment:
    // a late automatic request must not undo a manual mark-unread.
    preserveManualUnread.current = true;
    clearMailReadProjection(scope, account, thread.id);
    for (const message of messages) {
      page.updateEntry(message.id, (item) => ({ ...item, unread: desired }));
    }
    const previous = readQueue.current;
    const action = previous.then(() =>
      getMemoryCacheScope() === scope
        ? setUnread({ ...thread, unread: effectiveUnread }, desired)
        : false,
    );
    readQueue.current = action;
    if (!(await action) && getMemoryCacheScope() === scope) {
      for (const message of messages) {
        page.updateEntry(message.id, (item) => ({ ...item, unread: message.unread }));
      }
    }
  }

  useEffect(() => {
    const root = readRoot.current;
    const viewport = root?.closest('.workspace-split-scroll');
    if (!root || !viewport || !canWrite || readBlocked || preserveManualUnread.current || isDiskSnapshot) return;
    // Scroll-driven rerenders can recreate arrays and callbacks. Observe the
    // same headers until the actual unread candidates (identity + source) change.
    const candidates = new Map<string, string>(JSON.parse(candidateRevision));
    if (!candidates.size) return;

    const selector = '.mx-thread-header[data-workspace-row]';
    let headers: HTMLElement[] = [];
    const intersecting = new Set<HTMLElement>();
    let frame = 0;
    let retryTrigger: string | undefined;
    let refreshGeometry = false;
    const handleVisibility = (event?: Event, forceRefresh = false) => {
      if (event?.type === 'online' || (event && retryTrigger !== 'online')) retryTrigger = event.type;
      // Intersections can be temporarily stale on tab restore or a reader
      // reflow. Non-scroll events may recheck once, not every scroll frame.
      refreshGeometry ||= forceRefresh || Boolean(event && event.type !== 'scroll');
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const trigger = retryTrigger;
        retryTrigger = undefined;
        const recheck = refreshGeometry;
        refreshGeometry = false;
        if (navigator.onLine === false) return;
        const visibleCandidates = observer && !recheck ? intersecting : headers;
        if (observer && !recheck && !intersecting.size) return;
        const viewportRect = viewport.getBoundingClientRect();
        for (const header of visibleCandidates) {
          const id = header.dataset.workspaceRow;
          const target = id ? candidates.get(id) : undefined;
          if (!id || !target || preserveManualUnread.current || readRequests.current.has(id) ||
              !canRearmReadAck(readRetryAfter.current.get(id), trigger) ||
              !isMailHeaderVisible(header, viewport, viewportRect)) continue;
          const attempt = beginMailReadProjection(scope, account, thread.id, id);
          if (!attempt) continue;
          const { settle, isActive } = attempt;
          readRequests.current.add(id);
          readQueue.current = readQueue.current.then(async () => {
            const isCurrent = () => {
              const current = currentReadState.current;
              return isActive() && header.isConnected && !preserveManualUnread.current && current.canWrite &&
                getMemoryCacheScope() === scope && current.scope === scope && current.account === account &&
                navigator.onLine !== false && isMailHeaderVisible(header, viewport);
            };
            const confirm = () => {
              if (!settle('confirmed')) return;
              readRetryAfter.current.delete(id);
              if (getMemoryCacheScope() !== scope || preserveManualUnread.current) return;
              const current = currentReadState.current;
              readUpdateEntry.current(id, (item) => ({ ...item, unread: false }));
              void syncMailThreadUnreadCache({
                accountId: account,
                threadId: thread.id,
                unread: false,
                patchList: canClearThreadUnread(current.messages, id, current.completeReadState),
                cancelRefetch: false,
              });
            };
            try {
              const acknowledged = await acknowledgeVisibleMessage(
                () => updateMailUnread(account, target, false, id),
                isCurrent,
              );
              if (acknowledged) confirm();
              else {
                settle();
                readRequests.current.delete(id);
              }
            } catch (error) {
              const code = getErrorInfo(error).code;
              if (code === 'mail_mutation_pending' || code === 'mail_mutation_partial') {
                settle('unknown');
                if (getMemoryCacheScope() === scope) {
                  void appQueryClient.invalidateQueries({ queryKey: queryKeys.mail.lists(account), refetchType: 'none' });
                  if (code === 'mail_mutation_partial') void page.refresh();
                }
                return;
              }
              let outcome: boolean | undefined;
              if (isTransientReadAckFailure(error)) {
                // A lost response is not proof that the mail provider rejected the change.
                // Consult the server archive without issuing another mutation.
                for (const delay of [800, 2_500]) {
                  await new Promise((resolve) => setTimeout(resolve, delay));
                  if (getMemoryCacheScope() !== scope || preserveManualUnread.current) break;
                  try {
                    const result = await readMailThread(
                      account, target, null, AbortSignal.timeout(5_000), true, 'original_thread',
                    );
                    outcome = result.messages.find((message) => message.id === id)?.unread ?? undefined;
                    if (outcome === false) break;
                  } catch {
                    outcome = undefined;
                  }
                }
                if (outcome === false) {
                  confirm();
                  return;
                }
                readRequests.current.delete(id);
                readRetryAfter.current.set(id, Date.now() + readAckRetryCooldownMs);
              } else {
                outcome = true;
              }
              settle(outcome === true ? undefined : 'unknown');
              if (header.isConnected && getMemoryCacheScope() === scope && !preserveManualUnread.current) {
                notify.error({
                  id: `mail-read:${account}:${id}`,
                  title: outcome === true
                    ? `未能标记为已读：${getErrorInfo(error).message}`
                    : '已读状态待确认，稍后将以服务器状态为准。',
                });
              }
            }
          });
        }
      });
    };

    const observer = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((entries) => {
        for (const entry of entries) {
          const header = entry.target as HTMLElement;
          if (entry.isIntersecting && root.contains(header)) intersecting.add(header);
          else intersecting.delete(header);
        }
        handleVisibility();
      }, { root: viewport, threshold: [0, 0.25, 1] })
      : null;
    const observeHeaders = () => {
      observer?.disconnect();
      intersecting.clear();
      headers = Array.from(root.querySelectorAll<HTMLElement>(selector))
        .filter((header) => candidates.has(header.dataset.workspaceRow ?? ''));
      for (const header of headers) observer?.observe(header);
      handleVisibility(undefined, true);
    };
    // Collapsed historical groups can mount their headers after the query settles.
    const changes = new MutationObserver((records) => {
      if (records.some(({ addedNodes, removedNodes }) =>
        [...addedNodes, ...removedNodes].some((node) =>
          node instanceof Element && (node.matches(selector) || node.querySelector(selector)),
        ),
      )) observeHeaders();
    });
    changes.observe(root, { childList: true, subtree: true });
    observeHeaders();
    viewport.addEventListener('scroll', handleVisibility, { passive: true });
    window.addEventListener('resize', handleVisibility);
    window.addEventListener('focus', handleVisibility);
    window.addEventListener('online', handleVisibility);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      changes.disconnect();
      observer?.disconnect();
      cancelAnimationFrame(frame);
      viewport.removeEventListener('scroll', handleVisibility);
      window.removeEventListener('resize', handleVisibility);
      window.removeEventListener('focus', handleVisibility);
      window.removeEventListener('online', handleVisibility);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [account, candidateRevision, canWrite, isDiskSnapshot, readBlocked, scope, thread.id]);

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
      sourcePreview: preview?.id === message.id && !preview.bodyMissing
        ? { ...preview, timestamp: preview.timestamp ?? null, replyTo: preview.replyTo ?? [] } : undefined,
    });
  }

  useEffect(() => {
    const isSelf = latest?.from.some(({ email }) => email.toLowerCase() === address.toLowerCase());
    const candidates = [
      ...(isSelf ? latest?.to ?? [] : latest?.from ?? []),
      ...(latest?.to ?? []),
      ...(latest?.cc ?? []),
    ];
    const seen = new Set<string>();
    const externalContacts: Array<{ name: string; email: string }> = [];
    for (const c of candidates) {
      const normalized = c.email?.trim().toLowerCase();
      if (!normalized || normalized === address.toLowerCase() || seen.has(normalized)) continue;
      seen.add(normalized);
      externalContacts.push({ name: display(c), email: c.email });
    }
    const person = externalContacts[0] ?? (isSelf ? latest?.to : latest?.from)?.[0];
    if (!person) return;
    onContactChange?.({
      id: thread.id,
      from: 'from' in person ? person.name : display(person),
      email: person.email,
      name: subject(thread),
      live: true,
      externalContacts,
    });
    return () => onContactChange?.(null);
  }, [address, latest, onContactChange, thread]);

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
            ? ['unread', 'trash', ...(onStar ? ['star'] : []), ...(onArchive ? ['archive'] : []), ...(latest ? ['reply', 'forward'] : [])]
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
          ...(canWrite ? ['unread', 'trash'] : []),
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
        canMoveBlockedThread={canWrite}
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
              translationText={translationText}
              active={active}
              remoteImages={remoteImages}
              blockTrackers={blockTrackers}
            />
          )}
          address={address}
          focusId={messages.at(-1)?.id}
          messages={messages.map((message) => {
            const firstEmail = message.from[0]?.email?.toLowerCase();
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
              optimisticStatus,
              bodyMissing: optimisticStatus ? false : message.bodyMissing,
              bodyRevision: mailMessageBodyRevision(revision, message),
              inlineIds: message.inlineIds,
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
          canReply={canWrite && Boolean(latest) && folder !== '草稿' && folder !== '废纸篓'}
          replying={isReplying}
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
        onSubmit={async (payload) => {
          await createTaskWithFeedback(payload);
        }}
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

async function readMailBlockSender(
  account: string,
  threadId: string,
  address: string,
  aliases: string[] | undefined,
  signal: AbortSignal,
): Promise<ResolvedBlockSender | null> {
  const { messages } = await readMailThread(account, threadId, null, signal);
  return resolveMailBlockSender(messages, address, aliases);
}

interface LiveInboxProps {
  account: string;
  address: string;
  aliases?: string[];
  folder: string;
  query: string;
  opened: OpenedThread | null;
  patchOpened: Dispatch<SetStateAction<OpenedThread | null>>;
  openThread: (thread: LiveThreadItem) => void;
  closeThread: () => void;
  onContactChange?: (contact: MailContactSelection | null) => void;
  refreshTotal: () => void;
  canWrite: boolean;
  pendingStars: readonly OptimisticMailStarEntry[];
  writeStar: ReturnType<typeof useOptimisticMailStar>['setStar'];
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
}

function LiveInbox({
  account,
  address,
  aliases,
  folder,
  query,
  opened,
  patchOpened,
  openThread,
  closeThread,
  onContactChange,
  refreshTotal,
  canWrite,
  pendingStars,
  writeStar,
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
}: LiveInboxProps) {
  const draftSummaries = useMemo(() => projectThreadDraftSummaries(formalDrafts), [formalDrafts]);
  const [notice, setNotice] = useState('');
  const [mutationError, setMutationError] = useState('');
  const updating = useRef(new Set<string>());
  const threadOpSeq = useRef(new Map<string, number>());
  const canBlockSender = typeof onUpdateBlockedSenders === 'function';
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [bulkMenuOpen, setBulkMenuOpen] = useState(false);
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
  const deferredQuery = useDeferredValue(query);
  const filterQuery = query.trim() ? deferredQuery.trim() : '';
  const scrollScope = `mail:${account}:${view}:${filterQuery}`;
  const inboxScope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const inboxQueryKey = useMemo(() => queryKeys.mail.inbox(account, view), [account, view]);
  useEffect(() => {
    if (!account || appQueryClient.getQueryData(inboxQueryKey) !== undefined) return;
    const expectedScope = inboxScope;
    const generation = getCacheSessionGeneration();
    void readPersistentIdbEntry<
      LiveMailPageResponse<LiveThreadItem, 'threads'> & { threads: LiveThreadItem[] }
    >('mailLists', `${account}:${view}`, Date.now(), generation).then((cached) => {
      if (!cached || getMemoryCacheScope() !== expectedScope) return;
      showPagedMailSnapshot(inboxQueryKey, cached.data, cached.updatedAt);
    });
  }, [inboxScope, account, view, inboxQueryKey]);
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
        )) as unknown as LiveMailPageResponse<LiveThreadItem, 'threads'> & {
          threads: LiveThreadItem[];
        };
        signal.throwIfAborted();
        if (getMemoryCacheScope() !== expectedScope) {
          throw new DOMException('Mail scope changed.', 'AbortError');
        }
        if (cursor === null) {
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
        if (cursor !== null && (error as { code?: string } | null)?.code === 'mail_cursor_expired') {
          void removePersistentIdbEntry('mailLists', `${account}:${view}`, expectedScopeKey);
        }
        throw error;
      }
    },
    [account, view],
  );
  const page = useLiveMailPage(inboxQueryKey, fetchPage, 'threads', {
    staleTime: cachePolicies.mailList.staleTime,
    gcTime: cachePolicies.mailList.gcTime,
    refreshHeadOnly: true,
  });
  const starOverrides = useMemo(() => new Map(pendingStars
    .filter((entry) => entry.account === account && entry.generation === getCacheSessionGeneration())
    .map((entry) => [entry.thread.id, entry])),
  [account, inboxScope, pendingStars]);
  const openedStar = opened ? starOverrides.get(opened.id) : undefined;
  const visibleOpenedStar = openedStar?.starred ??
    (opened ? page.entries.find((entry) => entry.id === opened.id)?.starred : undefined);
  const openThreadWithStar = opened && visibleOpenedStar !== undefined && visibleOpenedStar !== opened.starred
    ? { ...opened, starred: visibleOpenedStar } : opened;

  async function setStar(thread: BaseThread, starred: boolean, options?: { silent?: boolean }) {
    if (!canWrite || starOverrides.has(thread.id)) return false;
    setMutationError('');
    const row = page.entries.find((entry) => entry.id === thread.id) ??
      ('participants' in thread && 'hasAttachments' in thread && 'snippet' in thread
        ? thread as LiveThreadItem : undefined);
    // The authoritative Favorites view excludes Junk and Trash. Allow changing
    // their provider star, but don't insert their folder-specific row there.
    const favoritesRow = view === 'junk' || view === 'trash' ? undefined : row;
    const session = getCacheSessionGeneration();
    try {
      const confirmed = await writeStar(account, row ?? thread, starred, favoritesRow);
      if (session !== getCacheSessionGeneration()) return false;
      if (confirmed) patchOpened((current) => current?.id === thread.id && current.account === account
        ? { ...current, starred } : current);
      return confirmed;
    } catch (error: unknown) {
      if (session !== getCacheSessionGeneration()) return false;
      const message = getErrorInfo(error).message;
      setMutationError(message);
      if (!options?.silent) notify.error({ title: starred ? '收藏失败' : '取消收藏失败', description: message });
      return false;
    }
  }
  useEffect(() => {
    if (!account || view !== 'inbox' || page.fetching || !page.pages || page.error || opened) return;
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
  }, [account, inboxScope, opened, page.error, page.fetching, page.pages, view]);
  const classificationPending = classifiedFolder &&
    getErrorInfo(page.error).code === 'mail_inbox_classification_pending';
  const waitingForRows = classificationPending || syncInProgress;
  const autoFilledRef = useRef(0);
  useEffect(() => {
    autoFilledRef.current = 0;
  }, [scrollScope]);
  useEffect(() => {
    const el = navigation.list.current;
    if (!el || page.pending) return;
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
  }, [navigation.list, page.cursor, page.entries.length, page.error, page.load, page.pending]);
  useEffect(() => {
    if (!syncMarker) return;
    const scope = `${account}:${view}`;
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
    account, view, syncMarker, syncStatus, syncInProgress,
    page.pending, page.pages, page.refresh, refreshTotal,
  ]);
  function adjustSidebarUnreadOptimistically(
    deltas: { inbox?: number; junk?: number; trash?: number },
  ) {
    if (deltas.inbox) {
      const delta = deltas.inbox;
      appQueryClient.setQueryData<number | null>(
        queryKeys.mail.unreadCount(account),
        (current) => (typeof current === 'number' ? Math.max(0, current + delta) : current),
      );
    }
    if (deltas.junk || deltas.trash) {
      appQueryClient.setQueryData<{
        count: number | null;
        importantCount: number | null;
        junkUnreadCount: number | null;
        trashUnreadCount: number | null;
      } | null>(
        [...queryKeys.mail.totalCount(account), 'sidebar-v2'],
        (current) => {
          if (!current) return current;
          return {
            ...current,
            junkUnreadCount:
              deltas.junk && typeof current.junkUnreadCount === 'number'
                ? Math.max(0, current.junkUnreadCount + deltas.junk)
                : current.junkUnreadCount,
            trashUnreadCount:
              deltas.trash && typeof current.trashUnreadCount === 'number'
                ? Math.max(0, current.trashUnreadCount + deltas.trash)
                : current.trashUnreadCount,
          };
        },
      );
    }
  }

  function patchCachedListsOptimistically(
    thread: BaseThread,
    kind: 'trash' | 'restore' | 'spam' | 'archive',
  ) {
    const removeFromViews = new Set<string>(
      kind === 'archive'
        ? ['inbox']
        : kind === 'restore'
          ? ['trash']
          : ['inbox', 'all', 'sent', 'starred', 'archive'],
    );
    const addToView =
      kind === 'trash'
        ? 'trash'
        : kind === 'spam'
          ? 'junk'
          : null;
    const queries = appQueryClient.getQueriesData<InfiniteData<{ threads: LiveThreadItem[] }>>({
      queryKey: queryKeys.mail.lists(account),
    });
    for (const [key, data] of queries) {
      if (!data || !Array.isArray(key) || typeof key[3] !== 'string') continue;
      const targetView = key[3];
      if (targetView === view) continue;
      if (removeFromViews.has(targetView)) {
        appQueryClient.setQueryData<InfiniteData<{ threads: LiveThreadItem[] }>>(key, {
          ...data,
          pages: data.pages.map((p) => ({
            ...p,
            threads: p.threads.filter((item) => item.id !== thread.id),
          })),
        });
      } else if (addToView && targetView === addToView && data.pages.length > 0) {
        const exists = data.pages.some((p) => p.threads.some((item) => item.id === thread.id));
        if (!exists) {
          const entry = { ...(thread as LiveThreadItem), id: thread.id };
          appQueryClient.setQueryData<InfiniteData<{ threads: LiveThreadItem[] }>>(key, {
            ...data,
            pages: data.pages.map((p, idx) =>
              idx === 0 ? { ...p, threads: [entry, ...p.threads] } : p,
            ),
          });
        }
      }
    }
  }

  async function moveThread(
    thread: BaseThread,
    kind: 'trash' | 'restore' | 'spam' | 'archive',
    options?: { silent?: boolean },
  ): Promise<boolean> {
    if (!canWrite || updating.current.has(thread.id)) return false;
    updating.current.add(thread.id);
    const session = getCacheSessionGeneration();
    const sessionScope = getActiveCacheScopeKey();
    const sameSession = () => getCacheSessionGeneration() === session;
    const seq = (threadOpSeq.current.get(thread.id) ?? 0) + 1;
    threadOpSeq.current.set(thread.id, seq);
    const snapshotIndex = page.entries.findIndex((item) => item.id === thread.id);
    const snapshotItem = snapshotIndex >= 0 ? page.entries[snapshotIndex] : null;
    const wasOpened = opened?.id === thread.id;
    setMutationError('');
    // Cancel older reads before patching; TanStack cancellation otherwise
    // restores the pre-fetch snapshot over our new optimistic state.
    const cancelledReads = appQueryClient.cancelQueries({ queryKey: queryKeys.mail.lists(account) });
    // 只有非收件箱内执行归档时保留当前列表条目；删除、恢复、移入垃圾邮件及收件箱归档均立即从当前列表移除。
    const removeOptimistically = kind === 'archive' ? view === 'inbox' : true;
    if (removeOptimistically) page.updateEntry(thread.id, () => null);
    if (wasOpened) closeThread();
    patchCachedListsOptimistically(thread, kind);
    if (thread.unread) {
      if (kind === 'trash') {
        adjustSidebarUnreadOptimistically({
          inbox: view === 'inbox' ? -1 : 0,
          junk: folder === '垃圾邮件' ? -1 : 0,
          trash: 1,
        });
      } else if (kind === 'restore') {
        // Untrash preserves the provider's original labels; inbox membership is not known.
        adjustSidebarUnreadOptimistically({ trash: -1 });
      } else if (kind === 'archive' && view === 'inbox') {
        adjustSidebarUnreadOptimistically({ inbox: -1 });
      } else if (kind === 'spam') {
        adjustSidebarUnreadOptimistically({
          inbox: view === 'inbox' ? -1 : 0,
          junk: 1,
        });
      }
    }
    try {
      await cancelledReads;
      if (!sameSession()) return false;
      if (kind === 'trash' || kind === 'restore') {
        await trashMailThread(account, thread.id, kind === 'restore');
      } else if (kind === 'archive') {
        await archiveMailThread(account, thread.id);
      } else {
        await spamMailThread(account, thread.id);
      }
      if (!sameSession()) return false;
      if (threadOpSeq.current.get(thread.id) === seq) {
        refreshTotal();
        void removePersistentIdbEntries(`mailLists:${sessionScope}:${account}:`);
        void removePersistentIdbEntries(`mailThreads:${sessionScope}:["${account}","${thread.id}"`);
        void appQueryClient.invalidateQueries({
          queryKey: queryKeys.mail.lists(account),
          refetchType: 'none',
        });
        // The local projection is deliberately conservative: refresh the
        // authoritative head without dropping loaded pages or inventing labels.
        void page.refreshHead({ reportError: false });
        if (!options?.silent) {
          if (kind === 'trash') notify.success({ title: '已移至废纸篓' });
          else if (kind === 'restore') notify.success({ title: '已从废纸篓恢复' });
          else if (kind === 'archive') notify.success({ title: '已完成并归档' });
        }
      }
      return true;
    } catch (error: unknown) {
      if (!sameSession()) return false;
      if (threadOpSeq.current.get(thread.id) === seq) {
        const code = getErrorInfo(error).code;
        if (code === 'mail_mutation_pending' || code === 'mail_mutation_partial') {
          refreshTotal();
          void removePersistentIdbEntries(`mailLists:${sessionScope}:${account}:`);
          void removePersistentIdbEntries(`mailThreads:${sessionScope}:["${account}","${thread.id}"`);
          void appQueryClient.invalidateQueries({ queryKey: queryKeys.mail.lists(account), refetchType: 'none' });
          // Pending was durably queued: don't restore a previous row or
          // resubmit. Partial is terminal but requires authoritative recovery.
          if (code === 'mail_mutation_partial') void page.refreshHead({ reportError: true });
          notify.warning({ title: code === 'mail_mutation_pending' ? '邮件操作已受理，等待同步' : '部分邮件操作尚未完成，正在同步实际状态' });
          return code === 'mail_mutation_pending';
        }
        if (removeOptimistically && snapshotItem && snapshotIndex >= 0) {
          page.restoreEntry(snapshotItem, snapshotIndex);
        }
        refreshTotal();
        void appQueryClient.invalidateQueries({ queryKey: queryKeys.mail.lists(account) });
        const message = getErrorInfo(error).message;
        setMutationError(message);
        if (!options?.silent) {
          const actionLabel =
            kind === 'trash'
              ? '移至废纸篓'
              : kind === 'restore'
                ? '恢复邮件'
                : kind === 'archive'
                  ? '归档'
                  : '移入垃圾邮件';
          notify.error({ title: `${actionLabel}失败`, description: message });
        }
      }
      return false;
    } finally {
      updating.current.delete(thread.id);
    }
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
      const moved = await moveThread(thread, 'spam', { silent: true });
      if (session !== getCacheSessionGeneration()) return;
      if (moved) {
        notify.success({ title: '已屏蔽该发件人并将当前邮件移入垃圾邮件' });
      } else {
        notify.warning({ title: '已屏蔽该发件人，但未能将当前邮件移入垃圾邮件。' });
      }
    } else {
      notify.success({ title: '已屏蔽该发件人' });
    }
  }

  async function handleUnblockSender(sender: ResolvedBlockSender): Promise<void> {
    const email = sender.email;
    if (!email || !onUpdateBlockedSenders) return;
    const normalizedEmail = email.trim().toLowerCase();
    const next = blockedSenders.filter((item) => item.email?.toLowerCase() !== normalizedEmail);
    const saved = await onUpdateBlockedSenders(next);
    if (saved) notify.success({ title: '已取消屏蔽' });
    else notify.error({ title: '取消屏蔽失败，请重试' });
  }

  async function setUnread(
    thread: BaseThread,
    desiredUnread: boolean,
    options?: { silent?: boolean },
  ): Promise<boolean> {
    if (!canWrite || updating.current.has(thread.id) || thread.unread === desiredUnread) return false;
    clearMailReadProjection(inboxScope, account, thread.id);
    updating.current.add(thread.id);
    const session = getCacheSessionGeneration();
    const lists = queryKeys.mail.lists(account);
    const patchUnread = (unread: boolean) => {
      appQueryClient.setQueriesData<InfiniteData<{ threads: LiveThreadItem[] }>>(
        { queryKey: lists },
        (current) => current && {
          ...current,
          pages: current.pages.map((entry) => ({
            ...entry,
            threads: entry.threads.map((item) => item.id === thread.id ? { ...item, unread } : item),
          })),
        },
      );
      patchOpened((current) =>
        current?.id === thread.id && current.account === account ? { ...current, unread } : current,
      );
    };
    const unreadDelta = desiredUnread ? 1 : -1;
    const adjustCount = (delta: number) => {
      if (folder === '垃圾邮件') adjustSidebarUnreadOptimistically({ junk: delta });
      else if (folder === '废纸篓') adjustSidebarUnreadOptimistically({ trash: delta });
      else adjustSidebarUnreadOptimistically({ inbox: delta });
    };
    setMutationError('');
    const cancelledReads = appQueryClient.cancelQueries({ queryKey: lists });
    patchUnread(desiredUnread);
    adjustCount(unreadDelta);
    try {
      await cancelledReads;
      if (getCacheSessionGeneration() !== session) return false;
      const { unread } = await updateMailUnread(account, thread.id, desiredUnread);
      if (getCacheSessionGeneration() !== session) return false;
      patchUnread(unread);
      void syncMailThreadUnreadCache({
        accountId: account,
        threadId: thread.id,
        unread,
        patchList: false,
        refetchLists: 'none',
      });
      void removePersistentIdbEntries(`mailLists:${getActiveCacheScopeKey()}:${account}:`);
      void removePersistentIdbEntries(`mailThreads:${getActiveCacheScopeKey()}:["${account}","${thread.id}"`);
      return true;
    } catch (error: unknown) {
      if (getCacheSessionGeneration() !== session) return false;
      const code = getErrorInfo(error).code;
      if (code === 'mail_mutation_pending' || code === 'mail_mutation_partial') {
        void removePersistentIdbEntries(`mailLists:${getActiveCacheScopeKey()}:${account}:`);
        void removePersistentIdbEntries(`mailThreads:${getActiveCacheScopeKey()}:["${account}","${thread.id}"`);
        void appQueryClient.invalidateQueries({ queryKey: lists, refetchType: 'none' });
        if (code === 'mail_mutation_partial') void page.refreshHead({ reportError: true });
        refreshTotal();
        notify.warning({ title: code === 'mail_mutation_pending' ? '已读操作已受理，等待同步' : '部分已读操作尚未完成，正在同步实际状态' });
        return code === 'mail_mutation_pending';
      }
      patchUnread(thread.unread);
      adjustCount(-unreadDelta);
      const message = getErrorInfo(error).message;
      setMutationError(message);
      if (!options?.silent) {
        notify.error({ title: '更新已读状态失败', description: message });
      }
      return false;
    } finally {
      updating.current.delete(thread.id);
    }
  }

  const { prefs, nowMs } = useDateTimeState();
  const timeZone = resolveEffectiveTimeZone(prefs.timeZone);
  const today = dayKey(nowMs);
  const group = useMemo(() => dateGroup(new Date(nowMs)), [today, timeZone]);
  const searchIndex = useMemo(() => new WeakMap<LiveThreadItem, string[]>(), [inboxScope]);
  const itemDayIndex = useMemo(() => new WeakMap<object, string>(), [timeZone]);
  const term = filterQuery.toLocaleLowerCase();
  const currentTerm = query.trim().toLocaleLowerCase();
  const readProjection = useSyncExternalStore(subscribeMailReadProjection, getMailReadProjection);
  const ordered = useMemo(() => {
    return projectMailStarRows(page.entries, view === 'starred', starOverrides)
      .map((row) => mailReadSummary(readProjection, inboxScope, account, row, mailThreadRevision(row)))
      .sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
  }, [account, inboxScope, page.entries, readProjection, starOverrides, view]);
  const sorted = useMemo(() => {
    if (!term) return ordered;
    return ordered.filter((item) => {
      let parts = searchIndex.get(item);
      if (!parts) {
        parts = [subject(item), item.snippet, addressList(item.participants)].map((value) => value.toLocaleLowerCase());
        searchIndex.set(item, parts);
      }
      return parts.some((value) => value.includes(term));
    });
  }, [ordered, searchIndex, term]);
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
    if (view !== 'sent') return sorted;
    const localJobs = new Set(sentProjection.visible.map(({ jobId }) => jobId).filter(Boolean));
    const local = sentProjection.visible
      .filter((attempt) => !term || [attempt.subject, attempt.recipient, attempt.snippet, '发送中', '待确认', '发送失败']
        .some((part) => part.toLowerCase().includes(term)))
      .map((sentAttempt) => ({
        id: `send-attempt:${sentAttempt.requestKey}`, timestamp: sentAttempt.timestamp, sentAttempt,
      }));
    const attempts = sendFailures.failedAttempts
      .filter(({ jobId }) => !localJobs.has(jobId))
      .filter(({ jobId }) => !term || ['发送失败', '邮件未发送', jobId.toLowerCase()].some((part) => part.includes(term)))
      .map((failedAttempt) => {
        const submitted = Date.parse(failedAttempt.submittedAt);
        return {
          id: `send-failed:${failedAttempt.jobId}`,
          timestamp: Number.isFinite(submitted) ? Math.floor(submitted / 1000) : 0,
          failedAttempt,
        };
      });
    return [...sorted, ...local, ...attempts].sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
  }, [view, sentProjection.visible, sendFailures.failedAttempts, sorted, term]);
  useEffect(() => {
    setPicked(new Set());
    setBulkMenuOpen(false);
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
    () => page.entries.filter((item) => picked.has(item.id)),
    [page.entries, picked],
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
      if (action === 'selectAll' && page.entries.length > 0) {
        event.preventDefault();
        setPicked(new Set(page.entries.map((item) => item.id)));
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
  }, [canWrite, opened, page.entries, selecting, clearSelection, navigation.list]);
  async function applyBatch(actionId: MailBatchAction, label: string) {
    if (!canWrite || selectedThreads.length === 0) return;
    const targets = selectedThreads.filter((item) => {
      if (actionId === 'read') return item.unread;
      if (actionId === 'unread') return !item.unread;
      if (actionId === 'star') return !item.starred;
      if (actionId === 'unstar') return item.starred;
      return true;
    });
    clearSelection();
    if (!targets.length) return;
    const results = await Promise.all(
      targets.map((item) => {
        if (actionId === 'read') return setUnread(item, false, { silent: true });
        if (actionId === 'unread') return setUnread(item, true, { silent: true });
        if (actionId === 'star' || actionId === 'unstar') return setStar(item, actionId === 'star', { silent: true });
        if (actionId === 'archive') return moveThread(item, 'archive', { silent: true });
        if (actionId === 'trash') return moveThread(item, 'trash', { silent: true });
        if (actionId === 'restoreTrash') return moveThread(item, 'restore', { silent: true });
        return Promise.resolve(false);
      }),
    );
    const succeededCount = results.filter(Boolean).length;
    const failedCount = results.length - succeededCount;
    const starAction = actionId === 'star' || actionId === 'unstar';
    if (failedCount === 0 && succeededCount > 0) {
      notify.success({ title: `已对 ${succeededCount} 个会话执行「${label}」` });
    } else if (succeededCount > 0 && failedCount > 0) {
      notify.warning({
        title: `部分会话「${label}」未同步`,
        description: starAction
          ? `成功 ${succeededCount} 个，${failedCount} 个未能完全同步，请查看刷新后的状态`
          : `成功 ${succeededCount} 个，${failedCount} 个失败已恢复原状态`,
      });
    } else if (failedCount > 0) {
      notify.error({
        title: `「${label}」失败`,
        description: starAction
          ? `${failedCount} 个会话未能完全同步，请查看刷新后的状态`
          : `${failedCount} 个会话未能同步到服务器，已恢复原状态`,
      });
    }
  }
  const groups = useMemo(
    () => Map.groupBy(listEntries, (item) => {
      let key = itemDayIndex.get(item);
      if (key === undefined) {
        key = item.timestamp ? dayKey(item.timestamp * 1000) : '';
        itemDayIndex.set(item, key);
      }
      return group(key);
    }),
    [group, itemDayIndex, listEntries],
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
    ready: !page.pending,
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
          ) : (
            <>
              <h1>{folder}</h1>
              {account && (
                <MailSyncStatus
                  account={{ id: account, email: address }}
                  align="start"
                  busy={page.pending}
                  showStatus={syncInProgress}
                  onRefresh={() => {
                    void (page.entries.length ? page.refresh({ manual: true }) : page.load());
                    refreshTotal();
                  }}
                />
              )}
              {classificationPending && !syncInProgress && (
                <span role="status" className="text-xs text-muted-foreground">分类尚未就绪</span>
              )}
            </>
          )}
        </div>
      </header>
      {notice && (
        <p role="status" className="mx-notice">
          {notice}
        </p>
      )}
      {mutationError && (
        <p role="alert" className="mx-notice">
          {mutationError}
        </p>
      )}
      {opened ? (
        <div ref={readerScroll} className="mx-scroll workspace-split-scroll workspace-scroll-no-gutter">
          <LiveThread
            key={opened.id}
            account={account}
            address={address}
            aliases={aliases}
            thread={openThreadWithStar ?? opened}
            folder={folder}
            canWrite={canWrite}
            setUnread={setUnread}
            onStar={canWrite && !openedStar ? (item) => void setStar(item, !item.starred) : undefined}
            onArchive={isInboxMailFolder(folder) && canWrite ? (item) => {
              void moveThread(item, 'archive');
            } : undefined}
            onTrash={(item) => {
              const restoring = folder === '废纸篓';
              void moveThread(item, restoring ? 'restore' : 'trash');
            }}
            onCompose={onCompose}
            remoteImages={remoteImages}
            blockTrackers={blockTrackers}
            showTracking={showTracking}
            onPopout={(id) => {
              if (!openMailWindow(id)) setNotice('浏览器拦截了新窗口。');
            }}
            onContactChange={onContactChange}
            blockedSenders={blockedSenders}
            onBlockSender={canBlockSender ? handleBlockSender : undefined}
            onUnblockSender={canBlockSender ? handleUnblockSender : undefined}
            optimisticReplies={optimisticReplies.filter((item) => item.threadId === opened.id)}
            onClearOptimisticReply={onClearOptimisticReply}
            threadDrafts={projectThreadDrafts(formalDrafts, opened.id, activeComposerDraftId)}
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
            if (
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
          aria-busy={currentTerm !== term || undefined}
        >

          {page.error != null && !classificationPending && (
            <MailReadError error={page.error} retry={() => void page.load(page.cursor)} />
          )}
          {page.pending && !page.error && !listEntries.length && !waitingForRows && <MailLoading fillList grouped />}
          {!page.pending && !page.error && !waitingForRows && !listEntries.length && (term || !page.cursor) && (
            term ? (
              <MailState isSearchResult title="当前已加载邮件没有匹配项" />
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
                  readOnly={!canWrite}
                  canDone={canWrite && isInboxMailFolder(folder)}
                  picked={picked.has(item.id)}
                  selecting={selecting}
                  onToggle={() => togglePick(item.id)}
                  canSetUnread={canWrite}
                  canSetStar={canWrite && !starOverrides.has(item.id)}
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
                  canMoveBlockedThread={canWrite}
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
                      if (!openMailWindow(item.id)) setNotice('浏览器拦截了新窗口。');
                    }
                    if (action === 'unread') void setUnread(item, !item.unread);
                    if (action === 'star') void setStar(item, !item.starred);
                    if (action === 'archive') void moveThread(item, 'archive');
                    if (action === 'trash') {
                      const restoring = folder === '废纸篓';
                      void moveThread(item, restoring ? 'restore' : 'trash');
                    }
                    if (
                      action === 'copySubject' ||
                      action === 'copyThreadLink' ||
                      action === 'copyId'
                    ) {
                      try {
                        const text =
                          action === 'copyThreadLink'
                            ? new URL(mailLocation(item.id), location.origin).href
                            : action === 'copyId'
                              ? item.id
                              : subject(item);
                        await navigator.clipboard.writeText(text);
                        setNotice(
                          action === 'copyThreadLink'
                            ? '已复制线程链接。'
                            : action === 'copyId'
                              ? '已复制邮件 ID。'
                              : '已复制邮件主题。',
                        );
                      } catch {
                        setNotice('未能访问剪贴板。');
                      }
                    }
                  }}
                />
              );
            }}
          />
          {page.cursor && (
            <div className="flex justify-center p-3">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={page.pending || Boolean(page.error)}
                onClick={() => void page.load(page.cursor)}
              >
                {page.pending ? '正在加载…' : '加载更多'}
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
          onApply={(actionId, label) => void applyBatch(actionId, label)}
        />
      )}
    </WorkspaceSplitMain>
  );
}

function LocalInbox({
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
  const optimisticStar = useOptimisticMailStar();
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
  const [draftList, setDraftList] = useState<{
    mailbox: string; owner: string; rows?: MailDraftIndexRow[]; error?: boolean;
  } | null>(null);
  const [draftRevision, setDraftRevision] = useState(0);
  const [draftFeedback, setDraftFeedback] = useState<{ id: string; text: string }>();
  const openDraftAttempt = useRef<AbortController | null>(null);
  const deletedDraftIds = useRef(new Set<string>());
  const draftTombstone = useCallback(
    (mailbox: string, id: string) => JSON.stringify([accountEmail, mailbox, id]),
    [accountEmail],
  );
  const [draftProjections, setDraftProjections] = useState<Record<string, {
    owner: string; mailbox: string; id: string; token: symbol; generation: number; row: MailDraftIndexRow | null;
  }>>({});
  const stageDraftPreview = useCallback((mailbox: string, id: string, row: MailDraftIndexRow | null) => {
    const key = draftTombstone(mailbox, id);
    const token = Symbol();
    const generation = getCacheSessionGeneration();
    setDraftProjections((current) => ({
      ...current, [key]: { owner: accountEmail, mailbox, id, token, generation, row },
    }));
    return () => setDraftProjections((current) => {
      if (current[key]?.token !== token) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }, [accountEmail, draftTombstone]);
  const inDrafts = folder === '草稿' && !workflow && !opened && !routeId;
  const currentDraftOwner = useRef(accountEmail);
  currentDraftOwner.current = accountEmail;
  const activeDraftMailbox = useRef(mailboxId);
  activeDraftMailbox.current = mailboxId;
  const connectedDraftMailboxes = useRef<string[]>([]);
  connectedDraftMailboxes.current = accounts.map(({ id }) => id);
  // Migration/identity changes can leave valid, authoritative local drafts under
  // an old opaque mailbox key. Keep them separate from the active Gmail lists;
  // a matching address without an old verified Google subject is not evidence
  // that a replacement mailbox owns them.
  const connectedRecoveryScope = JSON.stringify(accounts.map(({ id }) => id).sort());
  const recoveryScope = JSON.stringify([accountEmail, getCacheSessionGeneration(), connectedRecoveryScope]);
  const activeRecoveryScope = useRef(recoveryScope);
  activeRecoveryScope.current = recoveryScope;
  const [recoveryList, setRecoveryList] = useState<{
    scope: string; rows?: UnboundMailDraft[]; error?: boolean;
  }>();
  const [recoveryDialogScope, setRecoveryDialogScope] = useState<string>();
  const [recoveryRevision, setRecoveryRevision] = useState(0);
  const [recoveringScope, setRecoveringScope] = useState<string>();
  const recoveryController = useRef<AbortController | null>(null);
  const recoveryAllowed = canRecoverUnboundMailDrafts();
  const recoveryEnabled = recoveryAllowed && (inDrafts || !account) && !accountsQuery.isPending && !accountsQuery.error;
  useEffect(() => {
    if (!recoveryEnabled) return;
    let active = true;
    const generation = getCacheSessionGeneration();
    const current = () => active && generation === getCacheSessionGeneration() &&
      recoveryScope === activeRecoveryScope.current;
    listUnboundMailDrafts(accountEmail, JSON.parse(connectedRecoveryScope) as string[]).then(
      (rows) => { if (current()) setRecoveryList({ scope: recoveryScope, rows }); },
      () => { if (current()) setRecoveryList({ scope: recoveryScope, error: true }); },
    );
    return () => { active = false; };
  }, [accountEmail, connectedRecoveryScope, recoveryEnabled, recoveryScope, recoveryRevision]);
  useEffect(() => () => {
    recoveryController.current?.abort();
    recoveryController.current = null;
  }, [recoveryScope]);
  const recoveryRows = recoveryList?.scope === recoveryScope ? recoveryList.rows : undefined;
  const recoveryError = recoveryList?.scope === recoveryScope && recoveryList.error;
  const closeRecovery = () => {
    recoveryController.current?.abort();
    recoveryController.current = null;
    setRecoveringScope(undefined);
    setRecoveryDialogScope(undefined);
  };
  const exportRecovery = async (entry: UnboundMailDraft) => {
    if (!canRecoverUnboundMailDrafts() || recoveryController.current || connectedDraftMailboxes.current.includes(entry.mailbox)) return;
    const controller = new AbortController();
    const generation = getCacheSessionGeneration();
    recoveryController.current = controller;
    setRecoveringScope(recoveryScope);
    const current = () => recoveryController.current === controller && !controller.signal.aborted &&
      activeRecoveryScope.current === recoveryScope && generation === getCacheSessionGeneration() && canRecoverUnboundMailDrafts();
    try {
      const archive = await exportUnboundMailDraft(accountEmail, entry, controller.signal);
      if (current()) downloadAttachmentBlob(archive, '本机邮件草稿.zip');
    } catch (error) {
      if (current()) notify.error({
        title: '导出草稿失败，原草稿仍保留',
        description: error instanceof Error ? error.message : undefined,
      });
    } finally {
      if (recoveryController.current === controller) {
        recoveryController.current = null;
        setRecoveringScope(undefined);
      }
    }
  };
  const recoveryNotice = !recoveryAllowed ? (
    <Alert variant="warning" className="mb-3">
      <AlertTitle>旧邮箱本机草稿恢复限制</AlertTitle>
      <AlertDescription>
        桌面客户端的旧草稿未记录所属服务器。为防止切换服务器时泄露草稿，不提供旧邮箱草稿的恢复或导出；原记录保持不变。
      </AlertDescription>
    </Alert>
  ) : recoveryRows?.length ? (
    <Alert variant="warning" className="mb-3">
      <AlertTitle>有 {recoveryRows.length} 封本机草稿属于未连接的邮箱</AlertTitle>
      <AlertDescription>
        原草稿未删除。为避免账号串号或重复发送，不会自动迁入新邮箱。
        <Button type="button" size="sm" variant="outline" onClick={() => setRecoveryDialogScope(recoveryScope)}>
          恢复旧邮箱草稿
        </Button>
      </AlertDescription>
    </Alert>
  ) : recoveryError ? (
    <Alert variant="warning" className="mb-3">
      <AlertTitle>暂时无法检查旧邮箱的本机草稿</AlertTitle>
      <AlertDescription>
        <Button type="button" size="sm" variant="outline" onClick={() => setRecoveryRevision((n) => n + 1)}>重试</Button>
      </AlertDescription>
    </Alert>
  ) : null;
  const recoveryDialog = recoveryEnabled && recoveryDialogScope === recoveryScope && recoveryRows?.length ? (
    <Modal title="恢复旧邮箱草稿" close={closeRecovery}>
      <Alert variant="warning">
        <AlertDescription>
          仅下载本机草稿备份（含正文、富文本和本机附件），不会发送邮件或绑定到其他邮箱。若发送结果未知，请先核对旧邮箱的已发送邮件，切勿直接重发。
        </AlertDescription>
      </Alert>
      <ul className="grid gap-2">
        {recoveryRows.map((row) => (
          <li key={JSON.stringify([row.mailbox, row.id])} className="flex items-center justify-between gap-2">
            <span className="min-w-0 break-words">
              {row.subject || '（无主题）'}{row.pending ? ' · 发送结果待确认' : ''}
            </span>
            <Button type="button" variant="outline" size="sm" disabled={recoveringScope === recoveryScope}
              aria-label={`导出草稿：${row.subject || '（无主题）'}`}
              onClick={() => void exportRecovery(row)}>
              导出备份
            </Button>
          </li>
        ))}
      </ul>
    </Modal>
  ) : null;
  useEffect(() => {
    if (!mailboxId) return;
    let active = true;
    localMailDraftStore(accountEmail, mailboxId).listIndex().then(
      (rows) => { if (active) setDraftList({ mailbox: mailboxId, owner: accountEmail, rows }); },
      () => { if (active) setDraftList({ mailbox: mailboxId, owner: accountEmail, error: true }); },
    );
    return () => { active = false; };
  }, [accountEmail, mailboxId, draftRevision]);
  useEffect(() => () => {
    openDraftAttempt.current?.abort();
  }, [accountEmail, mailboxId]);

  const updateDraftIndex = useCallback((mailbox: string, id: string, row?: MailDraftIndexRow) => {
    setDraftList((current) => {
      if (current?.owner !== accountEmail || current.mailbox !== mailbox || !current.rows) return current;
      const existing = current.rows.find((entry) => entry.id === id);
      if (row && existing && existing.updatedAt >= row.updatedAt) return current;
      if (!row && !existing) return current;
      const rows = current.rows.filter((entry) => entry.id !== id);
      if (row) {
        const i = rows.findIndex((entry) => entry.updatedAt < row.updatedAt);
        rows.splice(i === -1 ? rows.length : i, 0, row);
      }
      return { ...current, rows };
    });
  }, [accountEmail]);

  const currentDrafts = draftList?.mailbox === mailboxId && draftList?.owner === accountEmail ? draftList : null;
  const formalDraftList = useMemo(() => {
    const rows = new Map(filterFormalMailDrafts(currentDrafts?.rows ?? []).filter(({ id }) =>
      !mailboxId || !deletedDraftIds.current.has(draftTombstone(mailboxId, id)),
    ).map((row) => [row.id, row]));
    for (const item of Object.values(draftProjections)) {
      if (item.owner !== accountEmail || item.mailbox !== mailboxId || item.generation !== getCacheSessionGeneration()) continue;
      if (item.row) rows.set(item.id, item.row);
      else rows.delete(item.id);
    }
    return [...rows.values()].sort((first, second) => second.updatedAt - first.updatedAt);
  }, [currentDrafts?.rows, draftProjections, accountEmail, mailboxId, draftTombstone]);
  const draftRows = formalDraftList;
  const deferredDraftQuery = useDeferredValue(query);
  const draftQuery = deferredDraftQuery.trim().toLowerCase();
  const [extendedDraftMatches, setExtendedDraftMatches] = useState<{
    owner: string; mailbox: string; query: string; rows: MailDraftIndexRow[]; ids: Set<string>;
  }>();
  const visibleDrafts = useMemo(() => {
    if (!inDrafts || !draftQuery) return draftRows;
    const extended = extendedDraftMatches?.owner === accountEmail && extendedDraftMatches.mailbox === mailboxId &&
      extendedDraftMatches.query === draftQuery && extendedDraftMatches.rows === draftRows
      ? extendedDraftMatches.ids : undefined;
    return draftRows.filter((row) => draftIndexMatches(row, draftQuery) || extended?.has(row.id));
  }, [accountEmail, draftQuery, draftRows, extendedDraftMatches, inDrafts, mailboxId]);
  const draftSelectionScope = JSON.stringify([accountEmail, mailboxId, draftQuery]);
  const [draftSelection, setDraftSelection] = useState<{ scope: string; ids: ReadonlySet<string> }>();
  const selectableDrafts = useMemo(() => visibleDrafts.filter((row) =>
    !row.sendIntent && !draftProjections[draftTombstone(mailboxId, row.id)],
  ), [visibleDrafts, draftProjections, draftTombstone, mailboxId]);
  const selectedDrafts = draftSelection?.scope === draftSelectionScope
    ? selectableDrafts.filter(({ id }) => draftSelection.ids.has(id))
    : [];
  const selectingDrafts = selectedDrafts.length > 0;
  function toggleDraftSelection(id: string) {
    setDraftSelection((current) => {
      const ids = new Set(current?.scope === draftSelectionScope ? current.ids : []);
      if (!ids.delete(id)) ids.add(id);
      return { scope: draftSelectionScope, ids };
    });
  }
  useEffect(() => {
    setDraftSelection(undefined);
  }, [inDrafts, draftSelectionScope]);
  const stillSearchingDraftBodies = Boolean(inDrafts && draftQuery && mailboxId &&
    draftRows.some((row) => row.bodyHasMore && !draftIndexMatches(row, draftQuery)) &&
    (extendedDraftMatches?.owner !== accountEmail || extendedDraftMatches.mailbox !== mailboxId ||
      extendedDraftMatches.query !== draftQuery || extendedDraftMatches.rows !== draftRows));
  useEffect(() => {
    if (!inDrafts || !mailboxId || !draftQuery) return;
    const candidates = draftRows.filter((row) => row.bodyHasMore && !draftIndexMatches(row, draftQuery));
    if (!candidates.length) return;
    const generation = getCacheSessionGeneration();
    let active = true;
    const isCurrent = () => active && generation === getCacheSessionGeneration();
    const store = localMailDraftStore(accountEmail, mailboxId);
    // Ordinary listing only reads the projection. Explicit searches can check
    // the complete text when a long body did not match its preview.
    void (async () => {
      const ids = new Set<string>();
      for (const row of candidates) {
        if (!isCurrent()) return;
        const item = await store.get(row.id).catch(() => undefined);
        if (item?.updatedAt === row.updatedAt && item.composer.draft?.body.toLowerCase().includes(draftQuery)) {
          ids.add(row.id);
        }
      }
      if (isCurrent()) setExtendedDraftMatches({ owner: accountEmail, mailbox: mailboxId, query: draftQuery, rows: draftRows, ids });
    })();
    return () => { active = false; };
  }, [accountEmail, draftQuery, draftRows, inDrafts, mailboxId]);
  const draftGroupLabel = useMemo(() => dateGroup(), []);
  const groupedDrafts = useMemo(() => !inDrafts ? [] : Array.from(
    Map.groupBy(visibleDrafts, (row) =>
      draftGroupLabel(dateFields(Math.floor(row.updatedAt / 1000)).date),
    ),
  ), [draftGroupLabel, inDrafts, visibleDrafts]);

  const persistDraft = useCallback(async (spec: LiveMailComposerSpec, expectedIntent?: string) => {
    const mailbox = spec.localDraftMailbox;
    const id = spec.localDraftId;
    if (!id || !mailbox || accountEmail !== currentDraftOwner.current) return;
    const tombstone = draftTombstone(mailbox, id);
    if (deletedDraftIds.current.has(tombstone)) return;
    const store = localMailDraftStore(accountEmail, mailbox);
    const generation = getCacheSessionGeneration();
    const clearPreview = !spec.temporary && !expectedIntent && !spec.retryPayload
      ? stageDraftPreview(mailbox, id, previewMailDraftIndex({ id, updatedAt: Date.now(), composer: spec }))
      : undefined;
    try {
      const saved = await store.update(id, (previous) => {
        if (generation !== getCacheSessionGeneration() || accountEmail !== currentDraftOwner.current) return undefined;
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
      if (!saved.temporary || expectedIntent) updateDraftIndex(mailbox, id, saved);
      if (!saved.temporary) setDraftFeedback({ id, text: '已保存到本机' });
      return saved.updatedAt;
    } finally {
      clearPreview?.();
    }
  }, [accountEmail, draftTombstone, stageDraftPreview, updateDraftIndex]);

  async function checkProviderDraftBeforeSend(spec: LiveMailComposerSpec): Promise<MailDraftSendSource> {
    if (!spec.localDraftId || !spec.localDraftMailbox) throw new Error('无法确定草稿，邮件未发送。');
    const session = getCacheSessionGeneration();
    const mailbox = spec.localDraftMailbox;
    const local = await localMailDraftStore(accountEmail, mailbox).getIndex(spec.localDraftId);
    if (session !== getCacheSessionGeneration() || accountEmail !== currentDraftOwner.current) {
      throw new Error('登录已切换，邮件未发送。请重新打开草稿。');
    }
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
      return true;
    } catch {
      if (sameSession()) notify.error({ title: '未能移除本机草稿，请重试。' });
      return false;
    } finally {
      clearPreview();
    }
  }, [accountEmail, draftTombstone, stageDraftPreview, updateDraftIndex]);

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

  const reconcileSentDrafts = useCallback((sender: string, jobs: ReadonlySet<string>, signal: AbortSignal) => {
    const generation = getCacheSessionGeneration();
    const active = () => !signal.aborted && generation === getCacheSessionGeneration() &&
      accountEmail === currentDraftOwner.current;
    void (async () => {
      for (const mailbox of connectedDraftMailboxes.current) {
        if (!active()) return;
        const store = localMailDraftStore(accountEmail, mailbox);
        const rows = await store.listPending().catch(() => []);
        for (const row of rows) {
          if (!active()) return;
          const intent = row.sendIntent;
          if (!intent || row.accountId !== sender) continue;
          const status = await readMailSendStatus(intent, signal).catch(() => null);
          if (active() && status?.state === 'sent' && jobs.has(status.jobId)) {
            await removeSentDraft(mailbox, row.id, intent);
          }
        }
      }
    })();
  }, [accountEmail, removeSentDraft]);

  const { status: archiveStatus } = useMailSyncStatus(account?.id ?? '');
  const sidebarCounts = useLiveMailTotal(
    account?.id,
    archiveStatus?.enabled ? archiveStatus.lastCompletedAt : null,
  );
  const inboxUnread = useLiveUnreadCount(account?.id);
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

  async function openMailDraft(row: typeof draftRows[number]) {
    if (!mailboxId) return;
    if (draftProjections[draftTombstone(mailboxId, row.id)]) {
      notify.info({ title: '草稿正在保存，请稍候。' });
      return;
    }
    openDraftAttempt.current?.abort();
    const attempt = new AbortController();
    openDraftAttempt.current = attempt;
    const generation = getCacheSessionGeneration();
    const originRoute = readMailThreadRoute();
    const originFolder = readMailFolderFromUrl({ onlyLive: true });
    const current = () => !attempt.signal.aborted && generation === getCacheSessionGeneration()
      && activeDraftMailbox.current === mailboxId && currentDraftOwner.current === accountEmail
      && readMailThreadRoute() === originRoute && readMailFolderFromUrl({ onlyLive: true }) === originFolder;
    let latest: StoredMailDraft | undefined;
    try {
      latest = await localMailDraftStore(accountEmail, mailboxId).get(row.id);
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
    if (latest?.updatedAt !== row.updatedAt) {
      setDraftRevision((revision) => revision + 1);
      notify.warning({ title: '本机草稿已在别处更改，请重新打开。' });
      return;
    }
    const item: LiveMailComposerSpec = {
      ...latest.composer,
      ...(sendIntent ? { temporary: undefined } : {}),
      localDraftMailbox: mailboxId,
      localDraftUpdatedAt: latest.updatedAt,
      remoteDraftConflict: false,
      remoteDraftVersion: undefined,
    };
    if (!accounts.some(({ id }) => id === item.accountId)) {
      notify.warning({ title: '原发件邮箱未连接，草稿仍保存在本机。' });
      return;
    }
    const targetThread = item.thread && isMailThreadId(item.thread) ? item.thread : null;
    draftReturn.current = inDrafts && targetThread
      ? { owner: accountEmail, mailbox: mailboxId, draftId: row.id, thread: targetThread }
      : null;
    if (targetThread && targetThread !== originRoute) enterMailThread(targetThread);
    setDraftFeedback({ id: row.id, text: '已保存到本机' });
    setComposer(item);
  }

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
  const composerAccount = composer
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
    addSentAttempt(payload, accountId, jobId);
    const generation = getCacheSessionGeneration();
    const sameSession = () => generation === getCacheSessionGeneration() &&
      accountEmail === currentDraftOwner.current;
    const id = `mail-outbox:${jobId ?? payload.requestKey}`;
    const archivePending = 'mail_sent_archive_pending';
    const archiveFailed = 'mail_sent_archive_failed';
    const remainingMs = Math.max(0, (Date.parse(initial.undoUntil ?? '') || 0) - Date.now());
    const controller = new AbortController();
    const showDraftRecoveryError = () => { if (sameSession()) notify.error({ title: '未能更新本地草稿，请刷新后再查看发送状态。' }); };
    const restoreReleasedDraft = async () => {
      const restoredAt = await persistDraft(editableDraft, payload.requestKey);
      if (restoredAt !== undefined && sameSession()) {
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
      if (errorCode === archiveFailed || errorCode === archivePending) {
        notify.warning({ id, action: undefined, title: '邮箱服务已受理，归档尚未确认' });
      } else {
        notify.success({ id, action: undefined, title: archived ? '发送已受理，原邮件已归档' : '邮箱服务已受理' });
      }
      if (payload.kind === 'new') {
        const receipt = pendingSentAttempt(payload, accountId);
        recordMailSentReceipt({ ...receipt, jobId, ...(threadId ? { threadId } : {}) },
          getActiveCacheScopeKey(), getCacheSessionGeneration());
      }
      void removeSentDraft(pendingComposer.localDraftMailbox, pendingComposer.localDraftId, payload.requestKey);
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

    if (pendingComposer.thread) {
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
      read: async () => {
        const status = await readMailSendStatus(jobId ?? payload.requestKey, controller.signal);
        jobId = status.jobId || jobId;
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
      const optimisticState = accepted ? 'sent_syncing' : waiting ? 'sending' : 'unconfirmed';
      updateOptimisticReplyStatus(payload.requestKey, optimisticState, { jobId });
      updateSentAttempt(payload.requestKey, { status: optimisticState, jobId });
      notify.warning({
        id,
        event: accepted || acceptedReconciling || waiting ? 'mailSending' : 'mailSendFailed',
        source: 'mail',
        duration: Infinity,
        title: accepted ? '邮箱服务已受理，归档尚未确认' :
          acceptedReconciling ? '邮箱服务已受理，已发送箱待核对' :
          reason === 'waiting_provider_limit' ? '邮箱服务暂时限流' : reason === 'waiting_database' ? '服务暂不可用，等待恢复' : reason === 'waiting_auth_retry' ? '凭据已刷新，等待重试' :
          reason === 'missing' ? '发送记录暂无法核实' : reason === 'pending' ? '发送状态待确认' : '暂未确认邮件已发送',
        description: waiting ? '系统会安全恢复原任务，无需再次发送。' : reason === 'missing' ? '请手动查看发送状态；未经确认不会重新提交邮件。' : '系统将继续在后台检查状态，不会重新提交邮件。',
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
      send: (background) => confirmation.run(background, initial.recovered === true),
      wake: confirmation.wake,
      adoptExisting: true,
      onBackground: showCheckAgain,
      onStart: () => {
        notify.loading({ id, event: 'mailSending', source: 'mail', title: '正在确认发送状态…', action: undefined });
      },
      onSuccess: (status) => {
        if (!sameSession() || !status) return;
        if (status.state === 'not_admitted') {
          invalidateOutboxHistory();
          clearOptimisticReply(payload.requestKey);
          settleSentAttempts([payload.requestKey]);
          void restoreReleasedDraft().then(restored => {
            if (!sameSession()) return;
            const copy = mailSendPresentation('failed', 'mail_send_intent_released', restored ? 'saved' : 'unknown');
            notify.error({ id, event: 'mailSendFailed', source: 'mail', duration: Infinity,
              title: '原邮件未进入发送队列', description: copy.detail ?? undefined,
              action: restored ? { label: '打开草稿', onClick: () => { if (sameSession()) setComposer(current => current ?? editableDraft); } } : undefined,
            });
          }, showDraftRecoveryError);
          return;
        }
        jobId = status.jobId || jobId;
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
            id, event: 'mailSendFailed', source: 'mail', duration: Infinity,
            title: copy.title, description: copy.detail ?? undefined,
            action: { label: '查看发送记录', onClick: () => {
              if (!sameSession()) return;
              setOutboxSelection({ mailbox: accountId, owner: accountEmail, jobId: jobId ?? null });
              invalidateOutboxHistory();
            } },
          });
        } else if (status?.state === 'cancelled' || status?.state === 'failed') {
          clearOptimisticReply(payload.requestKey);
          if (status.state === 'cancelled') settleSentAttempts([payload.requestKey]);
          else updateSentAttempt(payload.requestKey, { status: 'failed', jobId });
          void restoreReleasedDraft().then((restored) => {
            if (!sameSession()) return;
            if (status.state === 'failed') {
              const copy = mailSendPresentation('failed', status.errorCode, restored ? 'saved' : 'unknown');
              notify.error({
                id,
                event: 'mailSendFailed',
                source: 'mail',
                duration: Infinity,
                title: copy.title,
                description: copy.detail ?? undefined,
                ...(copy.settingsHref ? { href: copy.settingsHref, linkLabel: copy.actionLabel } : {}),
                action: restored
                  ? { label: '打开草稿', onClick: () => { if (sameSession()) setComposer((current) => current ?? editableDraft); } }
                  : undefined,
              });
            } else {
              notify.info({ id, source: 'mail', title: '已撤销发送', action: undefined });
            }
          }, () => { if (sameSession()) showDraftRecoveryError(); });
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
    if (remainingMs > 0) {
      notify.info({
        id,
        event: 'mailSending',
        source: 'mail',
        duration: Infinity,
        title: '等待发送',
        description: `约 ${Math.ceil(remainingMs / 1000)} 秒内可撤销`,
        action: {
          label: '撤销',
          onClick: () => {
            if (!sameSession() || !jobId) return;
            void cancelMailSend(jobId)
              .then(async (result) => {
                if (!sameSession()) return;
                if (result.cancelled) {
                  invalidateOutboxHistory();
                  settleSentAttempts([payload.requestKey]);
                  const restored = await restoreReleasedDraft().catch(() => {
                    showDraftRecoveryError();
                    return false;
                  });
                  if (!sameSession()) return;
                  if (restored) {
                    clearOptimisticReply(payload.requestKey);
                    undo(true);
                  }
                  controller.abort();
                  notify.info({ id, source: 'mail', title: '已撤销发送', action: undefined });
                } else {
                  notify.info({ id, source: 'mail', title: '发送已开始，无法撤销', action: undefined });
                }
              })
              .catch(() => { if (sameSession()) notify.error({ source: 'mail', title: '撤销结果待确认，请查看发送状态。' }); });
          },
        },
      });
    } else {
      notify.loading({ id, event: 'mailSending', source: 'mail', title: '正在确认发送状态…', action: undefined });
    }
  }, [
    accountEmail,
    addSentAttempt,
    buildOptimisticReply,
    clearOptimisticReply,
    finishSent,
    persistDraft,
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
  const recoveryMailboxes = JSON.stringify(accounts.map(({ id }) => id).sort());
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
            if (!row.sendIntent || !row.accountId || recovered.has(row.sendIntent)) continue;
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
      watchSend(spec, payload, accountId, { ...accepted, jobId: accepted.jobId });
      sendQueue.wake(payload.requestKey);
      return undefined;
    }

    const notifyId = `mail-send:${payload.requestKey}`;
    addSentAttempt(payload, accountId);
    const recipientSummary = payload.to
      .map((entry) => entry.name || entry.email)
      .filter(Boolean)
      .join('、') || undefined;
    if (pendingComposer.thread) {
      const immediate = buildOptimisticReply(pendingComposer, payload, accountId);
      if (immediate) upsertOptimisticReply(immediate);
    }
    draftReturn.current = null;
    setComposer(null);
    notify.loading({
      id: notifyId,
      event: 'mailSending',
      source: 'mail',
      title: '正在发送邮件…',
      description: recipientSummary,
    });

    void sendMailMessage(accountId, { ...payload, delaySeconds: seconds })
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
              if (reopenSpec) setComposer(current => current ?? reopenSpec!);
              else watchSend(spec, payload, accountId, { recovered: true });
            } },
          });
          return;
        }
        if (!accepted.jobId || ('admissionRejected' in accepted && accepted.admissionRejected === true)) throw new Error('无法读取发送任务。');
        invalidateOutboxHistory();
        notify.dismiss(notifyId);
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
      return (
        <WorkspaceSplit className="mx" sheetEdges={routeId ? 'start' : 'start end'}>
          <WorkspaceSplitSidebar
            className="mx-nav workspace-split-scroll"
            aria-label="正在读取邮件侧栏"
            aria-busy="true"
          >
            <div className="grid gap-3">
              <Skeleton className="h-9 w-full motion-reduce:animate-none" aria-hidden="true" />
              <Skeleton className="h-8 w-full motion-reduce:animate-none" aria-hidden="true" />
              <Skeleton className="h-9 w-full motion-reduce:animate-none" aria-hidden="true" />
            </div>
          </WorkspaceSplitSidebar>
          <WorkspaceSplitMain className="mx-main" aria-label={routeId ? '邮件详情' : '邮件列表'}>
            {!routeId && (
              <header className="mx-toolbar workspace-split-toolbar" aria-hidden="true">
                <Skeleton className="h-4 w-12 motion-reduce:animate-none" />
              </header>
            )}
            <div className={`mx-scroll workspace-split-scroll workspace-pane-inset${routeId ? '' : ' mx-message-list workspace-scroll-no-gutter'}`}>
              <MailLoading fillList={!routeId} grouped={!routeId} />
            </div>
          </WorkspaceSplitMain>
        </WorkspaceSplit>
      );
    }
    if (accountsQuery.error != null && getErrorInfo(accountsQuery.error).code !== 'mail_not_connected') {
      return (
        <div className="workspace-pane-inset">
          <MailReadError error={accountsQuery.error} retry={() => void accountsQuery.refetch()} />
        </div>
      );
    }
    return (
      <>
        {recoveryNotice}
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
        {recoveryDialog}
      </>
    );
  }

  return (
    <WorkspaceSplit className="mx" sheetEdges={opened ? 'start' : 'start end'}>
      <MailSidebar
        readOnly
        hasSendFailure={sendFailures.hasFailure}
        sendFailureCount={sendFailures.failureCount}
        onOpenOutbox={() => openOutboxHistory()}
        canCompose={Boolean(account)}
        onCompose={() => {
          setComposer({ kind: 'new', accountId: (preferredSender ?? account).id });
        }}
        folder={workflow ? null : folder}
        query={query}
        searchLabel={inDrafts ? "搜索草稿" : "搜索已加载邮件"}
        onSearch={(value) => {
          setQuery(value);
          closeThread();
        }}
        accounts={accounts}
        selected={account}
        onAccountChange={(id) => {
          setSelectedId(id);
          setOutboxSelection(null);
          draftReturn.current = null;
          setComposer(null);
          closeThread();
          setQuery('');
          setFolder(defaultMailFolder);
          writeMailFolderToUrl(defaultMailFolder, { replace: true });
          selectView?.(defaultMailView);
        }}
        onFolderChange={(name) => {
          if (folder !== name) setQuery('');
          setFolder(name);
          writeMailFolderToUrl(name);
          closeThread();
          selectView?.(defaultMailView);
        }}
        onConnect={goSettings}
        inboxUnreadCount={inboxUnread.count}
        draftCount={currentDrafts?.rows ? formalDraftList.length : null}
        junkUnreadCount={sidebarCounts.junkUnreadCount}
        trashUnreadCount={sidebarCounts.trashUnreadCount}
      />
      <MailOutboxHistory
        key={JSON.stringify([accountEmail, account.id])}
        owner={accountEmail}
        mailbox={account.id}
        address={account.email}
        history={outboxHistory}
        open={Boolean(selectedOutbox)}
        focusedJobId={selectedOutbox?.jobId ?? null}
        onOpen={openOutboxHistory}
        onClose={() => setOutboxSelection(null)}
        onSentJobs={reconcileSentDrafts}
      />
      {routeId && !opened ? (
        <WorkspaceSplitMain className="mx-main" aria-label="邮件详情">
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
          <div className="mx-scroll workspace-split-scroll mx-message-list workspace-pane-inset">
            <MailState
              centered
              media={<EmptyTrayIllustration />}
              title={`暂无${view}邮件`}
              description="真实邮箱暂未接入此工作流。"
            />
          </div>
        </WorkspaceSplitMain>
      ) : inDrafts ? (
        <WorkspaceSplitMain className="mx-main" aria-label="草稿">
          <header className="mx-toolbar workspace-split-toolbar">
            <div className="mx-heading">
              <h1>草稿</h1>
            </div>
          </header>
          <div className={`mx-scroll workspace-split-scroll workspace-row-list mx-message-list workspace-pane-inset${selectingDrafts ? ' mx-selecting' : ''}`}>
            {recoveryNotice}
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
          aliases={account.aliases ?? undefined}
          folder={folder}
          query={query}
          refreshTotal={async () => {
            await Promise.all([inboxUnread.refresh(), sidebarCounts.refresh()]);
          }}
          opened={opened}
          patchOpened={setOpened}
          openThread={openThread}
          closeThread={closeThread}
          onContactChange={onContactChange}
          canWrite={account.canWrite}
          pendingStars={optimisticStar.entries}
          writeStar={optimisticStar.setStar}
          onCompose={(next) => {
            setComposer({ ...next, accountId: account.id });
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
          onResumeDraft={(draft) => void openMailDraft(draft)}
          onDeleteDraft={(draft) => void removeLocalDraft(account.id, draft.id, draft.updatedAt)}
        />
      )}
      {recoveryDialog}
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

export function LiveMailWorkspace({
  accountEmail,
  onContactChange,
  renderEmpty,
  view,
  selectView,
  showUnreadCount,
  remoteImages,
  blockTrackers,
  showTracking,
  sendPreferences,
  blockedSenders,
  onUpdateBlockedSenders,
}: LiveMailWorkspaceProps) {
  const memoryScope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  if (!canUseMailEndpoint()) {
    return (
      <MailState
        title="当前入口不支持真实邮件"
        description="请使用安全连接打开邮件。"
      />
    );
  }
  return (
    <LocalInbox
      key={JSON.stringify([memoryScope, accountEmail])}
      accountEmail={accountEmail}
      onContactChange={onContactChange}
      renderEmpty={renderEmpty}
      showUnreadCount={showUnreadCount}
      remoteImages={remoteImages}
      blockTrackers={blockTrackers}
      showTracking={showTracking}
      sendPreferences={sendPreferences}
      blockedSenders={blockedSenders}
      onUpdateBlockedSenders={onUpdateBlockedSenders}
      view={view}
      selectView={selectView}
    />
  );
}
