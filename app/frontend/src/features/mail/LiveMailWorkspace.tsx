import { useScrollTopFade } from '@/hooks/useScrollTopFade';
import {
  useCallback,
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
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { notify } from '@/components/common/notifications';
import { Modal } from '@/components/common/Modal';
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
  getCacheSessionGeneration,
  getMemoryCacheScope,
  subscribeCacheScope,
  getUiViewState,
  invalidateMailAfterSend,
  queryKeys,
  setUiViewState,
  syncMailThreadUnreadCache,
} from '@/lib/query-client';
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
import { isSyncInProgress, lastSyncTimestamp } from './mail-sync-status';
import { MailSyncStatus } from './MailSyncStatus';
import { invalidateOutboxHistory, MailOutboxHistory, useMailOutboxHistory } from './MailOutboxHistory';
import { projectMailSendFailures, type MailSendHistoryEntry } from './mail-send-failures';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import {
  WorkspaceListHeader,
  WorkspaceSplit,
  WorkspaceSplitMain,
  WorkspaceSplitSidebar,
} from '@/components/common/WorkspaceSplit';
import { DateGroupHeader } from '@/components/common/datetime';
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
  archiveNylasThread,
  canUseNylasEndpoint,
  readNylasMailAccounts,
  readNylasInbox,
  readNylasThread,
  readNylasThreadRoute,
  readNylasComposeOriginal,
  readNylasInlineImage,
  readNylasAttachment,
  nylasPdfPreviewHref,
  readNylasPdfPreview,
  cancelNylasSend,
  discardProviderMailDraft,
  listProviderMailDrafts,
  readProviderMailDraftVersion,
  mergeNylasMailConversations,
  readNylasMailConversationMeta,
  readNylasRawMessage,
  readNylasSendStatus,
  releaseNylasSend,
  renameNylasMailConversation,
  sendNylasMessage,
  saveProviderMailDraft,
  spamNylasThread,
  splitNylasMailConversation,
  trashNylasThread,
  unlinkNylasMailThread,
  updateNylasUnread,
} from '@/services/integrations/nylas';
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
import { MailThreadReader, type MailThreadReaderMessage } from './MailThreadReader';
import { isMailHeaderVisible } from './mail-visible-read';
import { useMailSource } from './use-mail-source';
import { resolveMailBlockSender, type ResolvedBlockSender } from './mail-block-sender';
import { MailDetailActions, MailThreadHeader } from './MailDetailActions';
import { MailConversationPopover } from './MailConversationPopover';
import { MailConversationMergeDialog } from './MailConversationMergeDialog';
import { MailReaderDocument } from './MailReaderDocument';
import { mailReaderInlineRefs } from './mail-reader-document';
import { queueMailPreview } from './mail-preview-queue';
import { MailFiles } from './MailMessageMeta';
import {
  isMailSendRejectedBeforeEnqueue,
  LiveMailComposer,
  type LiveMailComposerSpec,
  type LiveMailOriginalMessage,
  type MailDraftSendSource,
} from './LiveMailComposer';
import { MailListRow } from './MailListRow';
import { mailListCorrespondent } from './mail-list-correspondent';
import { dateGroup, dayKey, mailClock } from './mail-time';
import {
  useLiveMailPage,
  type FetchLiveMailPage,
  type LiveMailPageResponse,
} from './useLiveMailPage';
import { mailBodyQuery, mailThreadQuery, mailThreadRevision, waitForMailBody, type MailThreadRevision } from './mail-read-queries';
import { useMailThreadPreload } from './useMailThreadPreload';
import { useLiveContactPictures } from './useLiveContactPictures';
import { useLiveMailboxPictures } from './useLiveMailboxPictures';
import type { BaseThread, BlockedSender, MailAttachmentMeta, MailMessageDetail, MailSendRequest, MailThread, Mailbox } from '@/services/http-client';
import { localMailDraftStore, type StoredMailDraft } from './local-mail-drafts';
import { providerDraftWrite, resumeProviderDraft, sameProviderDraft } from './mail-provider-drafts';
import type { MailDraft as MailProviderDraft } from '@/generated/api/types.gen';
import {
  useCachedNylasMailAccounts,
  type MailPreferences,
  type MailPreferencesPatch,
} from './useAccountMailPreferences';
import type { MailComposeDraft } from './MailComposeForm';
import './mail-workspace.css';

type LiveThreadItem = MailThread;
type MailDraft = MailProviderDraft & { sendState?: 'pending' | 'running' | 'sent' | 'cancelled' | 'failed' | 'unconfirmed' | null };
type LiveMessageDetail = MailMessageDetail;

const draftSendLabel = (state: MailDraft['sendState']) =>
  state === 'sent' ? '原版本已由邮箱服务受理'
    : state === 'pending' || state === 'running' ? '原版本正在发送，请勿重复发送'
      : state === 'unconfirmed' ? '原版本发送结果待核对，请勿重复发送' : null;
type LiveMailbox = Mailbox;
type BlockedSenderEntry = BlockedSender;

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
}

function LiveProviderBody({
  scope,
  account,
  thread,
  message,
  remoteImages,
  blockTrackers,
  translation,
}: {
  scope: string;
  account: string;
  thread: string;
  message: LiveReaderMessageExtra;
  remoteImages?: boolean | 'manual' | 'always' | 'never';
  blockTrackers?: boolean;
  translation?: ReactNode;
}) {
  const bodyQuery = useQuery({
    ...mailBodyQuery(scope, account, thread, message.id, message.bodyRevision ?? null),
    enabled: message.bodyMissing === true,
  });
  const loaded = message.bodyMissing ? bodyQuery.data : undefined;
  const [inline, setInline] = useState<Record<string, string | null>>({});
  const resolvedInline = useRef<Record<string, string | null>>({});
  const [includeHistory, setIncludeHistory] = useState(false);
  const html = loaded?.body ?? message.html ?? '';
  const cidContents = useMemo(() => JSON.stringify(
    mailReaderInlineRefs(html, loaded?.inlineIds ?? message.inlineIds ?? [], includeHistory),
  ), [html, loaded?.inlineIds, message.inlineIds, includeHistory]);
  const pendingInlineIds = useMemo(() => JSON.parse(cidContents) as string[], [cidContents]);
  useEffect(() => {
    if (!pendingInlineIds.length) return;
    const controller = new AbortController();
    void (async () => {
      // Data URIs are larger than the decoded bytes and kept by the reader;
      // limit their aggregate size, not just the number of inline items.
      let remaining = 12 * 1024 * 1024 - Object.values(resolvedInline.current)
        .reduce((sum, value) => sum + (value?.length ?? 0), 0);
      for (const cid of pendingInlineIds) {
        if (controller.signal.aborted) return;
        if (Object.hasOwn(resolvedInline.current, cid)) continue;
        let value: string | null = null;
        if (remaining > 0) {
          try {
            const { url } = await queueMailPreview(controller.signal, async () =>
              await readNylasInlineImage(account, thread, message.id, cid, controller.signal),
            ) as { url: string };
            if (url.length <= remaining) {
              remaining -= url.length;
              value = url;
            } else {
              remaining = 0;
            }
          } catch {
            // One bad inline attachment must not prevent the rest from displaying.
          }
        }
        if (!controller.signal.aborted) {
          resolvedInline.current = { ...resolvedInline.current, [cid]: value };
          setInline(resolvedInline.current);
        }
      }
    })();
    return () => controller.abort();
  }, [account, thread, message.id, pendingInlineIds]);

  const attachments = (
    <MailFiles
      readOnly
      files={loaded?.files ?? message.files}
      providerAttachments={loaded?.attachments ?? message.attachments}
      loadAttachment={(id, signal, maxBytes) => readNylasAttachment(account, thread, message.id, id, signal, maxBytes)}
      pdfPreviewHref={isDesktopRuntime() ? undefined : (id) => nylasPdfPreviewHref(account, thread, message.id, id)}
      loadPdfPreview={isDesktopRuntime() ? (id, signal) => readNylasPdfPreview(account, thread, message.id, id, signal) : undefined}
    />
  );
  let body;
  if (message.bodyMissing && bodyQuery.isError && !loaded) {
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
        {translation}
        <div hidden={Boolean(translation)}>
          <MailReaderDocument
            body={html}
            inlineImages={inline}
            snippet={loaded?.snippet || message.body}
            truncated={loaded?.truncated ?? message.truncated}
            remoteImages={remoteImages}
            sent={(loaded?.sent ?? message.sent) === true}
            pendingInlineIds={pendingInlineIds}
            onOpenHistory={() => setIncludeHistory(true)}
            blockTrackers={blockTrackers}
          />
        </div>
      </>
    );
  }
  return <>{body}{attachments}</>;
}

