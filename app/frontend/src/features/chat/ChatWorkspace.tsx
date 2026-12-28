import { useScrollTopFade } from '@/hooks/useScrollTopFade';
import { getActiveCacheScopeKey, getCacheSessionGeneration, getUiViewState, setUiViewState } from '@/lib/query-client';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { QuickTaskDialog, type QuickTaskDraft } from '@/components/common/QuickTaskDialog';
import { createTaskAndRefresh } from '@/services/tasks';
import { SquareCheckBig } from 'lucide-react';
import {
  WorkspaceSidebarToggleButton,
  WorkspaceSplit,
  WorkspaceSplitMain,
  useWorkspaceSidebarCollapsed,
} from '@/components/common/WorkspaceSplit';
import { Button } from '@/components/ui/button';
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { Message, MessageAvatar, MessageContent } from '@/components/ui/message';
import {
  ListEmpty,
  ListError,
  ListLoadingMore,
  ListSkeleton,
  VirtualList,
} from '@/components/list';
import {
  useListKeyboard,
  useListScrollRestoration,
  useListVirtualizer,
} from '@/hooks/list';
import {
  LIST_DEFAULTS,
  shouldAutoPrefetch,
  type VirtualListRow,
} from '@/lib/list';
import { navigateTo, subscribeToPath } from '@/lib/browser-navigation';
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { ArrowLeft, Check, ChevronDown, ChevronUp, RefreshCw, Search, Star, X } from 'lucide-react';
import { WorkspaceSearch } from '@/components/common/WorkspaceField';
import {
  exampleChatHistory,
  exampleChatVisitorSession,
  loadExampleConversations,
  saveExampleConversations,
  type ChatConversationRecord,
} from '@/services/chat-example-store';
import { ChatAvatar, chatPresenceLabel } from '@/components/common/ChatAvatar';
import { ChatComposer, type ChatComposerMode, type ChatDraft } from './ChatComposer';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable';
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from '@/components/ui/message-scroller';
import {
  chatAttachmentEntry,
  chatAttachmentSelection,
  chatAttachmentStore,
  chatAttachmentSummary,
  type ChatAttachmentEntry,
} from './chat-attachments';
import { ChatMessageHistory } from './ChatMessageHistory';
import {
  chatStates,
  matchesChat,
  chatIdentity,
  chatMessages,
  findChatMessageIds,
  formatChatConversationNumber,
  type ChatReplyEntry,
} from './chat-state';
import type { ChatStateKey } from '@/lib/chat-record';
import { ChatStatusMenu } from './ChatStatusMenu';
import { ChatSidebar, type ChatNavFilter } from './ChatSidebar';
import {
  connectionIdentity,
  connectionAuthority,
  connectionPrecondition,
  socialReplyFailure,
  useSocialInboxMessages,
  type SocialInboxState,
} from './useSocialInbox';
import { chatTime } from '@/lib/chat-time';
import {
  chatReplyAttemptStorageKey,
  chatReplyFingerprint,
  loadChatReplyLedger,
  saveChatReplyLedger,
  type ChatReplyAttempt,
} from './chat-reply-attempt';
import { useDateTimeState } from '@/lib/datetime/index';
import { dayKey } from '@/lib/local-date';
import { chatChannelNames, type ChatChannelKey } from '@/config/chat-channels';
import { workspacePaths } from '@/config/page-paths';
import { requestAccountOperation, type ChatUnresolvedSendIntent, type ChatSendIntentResolution } from '@/services/http-client';
import { inspectConnectionSendIntent, markConnectionRead, resolveConnectionSendIntent, sendConnectionMessage } from '@/services/chat';
import { refreshChatConnection } from '@/services/chat/cache';
import { chatCapabilities, chatProviderLabel } from '@/services/chat/capabilities';
import { chatContactIdentity, type ChatContactContext } from '@/services/chat/contact-context';
import './chat-workspace.css';

function readChatConversationRoute(): string | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const id = params.get('conversation');
  return id && id.trim() ? id : null;
}

function chatLocation(conversationId: string | null): string {
  if (typeof window === 'undefined') return '/app/chat';
  const url = new URL(window.location.href);
  if (conversationId) url.searchParams.set('conversation', conversationId);
  else url.searchParams.delete('conversation');
  return `${url.pathname}${url.search}${url.hash}`;
}

function formatSocialHandle(handle: string | undefined, channel: string, displayName?: string): string | undefined {
  const clean = handle?.trim();
  if (!clean) return undefined;
  const bare = clean.replace(/^@/, '').toLowerCase();
  if (displayName && displayName.trim().replace(/^@/, '').toLowerCase() === bare) {
    return undefined;
  }
  if (channel !== 'whatsapp' && channel !== 'web' && !clean.startsWith('@') && !clean.startsWith('+') && !clean.includes('@')) {
    return `@${clean}`;
  }
  return clean;
}

function formatViaAccount(account: string | undefined, channel: string): string | undefined {
  const clean = account?.trim();
  if (!clean) return undefined;
  if (channel === 'instagram' && !clean.startsWith('@') && !clean.startsWith('+') && !clean.includes('@')) {
    return `@${clean}`;
  }
  return clean;
}

