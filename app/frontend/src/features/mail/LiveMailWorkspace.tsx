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
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { toast } from 'sonner';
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
  mergeHeadPageIntoInfiniteData,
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
} from '@/lib/query-client';
import { ariaShortcut, mailNavigationBindings } from '@/lib/shortcuts/bindings';
import { useMailNavigationKeys } from './useMailNavigationKeys';
import { useLiveMailTotal } from './useLiveMailCount';
import {
  useMailSendQueue,
  useMailSyncStatus,
  useWatchMailSyncAccounts,
} from './MailSyncProvider';
import { isSyncInProgress, lastSyncTimestamp } from './mail-sync-status';
import { MailSyncStatus } from './MailSyncStatus';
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
  readNylasMessage,
  readNylasInlineImage,
  readNylasAttachment,
  nylasPdfPreviewHref,
  cancelNylasSend,
  mergeNylasMailConversations,
  readNylasMailConversationMeta,
  readNylasRawMessage,
  readNylasSendStatus,
  renameNylasMailConversation,
  sendNylasMessage,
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
import { useMailSource } from './use-mail-source';
import { resolveMailBlockSender, type ResolvedBlockSender } from './mail-block-sender';
import { MailDetailActions, MailThreadHeader } from './MailDetailActions';
import { MailConversationPopover } from './MailConversationPopover';
import { MailConversationMergeDialog } from './MailConversationMergeDialog';
import { MailReaderDocument } from './MailReaderDocument';
import { MailFiles } from './MailMessageMeta';
import {
  LiveMailComposer,
  type LiveMailComposerSpec,
  type LiveMailOriginalMessage,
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
import {
  useCachedNylasMailAccounts,
  type MailPreferences,
  type MailPreferencesPatch,
} from './useAccountMailPreferences';
import type { MailComposeDraft } from './MailComposeForm';
import './mail-workspace.css';

type LiveThreadItem = MailThread;
type LiveMessageDetail = MailMessageDetail;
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
    description: '您已开始撰写但尚未发送的邮件将显示在此处（仅保存在当前浏览器，不同步至邮箱服务）。',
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
  const html = loaded?.body ?? message.html ?? '';
  const cidContents = JSON.stringify(
    (loaded?.inlineIds ?? message.inlineIds ?? [])
      .filter((id) => html.includes('cid:' + id) || html.includes('cid:<' + id + '>'))
      .slice(0, 6),
  );
  const pendingInlineIds = useMemo(() => JSON.parse(cidContents) as string[], [cidContents]);
  useEffect(() => {
    const cids = pendingInlineIds;
    if (!cids.length) return;
    const controller = new AbortController();
    void (async () => {
      for (const cid of cids) {
        if (controller.signal.aborted) return;
        try {
          const { url } = (await readNylasInlineImage(
            account,
            thread,
            message.id,
            cid,
            controller.signal,
          )) as { url: string };
          if (!controller.signal.aborted) setInline((current) => ({ ...current, [cid]: url }));
        } catch {
          if (!controller.signal.aborted) setInline((current) => ({ ...current, [cid]: null }));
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
      loadAttachment={(id, signal) => readNylasAttachment(account, thread, message.id, id, signal)}
      pdfPreviewHref={(id) => nylasPdfPreviewHref(account, thread, message.id, id)}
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
  setUnread: (thread: BaseThread, unread: boolean) => Promise<void>;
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
        toast.success('会话已归并。');
        await invalidateConversationQueries();
      } catch (err: unknown) {
        toast.error(getErrorInfo(err).message);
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
        toast.success(res.dissolved ? '已解除关联并恢复独立线程。' : '已解除该线程关联。');
        await invalidateConversationQueries();
      } catch (err: unknown) {
        toast.error(getErrorInfo(err).message);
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
      toast.success('已拆分内部会话，各原始线程已恢复独立展示。');
      await invalidateConversationQueries();
    } catch (err: unknown) {
      toast.error(getErrorInfo(err).message);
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
        toast.success(customSubject ? '已更新内部会话标题。' : '已恢复默认邮件标题。');
        await invalidateConversationQueries();
      } catch (err: unknown) {
        toast.error(getErrorInfo(err).message);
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
  // Mark only after a visible reader has content. Do not undo a manual
  // mark-unread while the same thread visit is still open.
  const readThisVisit = useRef(false);
  const hasMessages = messages.length > 0;
  useEffect(() => {
    if (readThisVisit.current || !canWrite || !hasMessages || page.error) return;
    const markViewed = () => {
      if (readThisVisit.current || document.visibilityState !== 'visible') return;
      readThisVisit.current = true;
      if (thread.unread) void setUnread(thread, false);
    };
    markViewed();
    document.addEventListener('visibilitychange', markViewed);
    return () => document.removeEventListener('visibilitychange', markViewed);
  }, [thread, canWrite, hasMessages, page.error, setUnread]);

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
      const { message: original } = (await readNylasMessage(
        account,
        targetThreadId,
        message.id,
        controller.signal,
      )) as { message: LiveMessageDetail };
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
      className="mx-letter mx-thread-letter workspace-content-width"
      data-content-width="reading"
    >
      <MailDetailActions
        readOnly
        message={{
          ...thread,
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
          else if (action === 'unread') void setUnread(thread, !thread.unread);
          else if (action === 'trash') void onTrash?.(thread);
          else if (action === 'archive') void onArchive?.(thread);
          else void respond(action);
        }}
      />
      <MailThreadHeader
        title={convMetaQuery.data?.customSubject || subject(thread)}
        message={{ ...thread, star: thread.starred, folder }}
        messages={messages.map((m) => ({
          ...m,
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
          else if (action === 'unread') void setUnread(thread, !thread.unread);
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
  remoteImages?: boolean | 'manual' | 'always' | 'never';
  blockTrackers?: boolean;
  showTracking?: boolean;
  showUnreadDot?: boolean;
  archivedThreadId: string | null;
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
  remoteImages,
  blockTrackers,
  showTracking,
  showUnreadDot,
  archivedThreadId,
  blockedSenders = [],
  onUpdateBlockedSenders,
}: LiveInboxProps) {
  const [notice, setNotice] = useState('');
  const [mutationError, setMutationError] = useState('');
  const updating = useRef(new Set<string>());
  const threadOpSeq = useRef(new Map<string, number>());
  const canBlockSender = typeof onUpdateBlockedSenders === 'function';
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
  const view = liveViews.get(folder) ?? 'inbox';
  const scrollScope = `mail:${account}:${view}:${query.trim()}`;
  const inboxQueryKey = useMemo(() => queryKeys.mail.inbox(account, view), [account, view]);
  const fetchPage = useCallback<FetchLiveMailPage<LiveThreadItem, 'threads'>>(
    async (cursor, signal) =>
      (await readNylasInbox(
        account,
        cursor,
        signal,
        view as Parameters<typeof readNylasInbox>[3],
        !cursor
          ? (fresh) => {
              if (signal.aborted) return;
              const typed = fresh as LiveMailPageResponse<LiveThreadItem, 'threads'> & {
                threads: LiveThreadItem[];
              };
              appQueryClient.setQueryData(inboxQueryKey, (current: unknown) =>
                mergeHeadPageIntoInfiniteData(
                  current as Parameters<typeof mergeHeadPageIntoInfiniteData>[0],
                  typed,
                  (p) => (p as typeof typed).threads ?? [],
                  (p, items) => ({ ...(p as typeof typed), threads: items as LiveThreadItem[] }),
                  (item) => (item as LiveThreadItem).id,
                  (p) => (p as typeof typed).nextCursor ?? null,
                ),
              );
            }
          : undefined,
      )) as unknown as LiveMailPageResponse<LiveThreadItem, 'threads'> & {
        threads: LiveThreadItem[];
      },
    [account, inboxQueryKey, view],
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
      if (isInboxMailFolder(folder)) refreshTotal();
    }
  }, [
    account, view, syncMarker, syncStatus, syncInProgress, folder,
    page.pending, page.pages, page.refresh, refreshTotal,
  ]);
  useEffect(() => {
    if (archivedThreadId && isInboxMailFolder(folder)) {
      page.updateEntry(archivedThreadId, () => null);
    }
  }, [archivedThreadId, folder, page.updateEntry]);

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
    page.updateEntry(thread.id, () => null);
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
          refetchType: 'none',
        });
      }
      return true;
    } catch (error: unknown) {
      if (threadOpSeq.current.get(thread.id) === seq) {
        if (snapshotItem && snapshotIndex >= 0) {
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
      toast.error('保存屏蔽列表失败，请重试');
      return;
    }
    if (moveToSpam && thread) {
      const moved = await moveThread(thread, 'spam');
      toast.success(moved ? '已屏蔽该发件人并将当前邮件移入垃圾邮件' : '已屏蔽该发件人');
    } else {
      toast.success('已屏蔽该发件人');
    }
  }

  async function handleUnblockSender(sender: ResolvedBlockSender): Promise<void> {
    const email = sender.email;
    if (!email || !onUpdateBlockedSenders) return;
    const normalizedEmail = email.trim().toLowerCase();
    const next = blockedSenders.filter((item) => item.email?.toLowerCase() !== normalizedEmail);
    const saved = await onUpdateBlockedSenders(next);
    if (saved) toast.success('已取消屏蔽');
    else toast.error('取消屏蔽失败，请重试');
  }

  async function setUnread(thread: BaseThread, desiredUnread: boolean): Promise<void> {
    if (!canWrite || updating.current.has(thread.id) || thread.unread === desiredUnread) return;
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
      if (getCacheSessionGeneration() !== session) return;
      setMutationError('');
      patchUnread(desiredUnread);
      const { unread } = await updateNylasUnread(account, thread.id, desiredUnread);
      if (getCacheSessionGeneration() !== session) return;
      patchUnread(unread);
      void appQueryClient.invalidateQueries({ queryKey: lists, refetchType: 'none' });
    } catch (error: unknown) {
      if (getCacheSessionGeneration() !== session) return;
      patchUnread(thread.unread);
      setMutationError(getErrorInfo(error).message);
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
  const groups = useMemo(
    () => Map.groupBy(sorted, (item) => group(dateFields(item.timestamp).date)),
    [group, sorted],
  );
  const virtualRows = useMemo<VirtualListRow<LiveThreadItem>[]>(() => {
    const rows: VirtualListRow<LiveThreadItem>[] = [];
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
  const isVirtualized = sorted.length >= LIST_DEFAULTS.virtualizeThreshold;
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
          {notice || '邮件已发送'}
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
              if (await moveThread(item, 'archive')) toast.success('已归档');
            } : undefined}
            onTrash={async (item) => {
              const restoring = folder === '废纸篓';
              const ok = await moveThread(item, restoring ? 'restore' : 'trash');
              if (ok) toast.success(restoring ? '已恢复到收件箱' : '已移至废纸篓');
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
          className="mx-scroll workspace-split-scroll workspace-row-list mx-message-list workspace-pane-inset workspace-scroll-no-gutter"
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
          {!page.pending && !page.error && !waitingForRows && !sorted.length && (term || !page.cursor) && (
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
              const correspondent = mailListCorrespondent(item, address, aliases);
              return (
                <MailListRow
                  key={item.id}
                  readOnly
                  canSetUnread={canWrite}
                  canCopyThreadLink={isMailThreadId(item.id)}
                  showTracking={showTracking}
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
                    if (action === 'trash') {
                      const restoring = folder === '废纸篓';
                      const ok = await moveThread(item, restoring ? 'restore' : 'trash');
                      if (ok) toast.success(restoring ? '已恢复到收件箱' : '已移至废纸篓');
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
  const [archivedThreadId, setArchivedThreadId] = useState<string | null>(null);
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
  useEffect(() => {
    if (!mailboxId || !isDesktopRuntime()) return;
    void desktopPlatform.triggerMailSync(mailboxId).catch(() => {});
  }, [mailboxId]);
  useEffect(() => {
    if (!mailboxId) return;
    const commonViews = ['inbox', 'sent'] as const;
    const currentView = liveViews.get(folder) ?? 'inbox';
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
    mailbox: string; rows?: StoredMailDraft[]; error?: boolean;
  } | null>(null);
  const [draftRevision, setDraftRevision] = useState(0);
  const inDrafts = folder === '草稿' && !workflow && !opened && !routeId;
  useEffect(() => {
    if (!inDrafts || !mailboxId) return;
    let active = true;
    localMailDraftStore(accountEmail, mailboxId).list().then(
      (rows) => { if (active) setDraftList({ mailbox: mailboxId, rows }); },
      () => { if (active) setDraftList({ mailbox: mailboxId, error: true }); },
    );
    return () => { active = false; };
  }, [accountEmail, mailboxId, inDrafts, draftRevision]);
  const currentDrafts = draftList?.mailbox === mailboxId ? draftList : null;
  const draftQuery = query.trim().toLowerCase();
  const visibleDrafts = currentDrafts?.rows?.filter(({ composer: item }) =>
    [item.draft?.name, item.draft?.to, item.draft?.body]
      .some((value) => value?.toLowerCase().includes(draftQuery)),
  ) ?? [];

  const persistDraft = useCallback(async (spec: LiveMailComposerSpec) => {
    if (!spec.localDraftId || !spec.localDraftMailbox) return;
    await localMailDraftStore(accountEmail, spec.localDraftMailbox).put({
      id: spec.localDraftId,
      updatedAt: Date.now(),
      composer: spec,
    });
    setDraftRevision((revision) => revision + 1);
  }, [accountEmail]);

  async function removeLocalDraft(mailbox: string, id: string) {
    try {
      await localMailDraftStore(accountEmail, mailbox).remove(id);
      setDraftRevision((revision) => revision + 1);
    } catch {
      toast.error('未能移除本地草稿，请重试。');
    }
  }

  function removeSentDraft(spec: LiveMailComposerSpec) {
    if (spec.localDraftMailbox && spec.localDraftId) {
      void removeLocalDraft(spec.localDraftMailbox, spec.localDraftId);
    }
  }

  const { status: archiveStatus } = useMailSyncStatus(account?.id ?? '');
  const total = useLiveMailTotal(
    account?.id,
    archiveStatus?.enabled ? archiveStatus.lastCompletedAt : null,
  );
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

  const finishSent = useCallback(
    ({ accountId, thread, archived }: { accountId: string; thread?: string; archived: boolean }) => {
      setSentNotice(true);
      void invalidateMailAfterSend(accountId, thread);
      if (archived && thread) {
        setArchivedThreadId(thread);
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

  async function scheduleSend({
    accountId,
    payload,
    draft,
    composer: pendingComposer,
    seconds,
  }: {
    accountId: string;
    payload: MailSendRequest;
    draft: MailComposeDraft;
    composer: LiveMailComposerSpec;
    seconds: number;
  }): Promise<void> {
    const id = `mail-undo-send:${payload.requestKey}`;
    const previousDraft: LiveMailComposerSpec = { ...pendingComposer, accountId, draft };
    const reportConfirmedSend = (errorCode?: string | null) => {
      const archived = payload.archiveAfterSend === true && !errorCode;
      if (errorCode === 'mail_sent_archive_failed') {
        toast.warning('邮件已发送，但未能确认归档', { id, action: undefined });
      } else {
        toast.success(archived ? '已发送并归档' : '已成功发送', { id, action: undefined });
      }
      removeSentDraft(pendingComposer);
      finishSent({ accountId, thread: pendingComposer.thread, archived });
    };
    // Persist the send job on the server immediately so browser refresh/close cannot lose it.
    const accepted = await sendNylasMessage(accountId, {
      ...payload,
      delaySeconds: seconds,
    });
    if (accepted.sent) {
      setComposer(null);
      reportConfirmedSend(accepted.errorCode);
      return;
    }
    const jobId = accepted.jobId;
    if (!jobId) throw new Error('未能安排发送，请重试。');

    const pollSendStatus = async () => {
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        const status = await readNylasSendStatus(jobId);
        if (status.state === 'sent') return { sent: true, errorCode: status.errorCode };
        if (status.state === 'cancelled') return { cancelled: true };
        if (status.state === 'unconfirmed') {
          throw Object.assign(new Error('send_unconfirmed'), { code: status.errorCode ?? 'send_unconfirmed' });
        }
        if (status.state === 'failed') {
          throw Object.assign(new Error('send_failed'), { code: status.errorCode ?? 'send_failed' });
        }
        await new Promise((resolve) => setTimeout(resolve, 700));
      }
      throw new Error('send_unconfirmed');
    };

    const undo = sendQueue.schedule({
      key: payload.requestKey,
      delay: seconds * 1000,
      draft: previousDraft,
      send: pollSendStatus,
      onStart: () => {
        toast.loading('正在发送…', { id, action: undefined });
      },
      onSuccess: (result) => {
        if ((result as { cancelled?: boolean } | null)?.cancelled) {
          toast.dismiss(id);
          return;
        }
        reportConfirmedSend((result as { errorCode?: string | null } | null)?.errorCode);
      },
      onFailure: (_error, recover, discard) => {
        toast.error('未能确认发送结果', {
          id,
          duration: Infinity,
          description: '请先查看「已发送」。继续处理会使用同一发送编号。',
          closeButton: false,
          dismissible: false,
          onDismiss: discard,
          action: {
            label: '继续处理',
            onClick: () => {
              recover({
                ...previousDraft,
                retryPayload: payload,
                sendError: '请先查看「已发送」；再次发送会使用同一发送编号。',
              });
              toast.dismiss(id);
            },
          },
        });
      },
      onFinish: () => {
        toast.dismiss(id);
      },
    });
    if (!undo) throw new Error('未能安排发送，请重试。');
    setComposer(null);
    if (seconds > 0) {
      toast('等待发送', {
        id,
        duration: Infinity,
        description: `${seconds} 秒内可撤销`,
        action: {
          label: '撤销',
          onClick: () => {
            void cancelNylasSend(jobId)
              .then((res) => {
                if (res.cancelled && undo()) {
                  void persistDraft(previousDraft).catch(() => {
                    toast.error('未能更新已撤销发送的本地草稿。');
                  });
                  toast.dismiss(id);
                } else if (!res.cancelled) {
                  toast.info('发送已开始，无法撤销');
                }
              })
              .catch(() => {
                toast.error('未能撤销发送，请稍后查看「已发送」。');
              });
          },
        },
      });
    } else {
      toast.loading('正在发送…', { id, action: undefined });
    }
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
        canCompose={Boolean(account)}
        onCompose={() => {
          setSentNotice(false);
          setComposer({ kind: 'new', accountId: (preferredSender ?? account).id });
        }}
        folder={workflow ? null : folder}
        query={query}
        searchLabel={inDrafts ? "搜索本地草稿" : "搜索已加载邮件"}
        onSearch={(value) => {
          setQuery(value);
          closeThread();
        }}
        accounts={accounts}
        selected={account}
        onAccountChange={(id) => {
          setSelectedId(id);
          setComposer(null);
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
        showInboxClassification={classifyInbox}
        totalCount={total.count}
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
        <WorkspaceSplitMain className="mx-main" aria-label="本地草稿">
          <div className="mx-scroll workspace-split-scroll mx-message-list workspace-pane-inset">
            {!currentDrafts ? <MailLoading fillList /> : currentDrafts.error ? (
              <MailState title="无法读取本地草稿" action={
                <Button type="button" variant="outline" onClick={() => {
                  setDraftList(null);
                  setDraftRevision((revision) => revision + 1);
                }}>重试</Button>
              } />
            ) : currentDrafts.rows?.length ? (
              <>
                {visibleDrafts.map(({ id, composer: item }) => {
                  const unavailable = !accounts.some((entry) => entry.id === item.accountId);
                  return (
                    <div key={id} className="flex items-center justify-between">
                      <Button type="button" variant="ghost" disabled={unavailable}
                        onClick={() => {
                          if (sendQueue.hasPending()) {
                            toast.info('请先等待邮件发送完成或撤销发送。');
                            return;
                          }
                          setComposer(item);
                        }}
                        title={unavailable ? '原发件邮箱未连接' : undefined}
                      >
                        {item.draft?.name.trim() || '（无主题）'}
                      </Button>
                      <Button type="button" variant="ghost"
                        aria-label={`删除草稿：${item.draft?.name.trim() || '无主题'}`}
                        onClick={() => void removeLocalDraft(account.id, id)}
                      >删除</Button>
                    </div>
                  );
                })}
                {!visibleDrafts.length && <MailState title="没有匹配的本地草稿" />}
              </>
            ) : (
              <MailState
                centered
                media={<EmptyTrayIllustration />}
                title={folderEmptyCopy.草稿.title}
                description={folderEmptyCopy.草稿.description}
              />
            )}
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
          refreshTotal={total.refresh}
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
          remoteImages={remoteImages}
          blockTrackers={blockTrackers}
          showTracking={showTracking}
          showUnreadDot={showUnreadCount}
          archivedThreadId={archivedThreadId}
          blockedSenders={blockedSenders}
          onUpdateBlockedSenders={onUpdateBlockedSenders}
        />
      )}
      {composer && composerAccount && (
        <LiveMailComposer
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