async function readLatestMailSource(account: string, threadId: string, signal: AbortSignal) {
  const page = await readNylasThread(account, threadId, null, signal);
  const selected = page.messages.reduce<LiveMessageDetail | null>(
    (newest, candidate) =>
      !newest || (candidate.timestamp ?? 0) > (newest.timestamp ?? 0) ? candidate : newest,
    null,
  );
  if (!selected?.id) throw new Error('没有可读取原文的邮件。');
  return readNylasRawMessage(account, threadId, selected.id, signal);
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
  onTrash?: (thread: BaseThread) => Promise<void>;
  onArchive?: (thread: BaseThread) => Promise<void>;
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
        false,
        effectiveScopeMode,
      ),
    [scope, account, effectiveThreadTarget, revision, effectiveScopeMode],
  );
  const fetchPage = useCallback<FetchLiveMailPage<LiveMessageDetail, 'messages'>>(
    (pageParam, signal) => activeThreadQuery.queryFn({ pageParam, signal }),
    [activeThreadQuery],
  );
  const page = useLiveMailPage(activeThreadQuery.queryKey, fetchPage, 'messages', activeThreadQuery);

  const convMetaQuery = useQuery({
    queryKey: queryKeys.mail.conversationMeta(account, thread.id),
    queryFn: ({ signal }) => readNylasMailConversationMeta(account, thread.id, signal),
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
        await mergeNylasMailConversations(account, targets);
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
        const res = await unlinkNylasMailThread(account, convId, targetThreadId);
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
      await splitNylasMailConversation(account, convId);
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
      const convId = convMetaQuery.data?.conversationId;
      if (!convId) return;
      setConvBusy(true);
      try {
        await renameNylasMailConversation(account, convId, customSubject);
        notify.success({ title: customSubject ? '已更新内部会话标题。' : '已恢复默认邮件标题。' });
        await invalidateConversationQueries();
      } catch (err: unknown) {
        notify.error({ title: getErrorInfo(err).message });
      } finally {
        setConvBusy(false);
      }
    },
    [account, convMetaQuery.data?.conversationId, invalidateConversationQueries],
  );

  const bodyOptions = (message: MailThreadReaderMessage) =>
    mailBodyQuery(
      scope,
      account,
      (message as LiveReaderMessageExtra).originalThreadId ?? thread.id,
      message.id,
      (message as LiveReaderMessageExtra).bodyRevision ?? null,
    );
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [bulkMenuOpen, setBulkMenuOpen] = useState(false);
  const { status: syncStatus } = useMailSyncStatus(account);
  const syncedAt = syncStatus?.enabled ? lastSyncTimestamp(syncStatus) : null;
  const previousSync = useRef<string | null>(null);
  useEffect(() => {
    if (!syncedAt) return;
    const seen = previousSync.current;
    previousSync.current = syncedAt;
    if (seen && seen !== syncedAt) {
      void appQueryClient.invalidateQueries(
        { queryKey: queryKeys.mail.thread(account, thread.id) },
        { cancelRefetch: false },
      );
    }
  }, [account, syncedAt, thread.id]);
  useEffect(() => {
    if (!page.refreshing) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void page.refresh();
    }, 1800);
    return () => clearInterval(timer);
  }, [page.refreshing, page.refresh]);

  const messages = useMemo(
    () => [...page.entries].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0)),
    [page.entries],
  );
  const latest = messages.at(-1);
  const readRoot = useRef<HTMLElement>(null);
  const readRequests = useRef(new Set<string>());
  const readQueue = useRef<Promise<unknown>>(Promise.resolve());
  const preserveManualUnread = useRef(false);
  const currentReadState = useRef({ account, canWrite, scope, messages });
  currentReadState.current = { account, canWrite, scope, messages };
  const effectiveUnread = messages.some((message) => message.unread === true) ||
    ((!messages.length || !!page.cursor || !!page.error || activeOriginalThreadId !== null ||
      messages.some((message) => message.unread == null)) && thread.unread);

  async function toggleThreadUnread() {
    const desired = !effectiveUnread;
    // Serialize an explicit action after any in-flight view acknowledgment:
    // a late automatic request must not undo a manual mark-unread.
    preserveManualUnread.current = true;
    const previous = readQueue.current;
    const action = previous.then(() =>
      getMemoryCacheScope() === scope
        ? setUnread({ ...thread, unread: effectiveUnread }, desired)
        : false,
    );
    readQueue.current = action;
    if (await action) {
      for (const message of messages) {
        page.updateEntry(message.id, (item) => ({ ...item, unread: desired }));
      }
    }
  }

  useEffect(() => {
    const root = readRoot.current;
    const viewport = root?.closest('.workspace-split-scroll');
    if (!root || !viewport || !canWrite || page.error || preserveManualUnread.current) return;
    const ownAddresses = new Set([address, ...(aliases ?? [])].map((item) => item.trim().toLowerCase()).filter(Boolean));
    const candidates = new Map(messages
      .filter((message) => message.unread === true && message.sent !== true &&
        message.from.some(({ email }) => Boolean(email.trim())) &&
        !message.from.some(({ email }) => ownAddresses.has(email.trim().toLowerCase())))
      .map((message) => [message.id, message]));
    if (!candidates.size) return;

    const selector = '.mx-thread-header[data-workspace-row]';
    let headers: HTMLElement[] = [];
    let frame = 0;
    const handleVisibility = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        for (const header of headers) {
          const id = header.dataset.workspaceRow;
          const message = id ? candidates.get(id) : undefined;
          if (!message || preserveManualUnread.current || readRequests.current.has(message.id) ||
              !isMailHeaderVisible(header, viewport)) continue;
          const target = message.originalThreadId ?? thread.id;
          readRequests.current.add(message.id);
          readQueue.current = readQueue.current.then(async () => {
            const current = currentReadState.current;
            if (!header.isConnected || preserveManualUnread.current || !current.canWrite ||
                current.scope !== scope || current.account !== account ||
                !isMailHeaderVisible(header, viewport)) {
              readRequests.current.delete(message.id);
              return;
            }
            try {
              await updateNylasUnread(account, target, false, message.id);
              if (getMemoryCacheScope() !== scope) return;
              page.updateEntry(message.id, (item) => ({ ...item, unread: false }));
              const hasRemainingUnread = currentReadState.current.messages.some(
                (item) => item.id !== message.id && item.unread === true,
              );
              void syncMailThreadUnreadCache({
                accountId: account,
                threadId: thread.id,
                unread: false,
                patchList: !hasRemainingUnread,
                cancelRefetch: false,
              });
            } catch (error) {
              if (header.isConnected && getMemoryCacheScope() === scope) {
                notify.error({ title: `未能标记为已读：${getErrorInfo(error).message}` });
              }
            }
          });
        }
      });
    };

    const observer = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver(handleVisibility, { root: viewport, threshold: [0, 0.25, 1] })
      : null;
    const observeHeaders = () => {
      observer?.disconnect();
      headers = Array.from(root.querySelectorAll<HTMLElement>(selector))
        .filter((header) => candidates.has(header.dataset.workspaceRow ?? ''));
      for (const header of headers) observer?.observe(header);
      handleVisibility();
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
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      changes.disconnect();
      observer?.disconnect();
      cancelAnimationFrame(frame);
      viewport.removeEventListener('scroll', handleVisibility);
      window.removeEventListener('resize', handleVisibility);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [account, address, aliases, canWrite, messages, page.error, page.updateEntry, scope, thread.id]);

  const contactPictures = useLiveContactPictures(account, messages);
  const [composeError, setComposeError] = useState('');
  const [preparing, setPreparing] = useState(false);
  const [taskDialogDraft, setTaskDialogDraft] = useState<QuickTaskDraft | null>(null);
  const prepare = useRef<AbortController | null>(null);
  useEffect(() => () => prepare.current?.abort(), []);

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
    const senderLabel =
      (latest?.from?.[0]?.name || latest?.from?.[0]?.email) ??
      message?.from ??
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
        ...(message?.id
          ? [
              {
                entityType: 'mail_message' as const,
                entityRef: message.id,
                sourceAccountRef: account,
                label: message.name || subject(thread),
              },
            ]
          : []),
      ],
    });
  }

  async function respond(
    action: string,
    message: { id: string; originalThreadId?: string | null } | undefined = latest,
  ): Promise<void> {
    if (!canWrite || !message || prepare.current || (action !== 'reply' && action !== 'forward')) {
      return;
    }
    const targetThreadId = message.originalThreadId ?? thread.id;
    const controller = new AbortController();
    prepare.current = controller;
    setPreparing(true);
    setComposeError('');
    try {
      const { message: original } = await readNylasComposeOriginal(
        account, targetThreadId, message.id, controller.signal,
      ) as { message: LiveMessageDetail };
      if (controller.signal.aborted) return;
      if (action === 'forward' && (original.truncated || original.bodyMissing)) {
        setComposeError('这封邮件的完整正文无法读取，暂不能转发。');
        return;
      }
      onCompose({
        kind: action,
        thread: targetThreadId,
        original: original as LiveMailOriginalMessage,
      });
    } catch (error: unknown) {
      if (!controller.signal.aborted) {
        setComposeError(getErrorInfo(error).message);
      }
    } finally {
      if (!controller.signal.aborted) setPreparing(false);
      prepare.current = null;
    }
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
            ? ['unread', 'trash', ...(onArchive ? ['archive'] : []), ...(!preparing && latest ? ['reply', 'forward'] : [])]
            : []),
        ]}
        onAction={(action) => {
          if (action === 'popout') onPopout(thread.id);
          else if (action === 'task') openMailTaskDialog();
          else if (action === 'unread') void toggleThreadUnread();
          else if (action === 'trash') void onTrash?.(thread);
          else if (action === 'archive') void onArchive?.(thread);
          else void respond(action);
        }}
      />
      <MailThreadHeader
        title={convMetaQuery.data?.customSubject || subject(thread)}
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
      {composeError && <p role="alert">{composeError}</p>}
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
          isBodyReady={(message) => {
            if (!(message as LiveReaderMessageExtra).bodyMissing) return true;
            return appQueryClient.getQueryData(bodyOptions(message).queryKey) !== undefined;
          }}
          prepareBody={async (message, signal) => {
            if ((message as LiveReaderMessageExtra).bodyMissing) {
              await waitForMailBody(bodyOptions(message), signal);
            }
          }}
          translationSource={{
            scope: JSON.stringify([scope, account, thread.id, revision]),
            accountId: account,
            threadId: thread.id,
          }}
          canRespond={canWrite && !preparing}
          onAction={(action, message) => {
            if (action === 'task') {
              openMailTaskDialog(message);
              return;
            }
            const rawMsg = messages.find((m) => m.id === message.id);
            void respond(action, rawMsg ?? message);
          }}
          onViewSource={(message) =>
            void mailSource.open(
              (signal) =>
                readNylasRawMessage(
                  account,
                  (message as LiveReaderMessageExtra).originalThreadId ?? thread.id,
                  message.id,
                  signal,
                ),
              message.name,
            )
          }
          showTracking={showTracking}
          renderBody={(message, translation) => (
            <LiveProviderBody
              key={JSON.stringify(bodyOptions(message).queryKey)}
              scope={scope}
              account={account}
              thread={(message as LiveReaderMessageExtra).originalThreadId ?? thread.id}
              message={message as LiveReaderMessageExtra}
              translation={translation}
              remoteImages={remoteImages}
              blockTrackers={blockTrackers}
            />
          )}
          address={address}
          focusId={messages.at(-1)?.id}
          messages={messages.map((message) => {
            const firstEmail = message.from[0]?.email?.toLowerCase();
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
              sent: message.sent,
              tracking: message.tracking,
              bodyMissing: message.bodyMissing,
              bodyRevision: JSON.stringify([revision, message.timestamp ?? null, message.truncated]),
              inlineIds: message.inlineIds,
              truncated: message.truncated,
              files: message.files,
              attachments: message.attachments,
              originalThreadId: message.originalThreadId,
              conversationId: message.conversationId,
            } as LiveReaderMessageExtra;
          })}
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
        baseSubject={convMetaQuery.data?.customSubject || subject(thread)}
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
  const { messages } = await readNylasThread(account, threadId, null, signal);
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
  onCompose: (spec: Omit<LiveMailComposerSpec, 'accountId'>) => void;
  sentNotice: boolean;
  sendFailures: ReturnType<typeof projectMailSendFailures>;
  onOpenFailedAttempt: (jobId: string) => void;
  remoteImages?: boolean | 'manual' | 'always' | 'never';
  blockTrackers?: boolean;
  showTracking?: boolean;
  showUnreadDot?: boolean;
  blockedSenders?: BlockedSenderEntry[];
  onUpdateBlockedSenders?: (next: BlockedSenderEntry[]) => Promise<boolean>;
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
  onCompose,
  sentNotice,
  sendFailures,
  onOpenFailedAttempt,
  remoteImages,
  blockTrackers,
  showTracking,
  showUnreadDot,
  blockedSenders = [],
  onUpdateBlockedSenders,
}: LiveInboxProps) {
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
    ? `${lastSyncTimestamp(syncStatus) ?? ''}:${syncStatus.syncedCount ?? ''}:${syncStatus.state}`
    : '';
  const lastSyncMarker = useRef({ scope: '', marker: '' });
  const navigation = useMailNavigationKeys(opened?.id, closeThread);
  const readerScroll = useRef<HTMLDivElement>(null);
  useScrollTopFade(navigation.list, opened?.id);
  useScrollTopFade(readerScroll, opened?.id);
  const view = liveViews.get(folder) ?? 'all';
  const scrollScope = `mail:${account}:${view}:${query.trim()}`;
  const inboxQueryKey = useMemo(() => queryKeys.mail.inbox(account, view), [account, view]);
  const fetchPage = useCallback<FetchLiveMailPage<LiveThreadItem, 'threads'>>(
    async (cursor, signal) =>
      (await readNylasInbox(
        account,
        cursor,
        signal,
        view as Parameters<typeof readNylasInbox>[3],
      )) as unknown as LiveMailPageResponse<LiveThreadItem, 'threads'> & {
        threads: LiveThreadItem[];
      },
    [account, view],
  );
  const page = useLiveMailPage(inboxQueryKey, fetchPage, 'threads', {
    staleTime: cachePolicies.mailList.staleTime,
    gcTime: cachePolicies.mailList.gcTime,
  });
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
      lastSyncMarker.current = { scope, marker: syncMarker };
      return;
    }
    if (lastSyncMarker.current.marker === syncMarker || page.pending) return;
    lastSyncMarker.current = { scope, marker: syncMarker };
    const completed = syncStatus?.enabled && syncStatus.state === 'complete';
    if (completed) {
      void appQueryClient.invalidateQueries({
        queryKey: queryKeys.mail.threads(account),
        type: 'inactive',
        refetchType: 'none',
      });
    }
    // Do not replay a long pagination chain on every progress tick.
    if (completed || (syncInProgress && page.pages <= 1)) {
      void page.refresh();
      void refreshTotal();
    }
  }, [
    account, view, syncMarker, syncStatus, syncInProgress,
    page.pending, page.pages, page.refresh, refreshTotal,
  ]);
  async function moveThread(
    thread: BaseThread,
    kind: 'trash' | 'restore' | 'spam' | 'archive',
  ): Promise<boolean> {
    if (!canWrite || updating.current.has(thread.id)) return false;
    updating.current.add(thread.id);
    const seq = (threadOpSeq.current.get(thread.id) ?? 0) + 1;
    threadOpSeq.current.set(thread.id, seq);
    const snapshotIndex = page.entries.findIndex((item) => item.id === thread.id);
    const snapshotItem = snapshotIndex >= 0 ? page.entries[snapshotIndex] : null;
    const wasOpened = opened?.id === thread.id;
    setMutationError('');
    // Spam remains in All Mail; Trash can hide only the deleted members.
    const requiresReadback = kind === 'archive' ? !isInboxMailFolder(folder) : folder === defaultMailFolder;
    if (!requiresReadback) page.updateEntry(thread.id, () => null);
    if (wasOpened) closeThread();
    try {
      if (kind === 'trash' || kind === 'restore') {
        await trashNylasThread(account, thread.id, kind === 'restore');
      } else if (kind === 'archive') {
        await archiveNylasThread(account, thread.id);
      } else {
        await spamNylasThread(account, thread.id);
      }
      if (threadOpSeq.current.get(thread.id) === seq) {
        refreshTotal();
        void appQueryClient.invalidateQueries({
          queryKey: queryKeys.mail.lists(account),
          refetchType: requiresReadback ? 'active' : 'none',
        });
      }
      return true;
    } catch (error: unknown) {
      if (threadOpSeq.current.get(thread.id) === seq) {
        if (requiresReadback) {
          // A partial response can still move confirmed messages; keep the
          // logical row until the server tells us whether any Inbox mail remains.
          refreshTotal();
          void appQueryClient.invalidateQueries({ queryKey: queryKeys.mail.lists(account) });
        } else if (snapshotItem && snapshotIndex >= 0) {
          page.restoreEntry(snapshotItem, snapshotIndex);
        }
        setMutationError(getErrorInfo(error).message);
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
    if (!saved) {
      notify.error({ title: '保存屏蔽列表失败，请重试' });
      return;
    }
    if (moveToSpam && thread) {
      const moved = await moveThread(thread, 'spam');
      notify.success({ title: moved ? '已屏蔽该发件人并将当前邮件移入垃圾邮件' : '已屏蔽该发件人' });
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

  async function setUnread(thread: BaseThread, desiredUnread: boolean): Promise<boolean> {
    if (!canWrite || updating.current.has(thread.id) || thread.unread === desiredUnread) return false;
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
    try {
      await appQueryClient.cancelQueries({ queryKey: lists });
      if (getCacheSessionGeneration() !== session) return false;
      setMutationError('');
      patchUnread(desiredUnread);
      const { unread } = await updateNylasUnread(account, thread.id, desiredUnread);
      if (getCacheSessionGeneration() !== session) return false;
      patchUnread(unread);
      void syncMailThreadUnreadCache({
        accountId: account,
        threadId: thread.id,
        unread,
        patchList: false,
        refetchLists: 'none',
      });
      return true;
    } catch (error: unknown) {
      if (getCacheSessionGeneration() !== session) return false;
      patchUnread(thread.unread);
      setMutationError(getErrorInfo(error).message);
      return false;
    } finally {
      updating.current.delete(thread.id);
    }
  }

  const group = useMemo(() => dateGroup(), []);
  const term = query.trim().toLocaleLowerCase();
  const sorted = useMemo(
    () =>
      page.entries
        .filter(
          (item) =>
            !term ||
            [subject(item), item.snippet, addressList(item.participants)].some((value) =>
              value.toLocaleLowerCase().includes(term),
            ),
        )
        .sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0)),
    [page.entries, term],
  );
  const memoryScope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const preload = useMailThreadPreload({
    enabled: !opened && !page.error && (page.source === 'archive' || page.source === 'sqlite'),
    scope: memoryScope,
    account,
    rows: sorted,
    list: navigation.list,
  });
  const openFromList = (item: LiveThreadItem) => {
    preload.cancel();
    openThread(item);
  };
  type ListItem = LiveThreadItem | { id: string; timestamp: number; failedAttempt: MailSendHistoryEntry };
  const listEntries = useMemo((): ListItem[] => {
    if (view !== 'sent' || !sendFailures.failedAttempts.length) return sorted;
    const attempts = sendFailures.failedAttempts
      .filter(({ jobId }) => !term || ['发送失败', '邮件未发送', jobId.toLowerCase()].some((part) => part.includes(term)))
      .map((failedAttempt) => {
        const submitted = Date.parse(failedAttempt.submittedAt);
        return {
          id: `send-failed:${failedAttempt.jobId}`,
          timestamp: Number.isFinite(submitted) ? Math.floor(submitted / 1000) : 0,
          failedAttempt,
        };
      });
    return [...sorted, ...attempts].sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
  }, [view, sendFailures.failedAttempts, sorted, term]);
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
    const targets = [...selectedThreads];
    clearSelection();
    let changed = 0;
    for (const item of targets) {
      let ok = false;
      if (actionId === 'read') ok = item.unread ? await setUnread(item, false) : false;
      else if (actionId === 'unread') ok = !item.unread ? await setUnread(item, true) : false;
      else if (actionId === 'archive') ok = await moveThread(item, 'archive');
      else if (actionId === 'trash') ok = await moveThread(item, 'trash');
      else if (actionId === 'restoreTrash') ok = await moveThread(item, 'restore');
      if (ok) changed += 1;
    }
    if (changed > 0) {
      notify.success({ title: `已对 ${changed} 个会话执行「${label}」` });
    }
  }
  const groups = useMemo(
    () => Map.groupBy(listEntries, (item) => group(dateFields(item.timestamp).date)),
    [group, listEntries],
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
          {opened && (
            <WorkspaceAction
              type="button"
              className="mx-back"
              onClick={closeThread}
              aria-label="返回列表"
              aria-keyshortcuts={ariaShortcut(mailNavigationBindings.back)}
            >
              <ArrowLeft className="size-4.25" />
            </WorkspaceAction>
          )}
          <h1>{opened ? '邮件详情' : folder}</h1>
          {!opened && account && (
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
          {!opened && classificationPending && !syncInProgress && (
            <span role="status" className="text-xs text-muted-foreground">分类尚未就绪</span>
          )}
        </div>
      </header>
      {(notice || sentNotice) && (
        <p role="status" className="mx-notice">
          {notice || '邮箱服务已受理'}
        </p>
      )}
      {mutationError && (
        <p role="alert" className="mx-notice">
          {mutationError}
        </p>
      )}
      {opened ? (
        <div ref={readerScroll} className="mx-scroll workspace-split-scroll">
          <LiveThread
            key={opened.id}
            account={account}
            address={address}
            aliases={aliases}
            thread={opened}
            folder={folder}
            canWrite={canWrite}
            setUnread={setUnread}
            onArchive={isInboxMailFolder(folder) && canWrite ? async (item) => {
              if (await moveThread(item, 'archive')) notify.success({ title: '已完成并归档' });
            } : undefined}
            onTrash={async (item) => {
              const restoring = folder === '废纸篓';
              const ok = await moveThread(item, restoring ? 'restore' : 'trash');
              if (ok) notify.success({ title: restoring ? '已恢复到收件箱' : '已移至废纸篓' });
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
          />
        </div>
      ) : (
        <div
          className={`mx-scroll workspace-split-scroll workspace-row-list mx-message-list workspace-pane-inset workspace-scroll-no-gutter${selecting ? ' mx-selecting' : ''}`}
          onScroll={(event) => {
            saveScroll();
            preload.scheduleIdle();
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
          onPointerOver={preload.onPointerOver}
          onPointerOut={preload.onPointerOut}
          onFocusCapture={preload.onFocus}
          onBlurCapture={preload.onBlur}
        >

          {page.error != null && !classificationPending && (
            <MailReadError error={page.error} retry={() => void page.load(page.cursor)} />
          )}
          {page.pending && !page.error && !page.entries.length && !waitingForRows && <MailLoading fillList grouped />}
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
              return (
                <MailListRow
                  key={item.id}
                  readOnly={!canWrite}
                  canDone={canWrite && isInboxMailFolder(folder)}
                  picked={picked.has(item.id)}
                  selecting={selecting}
                  onToggle={() => togglePick(item.id)}
                  canSetUnread={canWrite}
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
                  onOpen={() => openFromList(item)}
                  onAction={async (action) => {
                    if (action === 'open') openFromList(item);
                    if (action === 'popout') {
                      if (!openMailWindow(item.id)) setNotice('浏览器拦截了新窗口。');
                    }
                    if (action === 'unread') await setUnread(item, !item.unread);
                    if (action === 'archive') {
                      if (await moveThread(item, 'archive')) notify.success({ title: '已完成并归档' });
                    }
                    if (action === 'trash') {
                      const restoring = folder === '废纸篓';
                      const ok = await moveThread(item, restoring ? 'restore' : 'trash');
                      if (ok) notify.success({ title: restoring ? '已恢复到收件箱' : '已移至废纸篓' });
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
  const accountsQuery = useCachedNylasMailAccounts<LiveMailbox>(true);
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
  const [sentNotice, setSentNotice] = useState(false);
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
  }, [view]);
  useEffect(() => {
    if (!routeId || opened?.id === routeId) return;
    const controller = new AbortController();
    setRouteFailure(null);
    readNylasThreadRoute(routeId, controller.signal).then(
      ({ thread, account }) => {
        if (controller.signal.aborted) return;
        setSelectedId(account);
        setOpened({ ...thread, account });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setRouteFailure({ id: routeId, error });
      },
    );
    return () => controller.abort();
  }, [routeId, opened?.id, routeAttempt]);

  const mailboxPictures = useLiveMailboxPictures(accountsQuery.accounts);
  const accounts = accountsQuery.accounts.map(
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
      avatarUrl: mailboxPictures[id],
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
  );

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
  const sendFailures = useMemo(() => projectMailSendFailures(outboxHistory.data?.items ?? []), [outboxHistory.data]);
  useEffect(() => {
    if (!mailboxId || !isDesktopRuntime()) return;
    void desktopPlatform.triggerMailSync(mailboxId).catch(() => {});
  }, [mailboxId]);
  useEffect(() => {
    if (!mailboxId) return;
    const commonViews = ['all', 'sent'] as const;
    const currentView = liveViews.get(folder) ?? 'all';
    for (const candidate of commonViews) {
      if (candidate === currentView) continue;
      const key = queryKeys.mail.inbox(mailboxId, candidate);
      if (appQueryClient.getQueryData(key)) continue;
      void appQueryClient.prefetchInfiniteQuery({
        queryKey: key,
        initialPageParam: null as string | null,
        getNextPageParam: (lastPage: unknown) =>
          (lastPage as { nextCursor?: string | null } | null)?.nextCursor ?? null,
        staleTime: cachePolicies.mailList.staleTime,
        queryFn: ({ signal }) => readNylasInbox(mailboxId, null, signal, candidate),
      });
    }
  }, [mailboxId, folder]);
  const [draftList, setDraftList] = useState<{
    mailbox: string; owner: string; rows?: StoredMailDraft[]; error?: boolean;
  } | null>(null);
  const [draftRevision, setDraftRevision] = useState(0);
  const [readOnlyDraft, setReadOnlyDraft] = useState<MailDraft | null>(null);
  const [draftFeedback, setDraftFeedback] = useState<{ id: string; text: string }>();
  const draftWork = useRef(new Map<string, Promise<void>>());
  const draftTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const openDraftAttempt = useRef<AbortController | null>(null);
  const inDrafts = folder === '草稿' && !workflow && !opened && !routeId;
  const currentDraftOwner = useRef(accountEmail);
  currentDraftOwner.current = accountEmail;
  const activeDraftMailbox = useRef(mailboxId);
  activeDraftMailbox.current = mailboxId;
  const writableDraftMailboxes = useRef(new Set<string>());
  const connectedDraftMailboxes = useRef<string[]>([]);
  writableDraftMailboxes.current = new Set(accounts.filter(({ canWrite }) => canWrite).map(({ id }) => id));
  connectedDraftMailboxes.current = accounts.map(({ id }) => id);
  const remoteDraftKey = useCallback(
    (mailbox: string) => ['volatile-mail-drafts', getMemoryCacheScope(), accountEmail, mailbox] as const,
    [accountEmail],
  );
  const upstream = useInfiniteQuery({
    enabled: inDrafts && Boolean(mailboxId && accountEmail) && account?.canWrite === true,
    queryKey: remoteDraftKey(mailboxId ?? ''),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => listProviderMailDrafts(mailboxId!, pageParam, signal),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    staleTime: 10_000,
    gcTime: 60_000,
    retry: false,
    meta: { persist: false },
  });
  useEffect(() => {
    if (!inDrafts || !mailboxId) return;
    let active = true;
    localMailDraftStore(accountEmail, mailboxId).list().then(
      (rows) => { if (active) setDraftList({ mailbox: mailboxId, owner: accountEmail, rows }); },
      () => { if (active) setDraftList({ mailbox: mailboxId, owner: accountEmail, error: true }); },
    );
    return () => { active = false; };
  }, [accountEmail, mailboxId, inDrafts, draftRevision]);
  useEffect(() => () => {
    openDraftAttempt.current?.abort();
  }, [accountEmail, mailboxId]);

  const currentDrafts = draftList?.mailbox === mailboxId && draftList?.owner === accountEmail ? draftList : null;
  const providerDrafts = new Map((upstream.data?.pages ?? []).flatMap(({ drafts }) => drafts.map((row) => [row.id, row] as const)));
  const providerDraftsByLocalId = new Map(Array.from(providerDrafts.values()).filter((v) => v.localId).map((v) => [v.localId, v] as const));
  const draftRows: Array<{ id: string; local?: StoredMailDraft; localBase?: StoredMailDraft; remote?: MailDraft; changed?: boolean }> = [];
  for (const row of currentDrafts?.rows ?? []) {
    const remote = (row.remote ? providerDrafts.get(row.remote.id) : undefined) ??
      providerDraftsByLocalId.get(row.id);
    if (remote) providerDrafts.delete(remote.id);
    const localInput = providerDraftWrite(row);
    const changed = Boolean(remote && (
      row.composer.remoteDraftConflict ||
      (row.remote ? remote.revision !== row.remote.revision && row.syncedAt !== row.updatedAt
        : !localInput || !sameProviderDraft(remote, localInput))
    ));
    const useRemote = Boolean(remote && !changed && row.syncedAt === row.updatedAt &&
      remote.revision !== row.remote?.revision && !row.composer.retryPayload);
    draftRows.push({ id: row.id, local: useRemote ? undefined : row, localBase: row, remote, changed });
  }
  for (const remote of providerDrafts.values()) draftRows.push({ id: 'provider:' + remote.id, remote });
  draftRows.sort((a, b) =>
    (b.local?.updatedAt ?? (b.remote?.updatedAt ?? 0) * 1000) - (a.local?.updatedAt ?? (a.remote?.updatedAt ?? 0) * 1000));
  const draftQuery = query.trim().toLowerCase();
  const visibleDrafts = draftRows.filter(({ local, remote }) =>
    [local?.composer.draft?.name, local?.composer.draft?.to, local?.composer.draft?.body,
      remote?.content.subject, remote?.content.text, remote?.content.to.map((p) => p.email).join(' ')]
      .some((value) => value?.toLowerCase().includes(draftQuery)),
  );

  const persistDraft = useCallback(async (spec: LiveMailComposerSpec, expectedIntent?: string) => {
    const mailbox = spec.localDraftMailbox;
    const id = spec.localDraftId;
    if (!id || !mailbox || accountEmail !== currentDraftOwner.current) return;
    const store = localMailDraftStore(accountEmail, mailbox);
    let savedVersion: number | undefined;
    await store.update(id, (previous) => {
      if (expectedIntent) {
        if (previous?.composer.retryPayload?.requestKey !== expectedIntent) return undefined;
      } else if (previous?.composer.retryPayload || previous?.updatedAt !== spec.localDraftUpdatedAt) {
        return undefined;
      }
      const source = (spec.retryPayload as (MailSendRequest & { draft?: MailDraftSendSource }) | undefined)?.draft;
      const knownRemote = previous?.remote ?? spec.remoteDraftVersion;
      if (source && (source.id !== knownRemote?.id || source.revision !== knownRemote?.revision)) return undefined;
      savedVersion = Math.max(Date.now(), (previous?.updatedAt ?? 0) + 1);
      return {
        ...previous, id, updatedAt: savedVersion,
        remote: knownRemote,
        composer: {
          ...spec,
          localDraftUpdatedAt: savedVersion,
          remoteDraftConflict: spec.remoteDraftConflict || previous?.composer.remoteDraftConflict,
        },
      };
    });
    if (savedVersion === undefined) {
      if (expectedIntent) return;
      throw Object.assign(new Error('本机草稿已在别处更改。请重新打开草稿，避免覆盖其他修改。'), { draftConflict: true });
    }
    if (accountEmail !== currentDraftOwner.current) return;
    setDraftRevision((revision) => revision + 1);
    setDraftFeedback({ id, text: '已保存到本机' });
    const key = JSON.stringify([accountEmail, mailbox, id]);
    clearTimeout(draftTimers.current.get(key));
    draftTimers.current.delete(key);
    if (spec.retryPayload || spec.remoteDraftConflict || !writableDraftMailboxes.current.has(mailbox)) return savedVersion;
    const session = getCacheSessionGeneration();
    const cacheKey = ['volatile-mail-drafts', getMemoryCacheScope(), accountEmail, mailbox] as const;
    draftTimers.current.set(key, setTimeout(() => {
      draftTimers.current.delete(key);
      const task = (draftWork.current.get(key) ?? Promise.resolve()).then(async () => {
        if (session !== getCacheSessionGeneration() || accountEmail !== currentDraftOwner.current) return;
        const latest = await store.get(id);
        const input = latest && providerDraftWrite(latest);
        if (!latest || latest.updatedAt !== savedVersion || !input || !writableDraftMailboxes.current.has(mailbox)) return;
        try {
          const remote = await saveProviderMailDraft(mailbox, input);
          if (session !== getCacheSessionGeneration() || accountEmail !== currentDraftOwner.current) return;
          const synced = sameProviderDraft(remote, input);
          await store.update(id, (row) => {
            if (!row || row.composer.retryPayload || row.composer.draftEditorId !== latest.composer.draftEditorId) return undefined;
            return {
              ...row,
              composer: { ...row.composer, remoteDraftConflict: !synced },
              remote: { id: remote.id, revision: remote.revision },
              remoteEditorId: latest.composer.draftEditorId,
              syncedAt: synced ? latest.updatedAt : undefined,
              syncWarning: !synced,
            };
          });
          // Do not let a slow response replace the newer editor or show success for it.
          if ((await store.get(id))?.updatedAt === latest.updatedAt) {
            setDraftFeedback({ id, text: synced ? '草稿已同步' : '邮箱有不同版本，已保留本机草稿' });
          }
        } catch (error) {
          if (session !== getCacheSessionGeneration() || accountEmail !== currentDraftOwner.current) return;
          const code = (error as { code?: string })?.code;
          await store.update(id, (row) => row?.updatedAt === latest.updatedAt && !row.composer.retryPayload ? {
            ...row, syncWarning: true,
            composer: { ...row.composer, remoteDraftConflict: code === 'mail_draft_conflict' },
          } : undefined);
          setDraftFeedback({ id, text: code === 'mail_draft_conflict'
            ? '邮箱草稿已更改，已保留本机草稿' : '已保存到本机，未能同步到邮箱' });
        } finally {
          if (session === getCacheSessionGeneration()) {
            setDraftRevision((revision) => revision + 1);
            void appQueryClient.invalidateQueries({ queryKey: cacheKey });
          }
        }
      }).catch(() => {});
      draftWork.current.set(key, task);
      void task.then(() => { if (draftWork.current.get(key) === task) draftWork.current.delete(key); });
    }, 500));
    return savedVersion;
  }, [accountEmail]);

  async function checkProviderDraftBeforeSend(spec: LiveMailComposerSpec): Promise<MailDraftSendSource> {
    if (!spec.localDraftId || !spec.localDraftMailbox) throw new Error('无法确定草稿，邮件未发送。');
    const session = getCacheSessionGeneration();
    const mailbox = spec.localDraftMailbox;
    const key = JSON.stringify([accountEmail, mailbox, spec.localDraftId]);
    clearTimeout(draftTimers.current.get(key));
    draftTimers.current.delete(key);
    await draftWork.current.get(key);
    if (session !== getCacheSessionGeneration() || accountEmail !== currentDraftOwner.current) {
      throw new Error('登录已切换，邮件未发送。请重新打开草稿。');
    }
    const local = await localMailDraftStore(accountEmail, mailbox).get(spec.localDraftId);
    if (session !== getCacheSessionGeneration() || accountEmail !== currentDraftOwner.current) {
      throw new Error('登录已切换，邮件未发送。请重新打开草稿。');
    }
    if (local?.composer.retryPayload || local?.updatedAt !== spec.localDraftUpdatedAt) {
      throw new Error('本机草稿已在别处更改，请重新打开草稿。');
    }
    if (spec.remoteDraftConflict || local?.composer.remoteDraftConflict) {
      throw new Error('邮箱里的草稿已更改，邮件未发送。请先到草稿页查看邮箱版本。');
    }
    const source = { localId: spec.localDraftId, mailbox };
    const remote = local?.remoteEditorId && local.remoteEditorId === spec.draftEditorId
      ? local.remote : spec.remoteDraftVersion;
    if (local?.remote && (!remote || local.remote.id !== remote.id || local.remote.revision !== remote.revision)) {
      throw new Error('邮箱里的草稿已更新，请重新打开草稿。');
    }
    if (!remote) return source;
    if (spec.accountId !== mailbox) throw new Error('已同步的邮箱草稿不能切换发件账号。');
    let current;
    try {
      current = await readProviderMailDraftVersion(mailbox, remote.id);
    } catch (error) {
      if ((error as { code?: string })?.code === 'provider_not_found') {
        throw new Error('邮箱里的草稿已不存在，可能已发送。请先查看「已发送」。');
      }
      throw new Error('未能核对邮箱草稿，邮件未发送。请稍后重试。');
    }
    if (session !== getCacheSessionGeneration() || accountEmail !== currentDraftOwner.current) {
      throw new Error('登录已切换，邮件未发送。请重新打开草稿。');
    }
    if (current.readOnly || current.revision !== remote.revision) {
      throw new Error('邮箱里的草稿已更改，邮件未发送。请先到草稿页查看邮箱版本。');
    }
    return { ...source, ...remote };
  }

  const removeLocalDraft = useCallback(async (
    mailbox: string, id: string, remote?: MailDraft, localOnly = false,
  ) => {
    const session = getCacheSessionGeneration();
    const key = JSON.stringify([accountEmail, mailbox, id]);
    clearTimeout(draftTimers.current.get(key));
    draftTimers.current.delete(key);
    try {
      await draftWork.current.get(key);
      if (session !== getCacheSessionGeneration()) return;
      const store = localMailDraftStore(accountEmail, mailbox);
      const local = await store.get(id);
      if (local?.composer.retryPayload) {
        notify.warning({ title: '此草稿的发送结果待确认，请先查看发送状态。' });
        return;
      }
      const attached = localOnly ? undefined : remote
        ? { id: remote.id, revision: remote.revision } : local?.remote;
      if (attached) {
        try {
          await discardProviderMailDraft(mailbox, attached);
        } catch {
          notify.warning({ title: '未能移除邮箱草稿，已保留本机版本。请先检查邮箱里的草稿。' });
          return;
        }
      }
      if (session !== getCacheSessionGeneration()) return;
      if (local) await store.removeIf(id, (current) => current.updatedAt === local.updatedAt && !current.composer.retryPayload);
      setDraftRevision((revision) => revision + 1);
      void appQueryClient.invalidateQueries({ queryKey: remoteDraftKey(mailbox) });
    } catch {
      notify.error({ title: '未能移除本机草稿，请重试。' });
    }
  }, [accountEmail, remoteDraftKey]);

  const removeSentDraft = useCallback(async (spec: LiveMailComposerSpec) => {
    const intent = spec.retryPayload?.requestKey;
    if (!spec.localDraftMailbox || !spec.localDraftId || !intent || accountEmail !== currentDraftOwner.current) return;
    // Nylas Draft DELETE is unconditional: it could erase an external edit
    // between a revision read and the delete. Server projects exact sent-copy
    // matches; only remove the exact locally checkpointed intent here.
    const store = localMailDraftStore(accountEmail, spec.localDraftMailbox);
    try {
      if (!await store.removeIf(spec.localDraftId, (current) => current.composer.retryPayload?.requestKey === intent)) return;
      if (accountEmail !== currentDraftOwner.current) return;
      setDraftRevision((revision) => revision + 1);
      void appQueryClient.invalidateQueries({ queryKey: remoteDraftKey(spec.localDraftMailbox) });
      setComposer((active) => active?.retryPayload?.requestKey === intent ? null : active);
    } catch {
      notify.error({ title: '确认发送后未能移除本机草稿，请刷新后查看。' });
    }
  }, [accountEmail, remoteDraftKey]);

  const reconcileSentDrafts = useCallback((sender: string, jobs: ReadonlySet<string>, signal: AbortSignal) => {
    const generation = getCacheSessionGeneration();
    const active = () => !signal.aborted && generation === getCacheSessionGeneration() &&
      accountEmail === currentDraftOwner.current;
    void (async () => {
      for (const mailbox of connectedDraftMailboxes.current) {
        if (!active()) return;
        const rows = await localMailDraftStore(accountEmail, mailbox).list().catch(() => []);
        for (const { composer: draft } of rows) {
          if (!active()) return;
          const intent = draft.retryPayload?.requestKey;
          if (!intent || draft.accountId !== sender) continue;
          const status = await readNylasSendStatus(intent, signal).catch(() => null);
          if (active() && status?.state === 'sent' && jobs.has(status.jobId)) {
            await removeSentDraft(draft);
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
  const openThread = (thread: LiveThreadItem) => {
    if (!account) return;
    setOpened({ ...thread, account: account.id });
    if (isMailThreadId(thread.id)) enterMailThread(thread.id);
  };

  async function openMailDraft(row: typeof draftRows[number]) {
    if (!mailboxId || sendQueue.hasPending()) {
      notify.info({ title: '请先等待邮件发送完成或撤销发送。' });
      return;
    }
    openDraftAttempt.current?.abort();
    const attempt = new AbortController();
    openDraftAttempt.current = attempt;
    const generation = getCacheSessionGeneration();
    const current = () => !attempt.signal.aborted && generation === getCacheSessionGeneration()
      && activeDraftMailbox.current === mailboxId && currentDraftOwner.current === accountEmail;
    const navigateToDraftThread = (thread?: string | null) => {
      if (thread && isMailThreadId(thread)) enterMailThread(thread);
    };
    if (row.remote && draftSendLabel(row.remote.sendState) && !row.local?.composer.retryPayload) {
      navigateToDraftThread(row.remote.thread);
      setReadOnlyDraft(row.remote);
      return;
    }
    if (row.local) {
      let latest: StoredMailDraft | undefined;
      try {
        latest = await localMailDraftStore(accountEmail, mailboxId).get(row.local.id);
      } catch {
        if (current()) notify.error({ title: '无法读取本机草稿，请重试。' });
        return;
      }
      if (!current()) return;
      if (latest?.updatedAt !== row.local.updatedAt) {
        setDraftRevision((revision) => revision + 1);
        notify.warning({ title: '本机草稿已在别处更改，请重新打开。' });
        return;
      }
      const item = { ...latest.composer, localDraftUpdatedAt: latest.updatedAt, remoteDraftVersion: latest.remote };
      if (!accounts.some(({ id }) => id === item.accountId)) {
        notify.warning({ title: '原发件邮箱未连接，草稿仍保存在本机。' });
        return;
      }
      navigateToDraftThread(item.thread);
      setDraftFeedback({ id: row.local.id, text: row.changed
        ? '邮箱里的版本有变动，正在查看本机草稿。'
        : row.local.syncedAt === row.local.updatedAt ? '草稿已同步' : '已保存到本机' });
      setComposer({ ...item, remoteDraftConflict: row.changed || item.remoteDraftConflict });
      return;
    }
    const remote = row.remote;
    if (!remote) return;
    if (remote.readOnly) {
      navigateToDraftThread(remote.thread);
      setReadOnlyDraft(remote);
      return;
    }
    let original: LiveMailOriginalMessage | undefined;
    if (remote.replyMessage && remote.thread) {
      try {
        const { message } = await readNylasComposeOriginal(mailboxId, remote.thread, remote.replyMessage, attempt.signal);
        original = { ...message, timestamp: message.timestamp ?? null };
      } catch {
        if (!current()) return;
        navigateToDraftThread(remote.thread);
        setReadOnlyDraft(remote);
        return;
      }
    }
    if (!current()) return;
    const item = resumeProviderDraft(remote, mailboxId, original);
    if (!item || !item.localDraftId) {
      setReadOnlyDraft(remote);
      return;
    }
    try {
      const latestRemote = await readProviderMailDraftVersion(mailboxId, remote.id, attempt.signal);
      if (!current()) return;
      if (latestRemote.revision !== remote.revision || latestRemote.readOnly) {
        void upstream.refetch();
        notify.warning({ title: '邮箱草稿已更改，请重新打开。' });
        return;
      }
      let accepted = false;
      await localMailDraftStore(accountEmail, mailboxId).update(item.localDraftId, (previous) => {
        if (previous?.updatedAt !== row.localBase?.updatedAt ||
          (previous && (previous.composer.retryPayload || previous.syncedAt !== previous.updatedAt))) return undefined;
        accepted = true;
        const now = Math.max(Date.now(), (previous?.updatedAt ?? 0) + 1);
        item.localDraftUpdatedAt = now;
        return { id: item.localDraftId!, composer: item, updatedAt: now, syncedAt: now,
          remote: { id: remote.id, revision: remote.revision } };
      });
      if (!accepted) {
        if (current()) notify.warning({ title: '本机草稿刚刚更新。请在草稿列表比较两个版本。' });
        return;
      }
    } catch {
      if (!current()) return;
      notify.error({ title: '无法保存本机副本，请重试。邮箱草稿没有改动。' });
      return;
    }
    if (!current()) return;
    navigateToDraftThread(remote.thread);
    setDraftFeedback({ id: item.localDraftId, text: '草稿已同步' });
    setComposer(item);
  }

  const finishSent = useCallback(
    ({ accountId, thread, archived }: { accountId: string; thread?: string; archived: boolean }) => {
      setSentNotice(true);
      void invalidateMailAfterSend(accountId, thread);
      if (archived && thread) {
        setOpened((current) => (current?.id === thread ? null : current));
        if (readMailThreadRoute() === thread) navigateTo(mailLocation(null), { replace: true });
      }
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

  const watchSend = useCallback((
    pendingComposer: LiveMailComposerSpec,
    payload: MailSendRequest,
    accountId: string,
    initial: { jobId: string; undoUntil?: string | null },
    notificationId?: string,
  ) => {
    const editableDraft = { ...pendingComposer, accountId, retryPayload: undefined, sendError: undefined };
    const { jobId } = initial;
    const generation = getCacheSessionGeneration();
    const sameSession = () => generation === getCacheSessionGeneration() &&
      accountEmail === currentDraftOwner.current;
    const id = notificationId ?? `mail-outbox:${jobId}`;
    const archivePending = 'mail_sent_archive_pending';
    const archiveFailed = 'mail_sent_archive_failed';
    const remainingMs = Math.max(0, (Date.parse(initial.undoUntil ?? '') || 0) - Date.now());
    const controller = new AbortController();
    const showDraftRecoveryError = () => notify.error({ title: '未能更新本地草稿，请刷新后再查看发送状态。' });
    const restoreReleasedDraft = async () => {
      const restoredAt = await persistDraft(editableDraft, payload.requestKey);
      if (restoredAt !== undefined) editableDraft.localDraftUpdatedAt = restoredAt;
      return restoredAt !== undefined;
    };

    const reportConfirmedSend = (errorCode?: string | null) => {
      const archived = payload.archiveAfterSend === true && !errorCode;
      if (errorCode === archiveFailed || errorCode === archivePending) {
        notify.warning({ id, action: undefined, title: '邮箱服务已受理，归档尚未确认' });
      } else {
        notify.success({ id, action: undefined, title: archived ? '发送已受理，原邮件已归档' : '邮箱服务已受理' });
      }
      void removeSentDraft(pendingComposer);
      finishSent({ accountId, thread: pendingComposer.thread, archived });
    };

    async function pollStatus() {
      const deadline = Date.now() + 90_000;
      let delay = 700;
      let archivePendingAt = 0;
      while (Date.now() < deadline && !controller.signal.aborted && sameSession()) {
        let status;
        try {
          status = await readNylasSendStatus(jobId, controller.signal);
          delay = 700;
        } catch {
          if (controller.signal.aborted) break;
          delay = Math.min(delay * 2, 5_000);
        }
        if (status?.state === 'sent') {
          if (status.errorCode !== archivePending) return status;
          archivePendingAt ||= Date.now();
          if (Date.now() - archivePendingAt >= 20_000) return status;
        } else if (status && ['cancelled', 'failed', 'unconfirmed'].includes(status.state)) {
          return status;
        }
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      return null;
    }

    function showCheckAgain(state: 'unconfirmed' | 'pending') {
      notify.warning({
        id,
        event: 'mailSendFailed',
        source: 'mail',
        duration: Infinity,
        title: state === 'pending' ? '发送状态待确认' : '暂未确认邮件已发送',
        description: '请先查看「已发送」。检查状态不会重新提交邮件。',
        action: {
          label: '查看状态',
          onClick: () => {
            notify.dismiss(id);
            watchSend(pendingComposer, payload, accountId, { jobId });
          },
        },
      });
    }

    const undo = sendQueue.schedule({
      key: payload.requestKey,
      delay: remainingMs,
      draft: editableDraft,
      send: pollStatus,
      onStart: () => {
        notify.loading({ id, event: 'mailSending', source: 'mail', title: '正在确认发送状态…', action: undefined });
      },
      onSuccess: (status) => {
        if (!sameSession()) return;
        invalidateOutboxHistory();
        if (status?.state === 'sent') {
          reportConfirmedSend(status.errorCode);
        } else if (status?.state === 'cancelled' || status?.state === 'failed') {
          void restoreReleasedDraft().then((restored) => {
            if (status.state === 'failed') {
              notify.error({
                id,
                event: 'mailSendFailed',
                source: 'mail',
                duration: Infinity,
                title: status.errorCode === 'provider_limit' ? '邮箱服务限流，邮件未发送' : '邮件未发送',
                description: '草稿已保留，可检查后重新发送。',
                action: restored
                  ? { label: '打开草稿', onClick: () => setComposer((current) => current ?? editableDraft) }
                  : undefined,
              });
            } else {
              notify.info({ id, source: 'mail', title: '已撤销发送', action: undefined });
            }
          }, showDraftRecoveryError);
        } else {
          showCheckAgain(status?.state === 'unconfirmed' ? 'unconfirmed' : 'pending');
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
            if (!sameSession()) return;
            void cancelNylasSend(jobId)
              .then(async (result) => {
                if (!sameSession()) return;
                if (result.cancelled) {
                  invalidateOutboxHistory();
                  const restored = await restoreReleasedDraft().catch(() => {
                    showDraftRecoveryError();
                    return false;
                  });
                  if (restored) undo(true);
                  controller.abort();
                  notify.info({ id, source: 'mail', title: '已撤销发送', action: undefined });
                } else {
                  notify.info({ id, source: 'mail', title: '发送已开始，无法撤销', action: undefined });
                }
              })
              .catch(() => notify.error({ source: 'mail', title: '撤销结果待确认，请查看发送状态。' }));
          },
        },
      });
    } else {
      notify.loading({ id, event: 'mailSending', source: 'mail', title: '正在确认发送状态…', action: undefined });
    }
  }, [accountEmail, finishSent, persistDraft, removeSentDraft, sendQueue]);

  // A saved client intent is a recovery pointer, never an instruction to send.
  // Use GET even if the original POST response (including its job ID) was lost.
  useEffect(() => {
    if (!accountEmail || !mailboxId) return;
    const controller = new AbortController();
    void localMailDraftStore(accountEmail, mailboxId).list().then(async (drafts) => {
      for (const { composer: item } of drafts) {
        if (controller.signal.aborted) break;
        const payload = item.retryPayload;
        if (!payload || !item.accountId) continue;
        const status = await readNylasSendStatus(payload.requestKey, controller.signal).catch(() => null);
        if (status && !controller.signal.aborted) watchSend(item, payload, item.accountId, status);
      }
    }).catch(() => { /* Draft storage errors are reported on the Drafts page. */ });
    return () => controller.abort();
  }, [accountEmail, mailboxId, watchSend]);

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
    const spec = { ...pendingComposer, accountId, draft: pendingComposer.draft ?? draft, retryPayload: payload };
    if (checkOnly) {
      const accepted = await readNylasSendStatus(payload.requestKey).catch(async (error: unknown) => {
        if (getErrorInfo(error).code !== 'not_found' || !sameSession()) throw error;
        const result = await releaseNylasSend(accountId, payload.requestKey);
        if (!sameSession()) throw new Error('登录已切换，请重新打开草稿。');
        if (!result.released) return readNylasSendStatus(payload.requestKey);
        const restoredAt = await persistDraft({ ...spec, retryPayload: undefined, sendError: undefined }, payload.requestKey);
        if (restoredAt === undefined) throw new Error('本机草稿已更新，请重新打开。');
        return { restoredAt };
      });
      if (!sameSession()) return undefined;
      if ('restoredAt' in accepted) return accepted.restoredAt;
      if (!accepted.jobId) throw new Error('无法读取发送任务。');
      invalidateOutboxHistory();
      setComposer(null);
      watchSend(spec, payload, accountId, { ...accepted, jobId: accepted.jobId });
      return undefined;
    }

    const notifyId = `mail-send:${payload.requestKey}`;
    const recipientSummary = payload.to
      .map((entry) => entry.name || entry.email)
      .filter(Boolean)
      .join('、') || undefined;
    setComposer(null);
    notify.loading({
      id: notifyId,
      event: 'mailSending',
      source: 'mail',
      title: '正在发送邮件…',
      description: recipientSummary,
    });

    void sendNylasMessage(accountId, { ...payload, delaySeconds: seconds })
      .then((accepted) => {
        if (!sameSession()) return;
        if (!accepted.jobId) throw new Error('无法读取发送任务。');
        invalidateOutboxHistory();
        watchSend(spec, payload, accountId, { ...accepted, jobId: accepted.jobId }, notifyId);
      })
      .catch(async (cause: unknown) => {
        if (!sameSession()) return;
        const info = getErrorInfo(cause);
        if (isMailSendRejectedBeforeEnqueue(info.code)) {
          let reopenSpec: LiveMailComposerSpec = spec;
          try {
            const releasedAt = await persistDraft(
              { ...spec, retryPayload: undefined, sendError: undefined },
              payload.requestKey,
            );
            if (releasedAt !== undefined) {
              reopenSpec = {
                ...spec,
                localDraftUpdatedAt: releasedAt,
                retryPayload: undefined,
                sendError: undefined,
              };
            }
          } catch {
            // Keep checkpointed spec so user can still inspect without losing draft.
          }
          notify.error({
            id: notifyId,
            event: 'mailSendFailed',
            source: 'mail',
            duration: Infinity,
            title: '邮件未发送',
            description: info.message || '草稿已保留，可检查后重新发送。',
            action: {
              label: '打开草稿',
              onClick: () => setComposer((current) => current ?? reopenSpec),
            },
          });
          return;
        }
        notify.warning({
          id: notifyId,
          event: 'mailSendFailed',
          source: 'mail',
          duration: Infinity,
          title: '未能确认发送结果',
          description: '草稿已保留，查看状态不会重复发信。',
          action: {
            label: '查看状态',
            onClick: () => setComposer((current) => current ?? spec),
          },
        });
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
    return renderEmpty ? (
      <>{renderEmpty('暂无已授权邮箱。')}</>
    ) : (
      <MailState
        title="还没有连接邮箱"
        action={
          <Button type="button" variant="outline" onClick={goSettings}>
            前往邮箱连接
          </Button>
        }
      />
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
          setSentNotice(false);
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
          setComposer(null);
          setReadOnlyDraft(null);
          setSentNotice(false);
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
          <div className="mx-scroll workspace-split-scroll mx-message-list workspace-pane-inset">
            {currentDrafts?.error && <MailState title="无法读取本机草稿" action={
              <Button type="button" variant="outline" onClick={() => {
                setDraftRevision((revision) => revision + 1);
              }}>重试</Button>
            } />}
            {upstream.isError && <MailState title="暂时无法读取邮箱草稿" action={
              <Button type="button" variant="outline" onClick={() => void upstream.refetch()}>重试</Button>
            } />}
            {!draftRows.length && (!currentDrafts || upstream.isLoading) && <MailLoading fillList />}
            {visibleDrafts.map((row) => {
              const draft = row.local?.composer.draft;
              const remote = row.remote;
              const title = (draft?.name ?? remote?.content.subject)?.trim() || '（无主题）';
              const from = (draft?.to ?? remote?.content.to.map(({ name, email }) => name || email).join('、')) || '无收件人';
              const time = row.local ? Math.floor(row.local.updatedAt / 1000) : remote?.updatedAt;
              const body = draftSendLabel(remote?.sendState) ?? (row.changed ? '本机草稿 · 邮箱版本不同'
                : remote?.readOnly ? '在原邮箱继续编辑'
                  : row.local?.syncWarning ? '已保存到本机，未能同步到邮箱'
                    : draft?.body ?? remote?.content.text);
              return <div key={row.id} className="flex items-center">
                <div className="min-w-0 flex-1">
                  <MailListRow
                    readOnly
                    message={{ id: row.id, name: title, folder, from, body, ...dateFields(time) }}
                    unread={false}
                    count={1}
                    hasAttachments={Boolean(draft?.files.length || remote?.hasAttachments)}
                    onOpen={() => void openMailDraft(row)}
                    onAction={() => {}}
                  />
                </div>
                {row.changed && remote && <Button type="button" variant="ghost" aria-label={`查看邮箱版本：${title}`}
                  onClick={() => setReadOnlyDraft(remote)}>邮箱版本</Button>}
                {!row.local?.composer.retryPayload && (!remote?.readOnly || row.local) && <Button type="button" variant="ghost"
                  aria-label={`${row.local && (row.changed || remote?.readOnly) ? '移除本机副本' : '删除草稿'}：${title}`}
                  onClick={() => void removeLocalDraft(account.id, row.id, remote?.readOnly ? undefined : remote,
                    Boolean(row.local && (row.changed || remote?.readOnly)))}>
                  {row.local && (row.changed || remote?.readOnly) ? '移除本机副本' : '删除'}
                </Button>}
              </div>;
            })}
            {upstream.hasNextPage && <Button type="button" variant="ghost" disabled={upstream.isFetchingNextPage}
              onClick={() => void upstream.fetchNextPage()}>
              {upstream.isFetchingNextPage ? '正在加载' : '加载更多草稿'}
            </Button>}
            {draftRows.length > 0 && !visibleDrafts.length && <MailState title="没有匹配的草稿" />}
            {currentDrafts && !currentDrafts.error && !upstream.isError && !upstream.isLoading && !draftRows.length &&
              <MailState centered media={<EmptyTrayIllustration />}
                title={folderEmptyCopy.草稿.title} description={folderEmptyCopy.草稿.description} />}
          </div>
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
          onCompose={(next) => {
            setSentNotice(false);
            setComposer({ ...next, accountId: account.id });
          }}
          sentNotice={sentNotice}
          sendFailures={sendFailures}
          onOpenFailedAttempt={openOutboxHistory}
          remoteImages={remoteImages}
          blockTrackers={blockTrackers}
          showTracking={showTracking}
          showUnreadDot={showUnreadCount}
          blockedSenders={blockedSenders}
          onUpdateBlockedSenders={onUpdateBlockedSenders}
        />
      )}
      {readOnlyDraft && (
        <Modal title={readOnlyDraft.content.subject || '（无主题）'} close={() => setReadOnlyDraft(null)} width="wide">
          <p>{draftSendLabel(readOnlyDraft.sendState) ?? '此草稿只能在原邮箱继续编辑。'}</p>
          <p>{readOnlyDraft.content.to.map(({ name, email }) => name || email).join('、')}</p>
          {readOnlyDraft.content.text && <p className="whitespace-pre-wrap">{readOnlyDraft.content.text}</p>}
          {readOnlyDraft.hasAttachments && <p>此草稿包含附件。</p>}
        </Modal>
      )}
      {composer && composerAccount && (
        <LiveMailComposer
          key={composer.localDraftId ?? `${composer.kind}:${composer.accountId ?? ''}`}
          account={composerAccount}
          accounts={accounts}
          composer={composer}
          trackingRequested={showTracking}
          replyMode={sendPreferences?.defaultReplyMode ?? 'reply'}
          defaultSendArchive={sendPreferences?.autoArchiveOnSend !== false}
          undoSendSeconds={sendPreferences?.undoSendSeconds ?? 5}
          onClose={() => setComposer(null)}
          draftMailbox={account.id}
          onPersistDraft={persistDraft}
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
  if (!canUseNylasEndpoint()) {
    return (
      <MailState
        title="当前入口不支持真实邮件"
        description="请使用安全连接打开邮件。"
      />
    );
  }
  return (
    <LocalInbox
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