function readOptionalString(record: object, key: 'avatarUrl' | 'handle' | 'providerLabel'): string | undefined {
  const value = (record as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export interface ChatWorkspaceProps {
  channel: string;
  onContactChange?: (contact: ChatContactSelection | null) => void;
  showUnreadDot?: boolean;
  example?: boolean;
  inbox?: SocialInboxState;
}

type ChatContactSelection = Pick<ChatConversationRecord,
  'id' | 'channel' | 'displayNumber' | 'from' | 'name' | 'status' | 'email' | 'visitorId'
> & {
  live: boolean;
  avatarUrl?: string;
  contact?: string;
  identityScope?: string;
  integrationAccountId?: string;
  chatContext: ChatContactContext;
};

export function ChatWorkspace({
  channel,
  onContactChange,
  showUnreadDot = true,
  example = true,
  inbox,
}: ChatWorkspaceProps) {
  const [items, setItems] = useState<ChatConversationRecord[]>(() =>
    example ? loadExampleConversations() : [],
  );
  const { prefs, nowMs } = useDateTimeState();
  const today = dayKey(new Date(nowMs));
  // Keep the live inbox projection and list keys stable when display-time
  // preferences or the shared clock change. Only mounted rows need formatting.
  const liveItems = useMemo(() => {
    const accounts = new Map<string, string>();
    for (const account of inbox?.data?.accounts ?? []) {
      if (!accounts.has(account.id)) accounts.set(account.id, account.label);
    }
    return (inbox?.data?.conversations ?? []).map((row) => ({
      row,
      id: `${row.accountId}:${row.id}`,
      accountId: row.accountId,
      displayNumber: row.displayNumber,
      presence: row.presence,
      providerLabel: row.providerLabel,
      unreadCounts: row.unreadCounts,
      from: row.name,
      avatarUrl: row.participantPicture ?? undefined,
      handle: row.participantUsername ?? undefined,
      name:
        row.accountUsername ??
        accounts.get(row.accountId) ??
        chatChannelNames[row.channel as ChatChannelKey],
      channel: row.channel,
      body: row.preview,
      time: row.updatedAt,
      topic: '',
      unread: row.unread,
      status: (row.archived ? 'resolved' : 'open') as ChatStateKey,
    }));
  }, [inbox?.data]);

  const openedId = useSyncExternalStore(subscribeToPath, readChatConversationRoute);
  const [linkFailure, setLinkFailure] = useState<{ id: string; message: string } | null>(null);
  const [focusedKey, setFocusedKey] = useState<string | null>(() =>
    getUiViewState<string | null>('chat:focusedKey', null),
  );
  const [q, setQ] = useState(() => getUiViewState<string>('chat:query', ''));
  const [filter, setFilter] = useState<ChatNavFilter>(() =>
    getUiViewState<ChatNavFilter>('chat:filter', 'all'),
  );
  const [selectedAccountId, setSelectedAccountId] = useState<string>(() =>
    getUiViewState<string>('chat:accountId', 'all'),
  );
  useEffect(() => {
    setUiViewState('chat:focusedKey', focusedKey);
  }, [focusedKey]);
  useEffect(() => {
    setUiViewState('chat:query', q);
  }, [q]);
  useEffect(() => {
    setUiViewState('chat:filter', filter);
  }, [filter]);
  useEffect(() => {
    setUiViewState('chat:accountId', selectedAccountId);
  }, [selectedAccountId]);
  useEffect(() => {
    const accounts = inbox?.data?.accounts;
    if (example || !accounts || selectedAccountId === 'all' || accounts.some((a) => a.id === selectedAccountId)) return;
    const legacy = accounts.find((a) => a.legacyId === selectedAccountId);
    setSelectedAccountId(legacy?.id ?? 'all');
  }, [example, inbox?.data?.accounts, selectedAccountId]);
  const [drafts, setDrafts] = useState<Record<string, ChatDraft>>({});
  const [notice, setNotice] = useState('');
  const [fileDrafts, setFileDrafts] = useState<Record<string, ChatAttachmentEntry[]>>({});
  const [composeModes, setComposeModes] = useState<Record<string, ChatComposerMode>>({});
  const [fileNotices, setFileNotices] = useState<Record<string, string>>({});
  const [taskDialogDraft, setTaskDialogDraft] = useState<QuickTaskDraft | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useWorkspaceSidebarCollapsed(
    'getrich.chat.sidebar.collapsed',
  );
  const [busy, setBusy] = useState(false);
  const [resolutionCandidate, setResolutionCandidate] = useState<{
    draftKey: string; text: string; intent?: ChatUnresolvedSendIntent;
    localAttempt?: { requestId: string; legacyStorageKey?: string; legacyDigest?: string };
  } | null>(null);
  const [resolutionOpen, setResolutionOpen] = useState(false);
  const sending = useRef(false);
  const replyAttempts = useRef({
    generation: getCacheSessionGeneration(),
    byConversation: new Map<string, Map<string, ChatReplyAttempt>>(),
  });
  const itemsRef = useRef<ChatConversationRecord[]>(items);
  const scroll = useRef<HTMLDivElement | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);

  const sourceList: ChatConversationRecord[] = example ? items : liveItems;

  const visible = useMemo(() => {
    const statusArg: ChatStateKey | 'all' =
      filter === 'all' || filter === 'unread'
        ? 'all'
        : filter === 'archived'
          ? 'resolved'
          : filter;
    return sourceList.filter((item) => {
      if (!example && selectedAccountId !== 'all') {
        const liveAccountId = (item as { row?: { accountId: string } }).row?.accountId;
        if (liveAccountId !== selectedAccountId && !inbox?.data?.accounts.some((account) =>
          account.id === liveAccountId && account.legacyId === selectedAccountId)) return false;
      }
      if (filter === 'unread' && !item.unread) return false;
      if (statusArg !== 'all') {
        return matchesChat(item, channel, statusArg, q);
      }
      // When filter is 'all' or 'unread', match channel & query across statuses.
      return (
        matchesChat(item, channel, 'open', q) ||
        matchesChat(item, channel, 'pending', q) ||
        matchesChat(item, channel, 'resolved', q)
      );
    });
  }, [channel, example, filter, q, selectedAccountId, sourceList, inbox?.data?.accounts]);

  const loadedUnreadCount = useMemo(
    () =>
      sourceList.filter((item) => {
        if (!example && selectedAccountId !== 'all') {
          const liveAccountId = (item as { row?: { accountId: string } }).row?.accountId;
          if (liveAccountId !== selectedAccountId && !inbox?.data?.accounts.some((account) =>
          account.id === liveAccountId && account.legacyId === selectedAccountId)) return false;
        }
        return Boolean(item.unread) && (channel === 'all' || item.channel === channel);
      }).length,
    [channel, example, selectedAccountId, sourceList, inbox?.data?.accounts],
  );

  const current = useMemo<ChatConversationRecord | null>(
    () => (openedId ? (sourceList.find((x) => x.id === openedId) ??
      (!example ? liveItems.find((x) => x.row.connection?.provider === 'zernio' &&
        `${x.row.connection.providerAccountId}:${x.row.id}` === openedId) : undefined) ?? null) : null),
    [example, liveItems, openedId, sourceList],
  );
  const liveRow = useMemo(
    () =>
      example || !current
        ? undefined
        : liveItems.find((item) => item.id === current.id)?.row,
    [current, example, liveItems],
  );

  // Only fetch conversation message history when a conversation is explicitly opened!
  const history = useSocialInboxMessages(liveRow?.accountId, liveRow?.id, liveRow?.connection);
  const liveConnectionsRef = useRef(inbox?.data?.conversations);
  liveConnectionsRef.current = inbox?.data?.conversations;
  const loadingConversations = !example && Boolean(inbox?.loading && !inbox.data?.conversations.length);
  const loadingHistory = Boolean(liveRow && history.initialLoading);
  const routePrefix = openedId?.split(':', 1)[0] ?? '';
  const targetPage = !example && openedId && routePrefix ? inbox?.getConnectionPage?.(routePrefix) : undefined;
  const targetNextPageError = targetPage ? targetPage.error : inbox?.nextPageError;
  const targetRequiresRefresh = targetPage ? targetPage.requiresRefresh : inbox?.nextPageRequiresRefresh;
  const targetHasNextPage = targetPage ? targetPage.hasNextPage : Boolean(inbox?.hasNextPage);
  const selectedPage = selectedAccountId === 'all' ? undefined : inbox?.getConnectionPage?.(selectedAccountId);
  const listHasNextPage = selectedPage ? selectedPage.hasNextPage : Boolean(inbox?.hasNextPage);
  const listNextPageError = selectedPage ? selectedPage.error : inbox?.nextPageError;
  const listNextPageRequiresRefresh = selectedPage ? selectedPage.requiresRefresh : inbox?.nextPageRequiresRefresh;
  const linkError = !example && openedId && !current
    ? (linkFailure?.id === openedId ? linkFailure.message : targetNextPageError ??
      (targetPage
        ? !targetPage.loading && !targetPage.available ? '此会话所属连接未启用或不可访问，请重新检查连接。'
          : !targetPage.hasNextPage && targetPage.partialFailure && !targetPage.loading
            ? '此连接暂时未能完整读取，无法确认会话是否存在。' : undefined
        : inbox?.data?.failedAccountIds.length ? '有渠道暂时未能读取，无法确认此会话是否存在。' : undefined))
    : undefined;

  const openConversation = useCallback((id: string) => {
    setFocusedKey(id);
    setNotice('');
    navigateTo(chatLocation(id));
  }, []);

  const closeConversation = useCallback(() => {
    setNotice('');
    navigateTo(chatLocation(null));
  }, []);

  // Safely return to list if URL references an unavailable/mismatched conversation after all pages load.
  useEffect(() => {
    if (!openedId || current || example) {
      if (linkFailure) setLinkFailure(null);
    }
    if (!openedId || loadingConversations || current) return;
    if (!example && inbox) {
      if (targetPage) {
        if (targetPage.loading || inbox.isFetchingNextPage) return;
        if (targetNextPageError) {
          if (linkFailure?.id !== openedId) setLinkFailure({ id: openedId, message: targetNextPageError });
          return;
        }
        if (linkFailure?.id === openedId || !targetPage.available) return;
        if (targetPage.hasNextPage) {
          void inbox.fetchNextPage(targetPage.connectionId);
          return;
        }
        if (targetPage.partialFailure) return;
      } else {
        if (inbox.isFetching) return;
        if (inbox.nextPageError) {
          if (linkFailure?.id !== openedId) setLinkFailure({ id: openedId, message: inbox.nextPageError });
          return;
        }
        if (linkFailure?.id === openedId || inbox.error || inbox.data?.failedAccountIds.length) return;
        if (inbox.hasNextPage) {
          void inbox.fetchNextPage();
          return;
        }
      }
    }
    navigateTo(chatLocation(null), { replace: true });
  }, [current, example, inbox, linkFailure, loadingConversations, openedId, targetPage, targetNextPageError]);

  // Esc returns from conversation detail to list.
  useEffect(() => {
    if (!openedId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      closeConversation();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [closeConversation, openedId]);

  const exampleConversation = example ? current : null;
  const messages = useMemo(() => example
    ? chatMessages(exampleConversation, exampleChatHistory(exampleConversation))
    : history.messages.map((message) => ({
        id: message.id,
        text: message.text || (message.attachments?.length ? `${message.attachments.length} 个附件（当前仅支持文本预览）` : ''),
        sentAt: message.sentAt ?? undefined,
        author: message.direction === 'system' ? ('system' as const) : message.outgoing ? ('operator' as const) : ('visitor' as const),
        status: message.deliveryStatus ?? undefined,
        ...chatTime({ sentAt: message.sentAt }),
      })), [exampleConversation, example, history.messages, prefs, today]);

  const displayNumber = formatChatConversationNumber(current?.displayNumber);
  const session = example ? exampleChatVisitorSession(current) ?? undefined : undefined;
  const presence = example ? session?.presence : liveRow?.presence;

  // The global contact panel only needs the selected participant, never the
  // inbox row, message text, private notes, or connection configuration.
  const selectedContact = useMemo<ChatContactSelection | null>(() => {
    if (!current) return null;
    const { id, channel, from, name, displayNumber, status } = current;
    const handle = readOptionalString(current, 'handle');
    const identity = example
      ? {
          contact: channel === 'web' ? current.visitorId : handle,
          visitorId: current.visitorId,
          email: current.email,
        }
      : liveRow && chatContactIdentity(liveRow);
    return {
      id, channel, from, name, displayNumber, status, live: !example,
      avatarUrl: readOptionalString(current, 'avatarUrl'),
      ...identity,
      chatContext: {
        handle,
        account: example ? current.accountLabel : liveRow?.accountUsername || undefined,
        updatedAt: liveRow?.updatedAt,
        presence,
        session,
        topic: example ? current.topic : undefined,
      },
    };
  }, [current, example, liveRow, presence, session]);
  useEffect(() => {
    onContactChange?.(selectedContact);
    return () => onContactChange?.(null);
  }, [selectedContact, onContactChange]);

  const currentStatus: ChatStateKey =
    current && Object.hasOwn(chatStates, current.status)
      ? (current.status as ChatStateKey)
      : 'open';
  const canReply = !!(
    current &&
    chatStates[currentStatus]?.replyable &&
    (example || (globalThis.isSecureContext && (!liveRow?.connection || liveRow.connection.capabilities.textReply)))
  );
  const currentId = current?.id ?? '';
  // Configuration changes retire HTTP/cache revisions, not the user's unsent
  // draft. Only a change of authorization identity isolates the editor.
  const viewIdentity = example ? currentId : JSON.stringify([
    getActiveCacheScopeKey(), getCacheSessionGeneration(),
    liveRow?.connection ? connectionAuthority(liveRow.connection) : liveRow?.accountId, currentId,
  ]);
  // A find session belongs to the currently authorized conversation only.
  // It never queries an external provider or persists text in UI settings.
  const [messageFind, setMessageFind] = useState<{
    scope: string; input: string; query: string; selectedId: string | null;
  } | null>(null);
  const activeFind = messageFind?.scope === viewIdentity && current ? messageFind : null;
  const composingFind = useRef(false);
  const findIds = useMemo(() => findChatMessageIds(messages, activeFind?.query ?? ''),
    [messages, activeFind?.query]);
  const findIndex = activeFind?.selectedId ? findIds.indexOf(activeFind.selectedId) : -1;
  const findActiveIndex = findIds.length ? Math.max(0, findIndex) : -1;
  const findActiveId = findIds[findActiveIndex] ?? null;
  useEffect(() => {
    composingFind.current = false;
    setMessageFind((previous) => previous?.scope === viewIdentity && currentId ? previous : null);
  }, [viewIdentity, currentId]);
  useEffect(() => {
    // Keep the selected message when another history page arrives. If it was
    // removed during refresh, select the first still-loaded match instead.
    setMessageFind((previous) => previous && previous.scope === viewIdentity && previous.query === activeFind?.query &&
      previous.selectedId !== findActiveId
      ? { ...previous, selectedId: findActiveId }
      : previous);
  }, [viewIdentity, findActiveId, activeFind?.query, activeFind?.selectedId]);
  function changeFind(value: string, commit = !composingFind.current) {
    setMessageFind((previous) => previous?.scope === viewIdentity
      ? { ...previous, input: value, ...(commit ? { query: value, selectedId: null } : {}) }
      : previous);
  }
  function moveFind(direction: -1 | 1) {
    if (!findIds.length) return;
    const next = findIds[(findActiveIndex + direction + findIds.length) % findIds.length];
    setMessageFind((previous) => previous?.scope === viewIdentity ? { ...previous, selectedId: next } : previous);
  }
  function closeFind() {
    composingFind.current = false;
    setMessageFind(null);
  }
  const composeMode: ChatComposerMode = canReply ? (composeModes[viewIdentity] ?? 'reply') : 'note';
  const draftKey = viewIdentity + ':' + composeMode;
  const draft = drafts[draftKey] ?? {};
  const attachments = fileDrafts[draftKey] ?? [];
  const fileNotice = fileNotices[viewIdentity] ?? '';
  const capabilities = liveRow?.connection ? chatCapabilities(liveRow.connection) : undefined;
  const unreadIncomplete = !example && (inbox?.data?.accounts ?? []).some((account) =>
    (selectedAccountId === 'all' || account.id === selectedAccountId) && account.unreadCounts === false);
  const unavailableProviderLabel = inbox?.data?.unavailableProviders?.map(chatProviderLabel).join('、');
  const activeResolution = resolutionCandidate?.draftKey === draftKey &&
    resolutionCandidate.text === draft.body?.trim() ? resolutionCandidate : null;
  const activeResolutionCanResolve = Boolean(activeResolution?.localAttempt || activeResolution?.intent?.canResolve);
  useEffect(() => {
    if (!activeResolution) setResolutionOpen(false);
  }, [activeResolution]);

  function patch(
    id: string,
    fields:
      | Partial<ChatConversationRecord>
      | ((record: ChatConversationRecord) => Partial<ChatConversationRecord>),
    persistentOnly = false,
  ): boolean {
    if (!example) return false;
    const next = itemsRef.current.map((x) =>
      x.id === id ? { ...x, ...(typeof fields === 'function' ? fields(x) : fields) } : x,
    );
    function commit() {
      itemsRef.current = next;
      setItems(next);
    }
    const persisted = saveExampleConversations(next);
    if (persisted || !persistentOnly) commit();
    return persisted;
  }

  function choose(x: ChatConversationRecord) {
    openConversation(x.id);
    if (x.unread) patch(x.id, { unread: false });
  }

  function move(next: ChatStateKey) {
    if (!current || next === current.status || !Object.hasOwn(chatStates, next)) return;
    const persisted = patch(current.id, { status: next });
    setNotice(persisted ? '' : '无法保存会话状态，刷新后不会保留。');
  }

  function changeDraft(fields: Partial<ChatDraft>) {
    if (current) setDrafts((prev) => ({ ...prev, [draftKey]: { ...prev[draftKey], ...fields } }));
  }

  function setFileNotice(id: string, message: string) {
    setFileNotices((prev) => ({ ...prev, [id === currentId ? viewIdentity : id]: message }));
  }

  function pickFiles(
    files: FileList | File[],
    { pasted = false }: { pasted?: boolean } = {},
  ): ChatAttachmentEntry[] {
    if (!current || sending.current || !Array.from(files).length) return [];
    const { valid, rejected } = chatAttachmentSelection(attachments, files);
    const entries: ChatAttachmentEntry[] = valid.map((file) => ({
      ...chatAttachmentEntry(file),
      pasted,
    }));
    if (entries.length)
      setFileDrafts((prev) => ({ ...prev, [draftKey]: [...(prev[draftKey] ?? []), ...entries] }));
    setFileNotice(
      current.id,
      rejected ? '已跳过空文件或超限文件。每条最多 5 个，单个 10 MB，合计 20 MB。' : '',
    );
    return entries;
  }

  function removeFile(id: string) {
    if (!current || sending.current) return;
    setFileDrafts((prev) => ({
      ...prev,
      [draftKey]: (prev[draftKey] ?? []).filter((file) => file.id !== id),
    }));
    setFileNotice(current.id, '');
  }

  async function submit() {
    const value = draft.body?.trim() ?? '';
    if (
      sending.current ||
      !current ||
      (composeMode === 'reply' && !canReply) ||
      (!value && !attachments.length)
    )
      return;
    const id = current.id;
    if (!example) {
      if (!liveRow || liveRow.archived || !canReply || !value || !globalThis.isSecureContext) return;
      const scope = getActiveCacheScopeKey();
      const generation = getCacheSessionGeneration();
      if (!scope) {
        setFileNotice(id, '账号状态已更新，请重新打开会话后再发送。');
        return;
      }
      const isCurrent = () =>
        scope === getActiveCacheScopeKey() && generation === getCacheSessionGeneration() &&
        (!liveRow.connection || liveConnectionsRef.current?.some((row) => row.connection &&
          connectionIdentity(row.connection) === connectionIdentity(liveRow.connection!)));
      const attemptStorageKey = chatReplyAttemptStorageKey(scope,
        liveRow.connection ? 'connection:' + liveRow.connection.connectionId : liveRow.accountId, liveRow.id);
      // Reserve the submit slot before the asynchronous digest: repeated clicks
      // must never create two distinct keys for the same reply.
      sending.current = true;
      setBusy(true);
      setFileNotice(id, '');
      try {
        const digest = await chatReplyFingerprint(attemptStorageKey, value);
        if (!isCurrent()) return;
        if (replyAttempts.current.generation !== generation) {
          replyAttempts.current = { generation, byConversation: new Map() };
        }
        const byConversation = replyAttempts.current.byConversation;
        const attempts = byConversation.get(attemptStorageKey) ?? loadChatReplyLedger(attemptStorageKey);
        // An uncertain reply prepared before upgrading the UI used the
        // legacy Zernio account ID. Keep the provider idempotency key when
        // transitioning that exact account/thread/text to the common route.
        const legacyStorageKey = liveRow.connection?.provider === 'zernio'
          ? chatReplyAttemptStorageKey(scope, liveRow.connection.providerAccountId, liveRow.id) : null;
        const legacyAttempts = legacyStorageKey ? loadChatReplyLedger(legacyStorageKey) : null;
        const legacyDigest = legacyStorageKey && legacyAttempts?.size
          ? await chatReplyFingerprint(legacyStorageKey, value) : null;
        if (!isCurrent()) return;
        const legacyAttempt = legacyDigest ? legacyAttempts?.get(legacyDigest) : undefined;
        const existingAttempt = attempts.get(digest) ?? legacyAttempt;
        const authGeneration = liveRow.connection?.authGeneration;
        const settleAttempt = () => {
          if (!isCurrent()) return;
          attempts.delete(digest);
          if (!attempts.size) byConversation.delete(attemptStorageKey);
          saveChatReplyLedger(attemptStorageKey, attempts);
          if (legacyAttempt && legacyDigest && legacyStorageKey && legacyAttempts) {
            legacyAttempts.delete(legacyDigest);
            saveChatReplyLedger(legacyStorageKey, legacyAttempts);
          }
          setResolutionCandidate(null);
        };
        async function inspectExistingIntent(requestId?: string): Promise<boolean> {
          if (!liveRow?.connection || !chatCapabilities(liveRow.connection).manualSendReconciliation) return false;
          const result = await inspectConnectionSendIntent({
            ...connectionPrecondition(liveRow.connection), externalThreadKey: liveRow.id,
            text: value, requestId: requestId ?? undefined,
          });
          if (!isCurrent()) return true;
          const exactTerminal = result.exactStatus === 'accepted' || result.exactStatus === 'refused' ||
            result.exactStatus === 'resolved';
          if (result.intent && !(exactTerminal && requestId === result.intent.requestId)) {
            const intent = result.intent;
            attempts.set(digest, { key: intent.requestId, authGeneration: intent.authGeneration });
            byConversation.set(attemptStorageKey, attempts);
            saveChatReplyLedger(attemptStorageKey, attempts);
            setResolutionCandidate({ draftKey, text: value, intent });
            setFileNotice(id, intent.canResolve
              ? '发现尚未确认的相同回复。请先到原平台核对发送结果，系统不会再次发送。'
              : '发现正在处理的相同回复，请稍后重新检查；系统不会再次发送。');
            return true;
          }
          if (result.exactStatus === 'accepted' ||
            (result.exactStatus === 'resolved' && result.exactResolution === 'user_confirmed_sent')) {
            settleAttempt();
            setDrafts((previous) => ({ ...previous, [draftKey]: {} }));
            setFileNotice(id, '该回复已确认受理或已核实发送，不再重复提交。');
            refreshChatConnection(liveRow.connection.connectionId, liveRow.id);
            return true;
          }
          if (result.exactStatus === 'refused' ||
            (result.exactStatus === 'resolved' && result.exactResolution === 'user_confirmed_not_sent')) {
            settleAttempt();
            setFileNotice(id, '已确认此前未发送。如需发送，请再点击发送按钮。');
            return true;
          }
          return false;
        }
        // A different tab/device might have claimed the same content, even
        // when no local fingerprint exists. Check the authoritative ledger
        // before minting a Meta request ID.
        if (await inspectExistingIntent(existingAttempt?.key)) return;
        if (!isCurrent()) return;
        // Pre-durable Zernio clients stored a scoped request key locally. A
        // different/unknown authorization cannot safely replay that key. If
        // the server now has an intent, the inspection above owns resolution.
        if (liveRow.connection?.provider === 'zernio' && existingAttempt &&
            (!existingAttempt.authGeneration || existingAttempt.authGeneration !== authGeneration)) {
          setResolutionCandidate({
            draftKey, text: value, localAttempt: {
              requestId: existingAttempt.key,
              legacyStorageKey: legacyAttempt && legacyStorageKey ? legacyStorageKey : undefined,
              legacyDigest: legacyAttempt && legacyDigest ? legacyDigest : undefined,
            },
          });
          setFileNotice(id, '此前回复只有本地未确认记录，且授权已变化或无法核实。请先到原平台核对；不会自动再次发送。');
          return;
        }
        if (existingAttempt?.authGeneration && existingAttempt.authGeneration !== authGeneration) {
          setFileNotice(id, '上次发送结果尚未确认，而账号已重新授权。请先核对原会话，系统不会自动再次发送。');
          return;
        }
        const existingKey = existingAttempt?.key;
        const key = existingKey ?? crypto.randomUUID();
        attempts.set(digest, { key, authGeneration });
        byConversation.set(attemptStorageKey, attempts);
        const persisted = saveChatReplyLedger(attemptStorageKey, attempts);
        const settle = settleAttempt;
        try {
          if (liveRow.connection) {
            const receipt = await sendConnectionMessage({
              ...connectionPrecondition(liveRow.connection), externalThreadKey: liveRow.id,
              text: value, idempotencyKey: key,
            });
            if (receipt.deliveryStatus === 'unknown' || receipt.deliveryStatus === 'pending' ||
                receipt.deliveryStatus === 'sending') throw { code: 'inbox_reply_unconfirmed' };
            if (receipt.deliveryStatus === 'failed') throw { code: 'inbox_reply_refused' };
            if (isCurrent() && receipt.externalMessageId) history.recordAccepted({
              id: receipt.externalMessageId, text: value, outgoing: true,
              sentAt: new Date().toISOString(), deliveryStatus: receipt.deliveryStatus,
            });
          } else {
            await requestAccountOperation('socialInboxReply', {
              body: { accountId: liveRow.accountId, conversationId: liveRow.id, text: value, idempotencyKey: key },
            });
          }
          if (!isCurrent()) return;
          settle();
          setDrafts((previous) => ({ ...previous, [draftKey]: {} }));
          setFileNotice(id, '已提交，送达状态以平台回执为准。');
          if (liveRow.connection) refreshChatConnection(liveRow.connection.connectionId, liveRow.id);
          else inbox?.refresh();
        } catch (error: unknown) {
          if (!isCurrent()) return;
          const failure = socialReplyFailure(error, liveRow.connection?.provider);
          if ((error as { code?: string } | null)?.code === 'inbox_reply_terminal_refused' ||
            (!existingKey && failure.definitelyNotSent)) settle();
          if (!failure.definitelyNotSent && liveRow.connection && chatCapabilities(liveRow.connection).manualSendReconciliation) {
            // An ambiguous response may already have a durable intent; expose
            // that status immediately rather than inviting a blind resend.
            try { if (await inspectExistingIntent(key)) return; } catch { /* preserve uncertain local marker */ }
          }
          if (!isCurrent()) return;
          setFileNotice(id, failure.message + (!failure.definitelyNotSent && !persisted
            ? ' 浏览器无法保存重试凭据，刷新后请先核对聊天记录，避免重复发送。'
            : ''));
        }
      } catch {
        if (isCurrent()) setFileNotice(id, '暂时无法确认回复准备状态，请稍后重试；本次没有再次发送。');
      } finally {
        sending.current = false;
        setBusy(false);
      }
      return;
    }
    const note = composeMode === 'note';
    const logKey = note ? 'internalNotes' : 'replies';
    const sentAt = new Date().toISOString();
    let filesSaved = false;
    sending.current = true;
    setBusy(true);
    setNotice('');
    try {
      const { localRichBody } = draft.editorState
        ? await import('@/components/editor/rich-text-content')
        : { localRichBody: undefined };
      const richHtml =
        value && localRichBody && draft.editorState ? localRichBody(draft.editorState).innerHTML : '';
      const entries = attachments.map(({ file: _file, pasted: _pasted, ...entry }) => entry);
      if (entries.length) {
        const uploadEntries = attachments.filter(
          (entry): entry is ChatAttachmentEntry & { file: File } => Boolean(entry.file),
        );
        await chatAttachmentStore.storeLocalAttachments(uploadEntries);
        filesSaved = true;
      }
      const persisted = patch(
        id,
        (record) => {
          const existingEntries = Array.isArray(record[logKey])
            ? (record[logKey] as Array<string | ChatReplyEntry>)
            : [];
          return {
            ...(note ? {} : { unread: false }),
            [logKey]: [
              ...existingEntries,
              {
                text: value,
                sentAt,
                ...(richHtml ? { richHtml } : {}),
                ...(entries.length ? { attachments: entries } : {}),
              },
            ],
          };
        },
        !!entries.length,
      );
      if (!persisted && entries.length) throw new Error('Message storage unavailable');
      setDrafts((prev) => ({
        ...prev,
        [draftKey]: { version: (prev[draftKey]?.version ?? 0) + 1 },
      }));
      setFileDrafts((prev) => ({ ...prev, [draftKey]: [] }));
      setFileNotice(id, persisted ? '' : '浏览器未能保存这条内容，刷新后不会保留。');
    } catch {
      if (filesSaved) await chatAttachmentStore.removeLocalAttachments(attachments).catch(() => {});
      setFileNotice(id, '无法保存这条内容，文字和附件仍在输入框，可重试。');
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  async function resolveReplyIntent(resolution: ChatSendIntentResolution) {
    const connection = liveRow?.connection;
    const candidate = activeResolution;
    if (!connection || !candidate || !activeResolutionCanResolve ||
        sending.current || !liveRow || !current) return;
    const scope = getActiveCacheScopeKey();
    if (!scope) return;
    const generation = getCacheSessionGeneration();
    const identity = connectionIdentity(connection);
    const id = current.id;
    const thread = liveRow.id;
    const stillCurrent = () => scope === getActiveCacheScopeKey() &&
      generation === getCacheSessionGeneration() &&
      liveConnectionsRef.current?.some((row) => row.connection && connectionIdentity(row.connection) === identity);
    sending.current = true;
    setBusy(true);
    try {
      const requestId = candidate.intent?.requestId ?? candidate.localAttempt?.requestId;
      if (!requestId) return;
      if (candidate.localAttempt) {
        if (connection.provider !== 'zernio') return;
        // A newer server may now own this request. Never clear a durable
        // intent locally, even if it appeared after the prior inspection.
        if (chatCapabilities(connection).manualSendReconciliation) {
          const inspected = await inspectConnectionSendIntent({
            ...connectionPrecondition(connection), externalThreadKey: thread,
            text: candidate.text, requestId,
          });
          if (!stillCurrent()) return;
          if (inspected.intent || inspected.exactStatus) {
            setResolutionOpen(false);
            setFileNotice(id, '服务端发送状态已变化，请重新检查后核对。');
            setResolutionCandidate(inspected.intent
              ? { draftKey: candidate.draftKey, text: candidate.text, intent: inspected.intent } : null);
            return;
          }
        }
      } else {
        if (!candidate.intent || !chatCapabilities(connection).manualSendReconciliation) return;
        const response = await resolveConnectionSendIntent({
          ...connectionPrecondition(connection), externalThreadKey: thread, text: candidate.text,
          requestId, resolution,
        });
        if (!response.resolved || !stillCurrent()) return;
      }
      const key = chatReplyAttemptStorageKey(scope, 'connection:' + connection.connectionId, thread);
      const digest = await chatReplyFingerprint(key, candidate.text);
      if (!stillCurrent()) return;
      const entries = replyAttempts.current.byConversation.get(key) ?? loadChatReplyLedger(key);
      if (entries.get(digest)?.key === requestId) entries.delete(digest);
      if (entries.size) replyAttempts.current.byConversation.set(key, entries);
      else replyAttempts.current.byConversation.delete(key);
      saveChatReplyLedger(key, entries);
      // A pre-unified attempt may exist only under its old provider account
      // key. Remove just the explicitly resolved fingerprint and UUID.
      if (candidate.localAttempt?.legacyStorageKey && candidate.localAttempt.legacyDigest) {
        const legacy = loadChatReplyLedger(candidate.localAttempt.legacyStorageKey);
        if (legacy.get(candidate.localAttempt.legacyDigest)?.key === requestId) {
          legacy.delete(candidate.localAttempt.legacyDigest);
          saveChatReplyLedger(candidate.localAttempt.legacyStorageKey, legacy);
        }
      }
      setResolutionCandidate(null);
      setResolutionOpen(false);
      if (resolution === 'user_confirmed_sent') {
        setDrafts((previous) => ({ ...previous, [candidate.draftKey]: {} }));
        setFileNotice(id, '已记录人工核实发送结果，不会再次提交；这不代表对方已读或已送达。');
      } else {
        setFileNotice(id, '已记录人工核实未发送。如需发送，请再点击发送按钮。');
      }
      refreshChatConnection(connection.connectionId, thread);
    } catch {
      if (stillCurrent()) {
        setResolutionOpen(false);
        setFileNotice(id, '暂时无法保存核对结果，系统不会重复发送，请重新检查。');
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  const repliesLength = Array.isArray(current?.replies) ? current.replies.length : 0;
  const internalNotesLength = Array.isArray(current?.internalNotes)
    ? current.internalNotes.length
    : 0;
  useEffect(() => {
    if (!findActiveId && scroll.current && !scroll.current.querySelector('.cx-virtual-history')) {
      scroll.current.scrollTop = scroll.current.scrollHeight;
    }
  }, [current?.id, repliesLength, internalNotesLength]);

  const firstLiveMessage = history.messages[0]?.id;
  const previousLive = useRef<{ conversation?: string; first?: string }>({});
  useEffect(() => {
    if (
      !findActiveId && liveRow &&
      firstLiveMessage &&
      scroll.current && !scroll.current.querySelector('.cx-virtual-history') &&
      (previousLive.current.conversation !== current?.id || !previousLive.current.first)
    ) {
      scroll.current.scrollTop = scroll.current.scrollHeight;
    }
    previousLive.current = { conversation: current?.id, first: firstLiveMessage };
  }, [liveRow, current?.id, firstLiveMessage]);

  const seenRead = useRef<{ key: string; pending: boolean; complete: boolean } | null>(null);
  const latestNativeMessageId = history.latestAuthoritativeMessageId;
  useEffect(() => {
    const connection = liveRow?.connection;
    const viewport = scroll.current;
    if (!connection || !chatCapabilities(connection).internalMarkRead || !liveRow?.unread || !latestNativeMessageId ||
        !viewport || history.loading || history.refreshing) return;
    const scope = getActiveCacheScopeKey();
    const generation = getCacheSessionGeneration();
    const identity = connectionIdentity(connection);
    const key = JSON.stringify([scope, generation, identity, liveRow.id, latestNativeMessageId]);
    if (seenRead.current?.key !== key) seenRead.current = { key, pending: false, complete: false };
    const record = seenRead.current;
    let frame = 0;
    const consider = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (record !== seenRead.current || record.pending || record.complete || document.hidden ||
            !document.hasFocus() || scroll.current !== viewport ||
            viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight > 8) return;
        record.pending = true;
        void markConnectionRead({
          ...connectionPrecondition(connection), externalThreadKey: liveRow.id, seenMessageId: latestNativeMessageId,
        }).then(() => {
          record.complete = true;
          if (scope === getActiveCacheScopeKey() && generation === getCacheSessionGeneration() &&
              liveConnectionsRef.current?.some((row) => row.connection && connectionIdentity(row.connection) === identity)) {
            // The authoritative store confirmed the observed read cursor. Do
            // not zero an unread badge optimistically; a newer message may
            // have arrived while this request was in flight.
            refreshChatConnection(connection.connectionId);
          }
        }).catch(() => {
          // Keep the real unread state; another visibility or scroll event can retry.
        }).finally(() => { record.pending = false; });
      });
    };
    viewport.addEventListener('scroll', consider, { passive: true });
    document.addEventListener('visibilitychange', consider);
    window.addEventListener('focus', consider);
    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(consider) : null;
    resize?.observe(viewport);
    consider();
    return () => {
      cancelAnimationFrame(frame);
      resize?.disconnect();
      viewport.removeEventListener('scroll', consider);
      document.removeEventListener('visibilitychange', consider);
      window.removeEventListener('focus', consider);
    };
  }, [liveRow, latestNativeMessageId, history.loading, history.refreshing]);

  useScrollTopFade(listScrollRef, current?.id);
  useScrollTopFade(scroll, current?.id);
  const listScopeKey = `chat:${example ? 'demo' : 'live'}:${channel}:${selectedAccountId}:${filter}:${q.trim()}`;
  const orderedKeys = useMemo(() => visible.map((x) => x.id), [visible]);
  const virtualRows = useMemo<VirtualListRow<ChatConversationRecord>[]>(
    () =>
      visible.map((item, itemIndex) => ({
        kind: 'item',
        key: item.id,
        item,
        itemIndex,
        groupIndex: 0,
      })),
    [visible],
  );
  const isVirtualized = visible.length >= LIST_DEFAULTS.virtualizeThreshold;
  const { virtualizer, keyToIndex, scrollToKey } = useListVirtualizer({
    rows: virtualRows,
    scrollElementRef: listScrollRef,
    estimateRowHeight: LIST_DEFAULTS.estimateRowHeight,
    overscanPx: LIST_DEFAULTS.overscanPx,
    focusedKey,
    enabled: isVirtualized && !current,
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

  const { save: saveListScroll } = useListScrollRestoration({
    scopeKey: listScopeKey,
    scrollElementRef: listScrollRef,
    ready: !loadingConversations && !current,
    getAnchorItemTop,
    findVisibleAnchor,
    focusedKey,
    onRestoreFocus: setFocusedKey,
  });

  const { onKeyDown: onListKeyDown } = useListKeyboard({
    orderedKeys,
    focusedKey,
    onFocusChange: setFocusedKey,
    onOpen: openConversation,
    onScrollToKey: scrollToKey,
    enabled: !current,
  });


  const filterTitle =
    filter === 'all'
      ? '全部会话'
      : filter === 'unread'
        ? '未读会话'
        : filter === 'archived'
          ? '已归档'
          : (chatStates[filter]?.name ?? '会话');

  const messagePlaceholder = (loadingConversations || loadingHistory) && (
    <div aria-hidden="true">
      {(['start', 'end', 'start'] as const).map((align, index) => (
        <Message key={index} align={align} className="cx-turn cx-turn-row">
          <MessageAvatar className="bg-transparent">
            <Skeleton className="size-6 rounded-full motion-reduce:animate-none" />
          </MessageAvatar>
          <MessageContent className="cx-turn-body">
            <Skeleton
              className={`h-10 max-w-full motion-reduce:animate-none ${align === 'start' ? 'w-56' : 'w-40'}`}
            />
          </MessageContent>
        </Message>
      ))}
    </div>
  );

  return (
    <WorkspaceSplit className="cx" sheetEdges={current ? 'start' : 'start end'}>
      {!sidebarCollapsed && (
        <ChatSidebar
          example={example}
          filter={filter}
          onFilterChange={(next) => {
            setFilter(next);
            if (current) closeConversation();
          }}
          query={q}
          onSearchChange={(next) => {
            setQ(next);
            if (current) closeConversation();
          }}
          accounts={inbox?.data?.accounts ?? []}
          selectedAccountId={selectedAccountId}
          onAccountChange={(accountId) => {
            setSelectedAccountId(accountId);
            if (current) closeConversation();
          }}
          loadedUnreadCount={loadedUnreadCount}
          onCollapseSidebar={() => setSidebarCollapsed(true)}
        />
      )}
      <WorkspaceSplitMain
        className="cx-detail workspace-pane-inset"
        aria-label={current ? '会话详情' : filterTitle}
        aria-busy={loadingConversations || loadingHistory}
      >
        {current ? (
          <>
            <header
              className="cx-detail-head workspace-split-toolbar workspace-pane-header cx-main-header"
            >
              {sidebarCollapsed && (
                <WorkspaceSidebarToggleButton
                  collapsed
                  onToggle={() => setSidebarCollapsed(false)}
                />
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-chat-back
                aria-label="返回会话列表"
                onClick={closeConversation}
              >
                <ArrowLeft aria-hidden="true" />
              </Button>
              <ChatAvatar
                identity={chatIdentity(current)}
                channel={current.channel}
                providerAvatarUrl={readOptionalString(current, 'avatarUrl')}
                displayName={current.from}
                presence={presence}
              />
              <div className="cx-visitor">
                <strong>{current.from}</strong>
                {presence && (
                  <span className="sr-only">访客状态：{chatPresenceLabel[presence]}</span>
                )}
                <small>
                  {displayNumber && <span data-slot="chat-display-number">{displayNumber} · </span>}
                  {current.name}{liveRow?.providerLabel ? ` · ${liveRow.providerLabel}` : ''}
                </small>
              </div>
              {example && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="cx-icon"
                  aria-label={current.starred ? '取消星标' : '标记星标'}
                  aria-pressed={!!current.starred}
                  onClick={() => patch(current.id, { starred: !current.starred })}
                >
                  <Star aria-hidden="true" fill={current.starred ? 'currentColor' : 'none'} />
                </Button>
              )}
              {example && <ChatStatusMenu value={currentStatus} onChange={move} />}
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="cx-icon shrink-0"
                aria-label="查找已加载消息"
                aria-expanded={Boolean(activeFind)}
                onClick={() => activeFind ? closeFind() : setMessageFind({ scope: viewIdentity, input: '', query: '', selectedId: null })}
              >
                <Search aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="cx-icon gap-1"
                aria-label="添加为待办任务"
                onClick={() =>
                  setTaskDialogDraft({
                    title: `回复客户消息：${current.name}`,
                    actionType: 'continue_chat',
                    originType: 'chat',
                    customerLabel: current.name,
                    links: [
                      {
                        entityType: 'chat_conversation',
                        entityRef: liveRow?.id ?? current.id,
                        sourceAccountRef: liveRow?.accountId ?? '',
                        label: current.name,
                        subtitle: current.channel,
                      },
                    ],
                  })
                }
              >
                <SquareCheckBig className="size-3.5" aria-hidden="true" />
                <span className="hidden sm:inline text-xs">添加待办</span>
              </Button>
            </header>
            {activeFind && (
              <div
                className="flex min-w-0 flex-wrap items-center gap-2 pb-2 workspace-content-width"
                data-content-width="reading"
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || composingFind.current) return;
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    closeFind();
                  }
                }}
              >
                <WorkspaceSearch
                  className="min-w-0 grow basis-40"
                  aria-label="查找已加载消息正文"
                  placeholder="查找已加载消息"
                  value={activeFind.input}
                  onCompositionStart={() => { composingFind.current = true; }}
                  onCompositionEnd={(event) => {
                    composingFind.current = false;
                    changeFind(event.currentTarget.value, true);
                  }}
                  onChange={(event) => changeFind(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' || event.nativeEvent.isComposing || composingFind.current) return;
                    event.preventDefault();
                    moveFind(event.shiftKey ? -1 : 1);
                  }}
                />
                <div className="ml-auto flex items-center gap-2">
                  <span role="status" className="shrink-0 text-xs text-muted-foreground" aria-label="已加载消息匹配情况">
                    {activeFind.query.trim() ? (findIds.length ? `已加载 · ${findActiveIndex + 1}/${findIds.length}` : '已加载消息无匹配') : '仅已加载消息'}
                  </span>
                  <Button type="button" variant="ghost" size="icon-xs" aria-label="上一匹配消息" disabled={findIds.length < 2} onClick={() => moveFind(-1)}>
                    <ChevronUp aria-hidden="true" />
                  </Button>
                  <Button type="button" variant="ghost" size="icon-xs" aria-label="下一匹配消息" disabled={findIds.length < 2} onClick={() => moveFind(1)}>
                    <ChevronDown aria-hidden="true" />
                  </Button>
                  <Button type="button" variant="ghost" size="icon-xs" aria-label="关闭消息查找" onClick={closeFind}>
                    <X aria-hidden="true" />
                  </Button>
                </div>
              </div>
            )}
            <ResizablePanelGroup
              orientation="vertical"
              className="cx-vertical-split min-h-0 flex-1"
            >
              <ResizablePanel minSize="7rem" className="cx-thread-panel">
                <MessageScrollerProvider key={current.id}>
                  <MessageScroller className="cx-thread-scroll min-w-0 flex-1">
                    <MessageScrollerViewport
                      className="cx-thread-viewport workspace-scroll-no-gutter"
                      ref={scroll}
                      aria-label="聊天记录"
                    >
                      <MessageScrollerContent className={undefined}>
                        <div className="cx-thread workspace-content-width" data-content-width="reading">
                          <div data-chat-history-controls="">
                            {capabilities?.recentHistoryLimit != null && (
                              <p className="text-xs text-muted-foreground" role="note">
                                此平台接口仅提供最近 {capabilities.recentHistoryLimit} 条消息，更早历史目前未接入。
                              </p>
                            )}
                            {capabilities?.textReply && !globalThis.isSecureContext && !liveRow?.archived && (
                              <p className="text-xs text-muted-foreground" role="note">
                                当前页面不是安全来源，请通过 HTTPS 或 localhost 打开后再回复。
                              </p>
                            )}
                            {history.more && (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={history.loading}
                                onClick={history.loadMore}
                              >
                                加载更早消息
                              </Button>
                            )}
                            {loadingHistory && (
                              <>
                                <span className="sr-only" role="status">
                                  正在读取消息
                                </span>
                                {messagePlaceholder}
                              </>
                            )}
                            {liveRow && !loadingHistory && history.error && (
                              <div role="alert">
                                <span>{history.error}</span>
                                <Button size="sm" variant="ghost" onClick={history.retry}>
                                  重试
                                </Button>
                              </div>
                            )}
                            {liveRow && !loadingHistory && !history.error && !messages.length && (
                              <p>暂无可读取的消息</p>
                            )}
                          </div>
                          <ChatMessageHistory
                            messages={messages}
                            scrollElementRef={scroll}
                            refreshing={history.refreshing}
                            contact={current.from}
                            identity={chatIdentity(current)}
                            channel={current.channel}
                            avatarUrl={readOptionalString(current, 'avatarUrl')}
                            example={example}
                            searchTargetId={findActiveId}
                            searchQuery={activeFind?.query ?? ''}
                          />
                        </div>
                      </MessageScrollerContent>
                    </MessageScrollerViewport>
                    <MessageScrollerButton
                      aria-label="回到最新消息"
                      behavior="auto"
                      variant="ghost"
                      className="cx-thread-return"
                      render={undefined}
                    >
                      <span className="cx-thread-return-dot" aria-hidden="true" />
                    </MessageScrollerButton>
                  </MessageScroller>
                </MessageScrollerProvider>
              </ResizablePanel>
              {(example || (liveRow && !liveRow.archived && canReply)) && (
                <>
                  <ResizableHandle
                    withHandle
                    className="cx-composer-grip"
                    aria-label="调整回复框高度"
                  />
                  <ResizablePanel
                    defaultSize={example ? "13rem" : "8rem"}
                    minSize={example ? "10rem" : "6rem"}
                    maxSize="23rem"
                    groupResizeBehavior="preserve-pixel-size"
                    className="cx-bottom-panel"
                  >
                    <div className="cx-bottom workspace-content-width" data-content-width="reading">
                      {!example && capabilities?.replyWindowEnforced && (
                        <p className="text-xs text-muted-foreground" role="note">回复须符合平台规定的时限，是否可发送以平台实际校验为准。</p>
                      )}
                      <ChatComposer
                        key={draftKey}
                        recipient={current.from}
                        mode={composeMode}
                        canReply={canReply}
                        plainText={!example}
                        onMode={(mode) => {
                          if (busy || (mode === 'reply' && !canReply)) return;
                          setNotice('');
                          setFileNotice(current.id, '');
                          setComposeModes((prev) => ({ ...prev, [viewIdentity]: mode }));
                        }}
                        draft={draft}
                        attachments={attachments}
                        onChange={changeDraft}
                        onSubmit={submit}
                        onFiles={pickFiles}
                        onRemove={removeFile}
                        busy={busy}
                      />
                      {(notice || fileNotice) && (
                        <p className="cx-status" role="status">
                          <Check className="size-3.5" />
                          {notice || fileNotice}
                        </p>
                      )}
                      {activeResolution && (
                        <Button type="button" variant="outline" size="sm" disabled={busy}
                          onClick={() => activeResolutionCanResolve ? setResolutionOpen(true) : void submit()}>
                          {activeResolutionCanResolve ? '核对发送结果' : '重新检查发送状态'}
                        </Button>
                      )}
                    </div>
                  </ResizablePanel>
                </>
              )}
            </ResizablePanelGroup>
          </>
        ) : (
          <>
            <header className="workspace-split-toolbar workspace-pane-header cx-main-header">
              <div className="flex min-w-0 items-center gap-1.5">
                {sidebarCollapsed && (
                  <WorkspaceSidebarToggleButton
                    collapsed
                    onToggle={() => setSidebarCollapsed(false)}
                  />
                )}
                <h1 className="truncate text-sm font-semibold">{filterTitle}</h1>
              </div>
              {inbox && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="text-(--shell-ink-soft) hover:text-(--shell-ink)"
                  aria-label="刷新会话"
                  disabled={inbox.loading}
                  onClick={() => inbox.refresh(selectedPage?.connectionId)}
                >
                  <RefreshCw className="size-4" aria-hidden="true" />
                </Button>
              )}
            </header>
            <div
              ref={listScrollRef}
              className="cx-list-scroll workspace-split-scroll workspace-scroll-no-gutter workspace-row-list"
              tabIndex={0}
              aria-busy={loadingConversations}
              onKeyDown={onListKeyDown}
              onScroll={(event) => {
                saveListScroll();
                const el = event.currentTarget;
                if (
                  inbox &&
                  shouldAutoPrefetch({
                    scrollHeight: el.scrollHeight,
                    scrollTop: el.scrollTop,
                    clientHeight: el.clientHeight,
                    thresholdPx: LIST_DEFAULTS.prefetchDistancePx,
                    hasNextPage: listHasNextPage,
                    isFetchingNextPage: Boolean(inbox.isFetching),
                    hasError: Boolean(inbox.error || linkError || listNextPageError),
                  })
                ) {
                  void inbox.fetchNextPage(selectedPage?.connectionId);
                }
              }}
            >

              {linkError && !inbox?.isFetchingNextPage && (
                <ListError
                  title="会话链接暂时无法打开"
                  message={linkError}
                  onRetry={() => {
                    if (!inbox) return;
                    if (targetNextPageError && targetHasNextPage && !targetRequiresRefresh) {
                      void inbox.fetchNextPage(targetPage?.connectionId).then(() => setLinkFailure((failure) =>
                        failure?.id === openedId ? null : failure));
                    } else {
                      setLinkFailure(null);
                      inbox.refresh(targetPage?.connectionId);
                    }
                  }}
                />
              )}
              {filter === 'unread' && unreadIncomplete && (
                <p className="px-3 py-2 text-xs text-muted-foreground" role="note">
                  未读统计仅包含可提供可信未读数量的渠道；部分渠道的未读状态不可取得。
                </p>
              )}
              {unavailableProviderLabel && visible.length > 0 && (
                <p className="px-3 py-2 text-xs text-muted-foreground" role="status">
                  部分连接暂时无法读取（{unavailableProviderLabel}），其他可用连接仍可使用。
                </p>
              )}
              {loadingConversations && !visible.length ? (
                <ListSkeleton rows={8} />
              ) : !linkError && !loadingConversations && !visible.length &&
                (inbox?.error || inbox?.data?.failedAccountIds.length || unavailableProviderLabel) ? (
                <ListError message={inbox?.error || (unavailableProviderLabel ? unavailableProviderLabel + ' 暂时无法读取，无法确认列表为空。' : '有账号的会话未能读取，无法确认列表为空。')}
                  onRetry={() => inbox?.refresh(selectedPage?.connectionId)} />
              ) : !visible.length && !linkError ? (
                <ListEmpty
                  centered={!q.trim()}
                  isSearchResult={Boolean(q.trim())}
                  title={q.trim() ? '当前已加载会话没有匹配项' : '暂无会话'}
                  description={!q.trim() ? '已连接渠道的新入站私信与客户对话将显示在此处。' : undefined}
                  action={
                    inbox?.data?.accounts.length === 0 ? (
                      <Button
                        variant="outline"
                        size="sm"
                        nativeButton={false}
                        render={<a href={workspacePaths.settings + '/chat'} />}
                      >
                        配置聊天收件账号
                      </Button>
                    ) : undefined
                  }
                />
              ) : (
                <>
                  {(Boolean(inbox?.data?.failedAccountIds.length) || inbox?.error) && (
                    <p className="px-3 py-2 text-xs text-muted-foreground" role="status">
                      {inbox?.error || '有账号的会话未能读取，请检查对应渠道连接及私信权限后刷新。'}
                    </p>
                  )}
                  <VirtualList
                    rows={virtualRows}
                    isVirtualized={isVirtualized}
                    virtualizer={virtualizer}
                    renderItem={(x) => {
                      const latest = example
                        ? chatMessages(x, exampleChatHistory(x), undefined, false).at(-1)
                        : undefined;
                      const previewText = latest
                        ? `${latest.author === 'operator' ? '我：' : ''}${latest.text || chatAttachmentSummary(latest.attachments)}`
                        : x.body;
                      const avatarUrl = readOptionalString(x, 'avatarUrl');
                      const handleLabel = formatSocialHandle(
                        readOptionalString(x, 'handle'),
                        x.channel,
                        x.from,
                      );
                      const viaLabel = formatViaAccount(x.accountLabel ?? x.name, x.channel);
                      return (
                        <WorkspaceAction
                          type="button"
                          key={x.id}
                          data-workspace-row={x.id}
                          data-chat-row-key={x.id}
                          aria-current={focusedKey === x.id ? 'true' : undefined}
                          className={
                            'cx-row workspace-current-row ' + (x.unread ? 'cx-unread' : '')
                          }
                          onClick={() => choose(x)}
                        >
                          <ChatAvatar
                            size="lg"
                            coloredChannel
                            identity={chatIdentity(x)}
                            channel={x.channel}
                            providerAvatarUrl={avatarUrl}
                            displayName={x.from}
                            presence={x.presence === 'online' || x.presence === 'offline' ? x.presence : undefined}
                          />
                          <span className="cx-row-body">
                            <span className="cx-row-head">
                              <strong>{x.from}</strong>
                              {handleLabel && (
                                <span className="cx-row-handle">· {handleLabel}</span>
                              )}
                              {viaLabel && (
                                <span className="cx-row-via">· via {viaLabel}{readOptionalString(x, 'providerLabel') ? ` · ${readOptionalString(x, 'providerLabel')}` : ''}</span>
                              )}
                              {Boolean(x.starred) && (
                                <Star
                                  fill="currentColor"
                                  className="size-3.25 cx-star shrink-0"
                                  aria-label="已星标"
                                />
                              )}
                            </span>
                            <span className="cx-row-preview">{previewText}</span>
                          </span>
                          <span className="cx-row-side">
                            <small className="cx-row-time">
                              {latest?.time ??
                                (example ? x.time : chatTime({ sentAt: x.time }, new Date(nowMs)).time)}
                            </small>
                            {showUnreadDot && Boolean(x.unread) && (
                              <span className="cx-dot" aria-label="未读" />
                            )}
                          </span>
                        </WorkspaceAction>
                      );
                    }}
                  />
                </>
              )}
              {inbox && !linkError && (visible.length > 0 || listHasNextPage) ? (
                listNextPageError ? (
                  <ListError
                    title="加载下一页失败"
                    message={listNextPageError}
                    retryLabel={listNextPageRequiresRefresh ? '刷新列表' : '重试'}
                    onRetry={listNextPageRequiresRefresh ? () => inbox.refresh(selectedPage?.connectionId)
                      : () => void inbox.fetchNextPage(selectedPage?.connectionId)}
                  />
                ) : (
                  <ListLoadingMore
                    hasNextPage={listHasNextPage}
                    isFetchingNextPage={Boolean(inbox.isFetching)}
                    isError={Boolean(inbox.error) && visible.length > 0}
                    onLoadMore={() => void inbox.fetchNextPage(selectedPage?.connectionId)}
                  />
                )
              ) : null}
            </div>
          </>
        )}
      </WorkspaceSplitMain>
      <AlertDialog open={resolutionOpen && Boolean(activeResolution)} onOpenChange={(open: boolean) => {
        if (!open && !busy) setResolutionOpen(false);
      }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>核对聊天回复的发送结果</AlertDialogTitle>
            <AlertDialogDescription>
              请在原来的平台账号中打开对应会话，核实这条回复是否确实发出。
              选择未发送可能允许下一次重新提交，只有在确定原消息未发出时才能选择。
              本操作只记录核实结果，不直接发送消息。
              {activeResolution?.localAttempt ? ' 此为旧版浏览器的本地记录，不是平台送达回执。' : ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => setResolutionOpen(false)}>稍后核对</Button>
            <Button type="button" variant="outline" disabled={busy}
              onClick={() => void resolveReplyIntent('user_confirmed_sent')}>我已核实：已发送</Button>
            <Button type="button" variant="outline" disabled={busy}
              onClick={() => void resolveReplyIntent('user_confirmed_not_sent')}>我已核实：未发送</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <QuickTaskDialog
        open={Boolean(taskDialogDraft)}
        onOpenChange={(open) => {
          if (!open) setTaskDialogDraft(null);
        }}
        draft={taskDialogDraft}
        onSubmit={(payload) => createTaskAndRefresh(payload)}
      />
    </WorkspaceSplit>
  );
}
