import { useScrollTopFade } from '@/hooks/useScrollTopFade';
import { getActiveCacheScopeKey, getCacheSessionGeneration, getMemoryCacheScope, getUiViewState, setUiViewState } from '@/lib/query-client';
import { notify } from '@/components/common/notifications';
import { WorkspaceNavigationCount } from '@/components/common/WorkspaceNavigation';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { QuickTaskDialog, type QuickTaskDraft } from '@/components/common/QuickTaskDialog';
import { createTaskAndRefresh } from '@/services/tasks';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { DropdownMenu, DropdownMenuRadioGroup, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { ArrowUpDown, Columns2, Square, SquareCheckBig } from 'lucide-react';
import { useChatLayout } from './useChatLayout';
import { useContextPanel } from '@/components/common/context-panel';
import {
  WorkspaceSidebarToggleButton,
  WorkspaceSplit,
  WorkspaceSplitMain,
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
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { ArrowLeft, ListFilter, Check, ChevronDown, ChevronUp, RefreshCw, Search, Star, X } from 'lucide-react';
import { WorkspaceSearch } from '@/components/common/WorkspaceField';
import {
  exampleChatHistory,
  exampleChatVisitorSession,
  loadExampleConversations,
  saveExampleConversations,
  type ChatConversationRecord,
} from '@/services/chat-example-store';
import { ContactAvatar, chatPresenceLabel } from '@/components/common/ContactAvatar';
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
  type ChatDisplayMessage,
  type ChatReplyEntry,
} from '@/services/chat/chat-state';
import type { ChatStateKey } from '@/lib/chat-record';
import { ChatStatusMenu } from './ChatStatusMenu';
import { ChatSidebar, chatFilters, type ChatNavFilter } from './ChatSidebar';
import {
  connectionAuthority,
  useSocialInboxMessages,
  type SocialInboxState,
  type WorkspaceChatAccount,
} from '@/hooks/useSocialInbox';
import { chatTime } from '@/lib/chat-time';
import { useDateTimeState } from '@/lib/datetime/index';
import { dayKey } from '@/lib/local-date';
import { chatChannelNames, type ChatChannelKey } from '@/config/chat-channels';
import { workspacePaths } from '@/config/page-paths';
import { useChatRead, useChatSend } from './useChatSend';
import { connectionPrecondition } from '@/services/chat';
import { chatCapabilities, chatFileAccept, chatProviderLabel } from '@/services/chat/capabilities';
import { useChatParticipants } from './useChatParticipants';
import { chatContactIdentity, type ChatContactSelection } from '@/services/chat/contact-context';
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
  // Mixed Meta/Zernio inboxes suffix the handle with the provider name.
  if (channel === 'instagram' && /^[a-z0-9_.]+(?: · .+)?$/i.test(clean)) {
    return `@${clean}`;
  }
  return clean;
}

function readOptionalString(record: object, key: 'avatarUrl' | 'avatarIdentity' | 'handle' | 'providerLabel'): string | undefined {
  const value = (record as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

const sortLabels = { recent: '最新优先', oldest: '最早优先', unread: '未读优先' };
function exampleAccount(item: ChatConversationRecord): WorkspaceChatAccount {
  const channel = item.channel as ChatChannelKey;
  const label = item.accountLabel || chatChannelNames[channel];
  return { id: JSON.stringify([channel, label]), channel, label };
}

export interface ChatWorkspaceProps {
  channel: string;
  onContactChange?: (contact: ChatContactSelection | null) => void;
  showUnreadDot?: boolean;
  example?: boolean;
  inbox?: SocialInboxState;
}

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
  const openedId = useSyncExternalStore(subscribeToPath, readChatConversationRoute);
  const { participants, observeRow } = useChatParticipants(example ? undefined : inbox?.data?.conversations, openedId);
  const { open: contextOpen, selectTool } = useContextPanel();
  const accounts = useMemo(() => {
    if (example) {
      const grouped = new Map<string, WorkspaceChatAccount>();
      for (const item of items) {
        const account = exampleAccount(item);
        grouped.set(account.id, account);
      }
      return [...grouped.values()];
    }
    return (inbox?.data?.accounts ?? []).map((acc) => ({
      ...acc, label: formatViaAccount(acc.label, acc.channel) || chatChannelNames[acc.channel],
    }));
  }, [example, items, inbox?.data?.accounts]);
  // Keep the live inbox projection and list keys stable when display-time
  // preferences or the shared clock change. Only mounted rows need formatting.
  const liveItems = useMemo(() => {
    const byId = new Map(accounts.map((account) => [account.id, account.label]));
    return participants.map(({ row, ...participant }) => ({
      row,
      ...participant,
      accountId: row.accountId,
      accountLabel: byId.get(row.accountId),
      starred: row.starred,
      displayNumber: row.displayNumber,
      presence: row.presence,
      providerLabel: row.providerLabel,
      unreadCounts: row.unreadCounts,
      unreadCount: row.unreadCount,
      name:
        row.accountUsername ??
        byId.get(row.accountId) ??
        chatChannelNames[row.channel as ChatChannelKey],
      channel: row.channel,
      body: row.preview,
      participantName: row.name,
      time: row.updatedAt,
      topic: '',
      unread: row.unread,
      status: (row.archived ? 'resolved' : 'open') as ChatStateKey,
    }));
  }, [accounts, participants]);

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
  const [sort, setSort] = useState<keyof typeof sortLabels>(() => getUiViewState('chat:sort', 'recent'));
  const [savingStar, setSavingStar] = useState(false);
  const canStar = example || !!inbox?.setStar;
  useEffect(() => { setUiViewState('chat:sort', sort); }, [sort]);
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
    if (!example && !inbox?.data) return;
    if (selectedAccountId === 'all' || accounts.some(a => a.id === selectedAccountId)) return;
    const legacy = accounts.find(a => a.legacyId === selectedAccountId);
    setSelectedAccountId(legacy?.id ?? 'all');
  }, [example, inbox?.data, accounts, selectedAccountId]);
  const [drafts, setDrafts] = useState<Record<string, ChatDraft>>({});
  const [fileDrafts, setFileDrafts] = useState<Record<string, ChatAttachmentEntry[]>>({});
  const [composeModes, setComposeModes] = useState<Record<string, ChatComposerMode>>({});
  const [fileNotices, setFileNotices] = useState<Record<string, string>>({});
  const [taskDialogDraft, setTaskDialogDraft] = useState<QuickTaskDraft | null>(null);
  const itemsRef = useRef<ChatConversationRecord[]>(items);
  const scroll = useRef<HTMLDivElement | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);

  const sourceList: ChatConversationRecord[] = example ? items : liveItems;

  const activeAccount = accounts.find(a => a.id === selectedAccountId || a.legacyId === selectedAccountId);
  const { visible, unreadByAccount, loadedUnreadCount } = useMemo(() => {
    const unreadByAccount = new Map<string, number>();
    let loadedUnreadCount = 0;
    const visible = sourceList.filter((item) => {
      if (channel !== 'all' && item.channel !== channel) return false;
      const accountId = example ? exampleAccount(item).id : String(item.accountId);
      if (item.unread && item.status !== 'resolved') {
        unreadByAccount.set(accountId, (unreadByAccount.get(accountId) ?? 0) + 1);
      }
      if (selectedAccountId !== 'all' && accountId !== activeAccount?.id) return false;
      if (item.unread && item.status !== 'resolved') loadedUnreadCount++;
      if (filter === 'unread' && (!item.unread || item.status === 'resolved')) return false;
      if (filter === 'starred' && !item.starred) return false;
      if (filter === 'archived' && item.status !== 'resolved') return false;
      if (Object.hasOwn(chatStates, filter) && item.status !== filter) return false;
      return matchesChat(item, channel, item.status, q);
    });
    if (sort === 'oldest') visible.reverse();
    if (sort === 'unread') visible.sort((a, b) => Number(b.unread) - Number(a.unread));
    return { visible, unreadByAccount, loadedUnreadCount };
  }, [channel, example, filter, q, selectedAccountId, activeAccount?.id, sort, sourceList]);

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

  const layout = useChatLayout(Boolean(current));
  // Only fetch conversation message history when a conversation is explicitly opened!
  const history = useSocialInboxMessages(liveRow?.accountId, liveRow?.id, liveRow?.connection);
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
    navigateTo(chatLocation(id));
  }, []);

  const closeConversation = useCallback(() => {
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
      if (event.key !== 'Escape' || event.defaultPrevented || contextOpen ||
          document.querySelector('[role="menu"][data-open], [role="dialog"][data-open], [role="alertdialog"][data-open]')) return;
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
  }, [closeConversation, openedId, contextOpen]);

  const exampleConversation = example ? current : null;
  const messages = useMemo<ChatDisplayMessage[]>(() => example
    ? chatMessages(exampleConversation, exampleChatHistory(exampleConversation))
    : history.messages.map((message) => ({
        id: message.id,
        text: message.text,
        canQuote: message.canQuote, echo: message.echo, interaction: message.interaction,
        attachments: liveRow?.connection ? message.attachments?.map((file, index) => ({
          id: file.id || message.id + '-' + index, type: file.mediaType,
          name: file.filename, size: file.byteSize ?? 0,
          previewSource: file,
          remote: { ...connectionPrecondition(liveRow.connection!), id: file.id },
        })) : undefined,
        sentAt: message.sentAt ?? undefined,
        author: message.direction === 'system' ? ('system' as const) : message.outgoing ? ('operator' as const) : ('visitor' as const),
        status: message.deliveryStatus ?? undefined,
        ...chatTime({ sentAt: message.sentAt }),
      })), [exampleConversation, example, history.messages, liveRow?.connection, prefs, today]);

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
          email: current.email,
        }
      : liveRow && chatContactIdentity(liveRow);
    return {
      id, channel, from, name, live: !example,
      avatarUrl: readOptionalString(current, 'avatarUrl'),
      avatarIdentity: readOptionalString(current, 'avatarIdentity') ?? chatIdentity(current),
      ...identity,
      chatContext: {
        displayNumber,
        status,
        handle,
        account: example ? current.accountLabel : liveRow?.accountUsername || undefined,
        updatedAt: liveRow?.updatedAt,
        providerLabel: liveRow?.providerLabel,
        authorization: liveRow?.connection?.authGeneration,
        unreadCount: showUnreadDot ? liveRow?.unreadCount ?? undefined : undefined,
        presence,
        session,
        topic: example ? current.topic : undefined,
      },
    };
  }, [current, example, liveRow, presence, session, showUnreadDot]);
  // Refresh the selected contact without clearing the right panel during a
  // background head refresh. A removed selection is cleared before paint.
  useLayoutEffect(() => { onContactChange?.(selectedContact); }, [selectedContact, onContactChange]);
  useLayoutEffect(() => () => onContactChange?.(null), [onContactChange]);

  const currentStatus: ChatStateKey =
    current && Object.hasOwn(chatStates, current.status)
      ? (current.status as ChatStateKey)
      : 'open';
  const canReply = !!(
    current &&
    chatStates[currentStatus]?.replyable &&
    (example || (globalThis.isSecureContext && (!liveRow?.connection ||
      (liveRow.connection.connectionState === 'connected' && liveRow.connection.capabilities.textReply))))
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
  const accept = chatFileAccept(liveRow?.connection);
  const capabilities = liveRow?.connection ? chatCapabilities(liveRow.connection) : undefined;
  const quoted = draft.replyTo ? messages.find((message) => message.id === draft.replyTo) : undefined;
  const staleQuote = !!draft.replyTo && (!quoted?.canQuote || !capabilities?.quoteReply);
  const quote = draft.replyTo ? (staleQuote ? '原消息不可用，请取消引用' : quoted?.text || '附件') : undefined;
  const choices = draft.quickReplies;
  const invalidChoices = !!choices?.length && (choices.length > (capabilities?.quickReplyLimit ?? 0) || !!attachments.length);
  const interaction = draft.replyTo || choices?.length ? {
    replyToExternalMessageId: draft.replyTo,
    quickReplies: choices?.map((title) => ({ title, payload: title })),
  } : undefined;
  const expires = history.replyWindow?.state === 'open' ? history.replyWindow.expiresAtMs : null;
  const [, tickWindow] = useState(0);
  useEffect(() => {
    if (!expires || expires <= Date.now()) return;
    const timer = window.setTimeout(() => tickWindow((n) => n + 1), expires - Date.now() + 1);
    return () => window.clearTimeout(timer);
  }, [expires]);
  const closed = history.replyWindow?.state === 'closed' || (!!expires && expires <= Date.now());
  const canSubmit = canReply && !closed && !staleQuote && !invalidChoices;
  const quoteMessage = useCallback((replyTo: string) => {
    setDrafts((prev) => ({ ...prev, [draftKey]: { ...prev[draftKey], replyTo } }));
  }, [draftKey]);
  const unreadIncomplete = !example && (inbox?.data?.accounts ?? []).some((account) =>
    (selectedAccountId === 'all' || account.id === selectedAccountId || account.legacyId === selectedAccountId) &&
    (channel === 'all' || account.channel === channel) &&
    (account.unreadCounts === false || liveItems.some(({ row }) =>
      row.accountId === account.id && row.unreadCounts === false)));
  const unavailableProviderLabel = inbox?.data?.unavailableProviders?.map(chatProviderLabel).join('、');
  const {
    sending, busy, setBusy, send, activeResolution, activeResolutionCanResolve,
    resolutionOpen, setResolutionOpen, resolveReplyIntent,
  } = useChatSend({
    id: currentId, liveRow, inbox, history, draftKey, value: draft.body?.trim() ?? '',
    attachment: attachments[0], interaction,
    setFileNotice, clearDraft: () => {
      setDrafts((previous) => ({ ...previous, [draftKey]: {} }));
      setFileDrafts((previous) => ({ ...previous, [draftKey]: [] }));
    },
  });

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

  async function toggleStar() {
    if (!current || savingStar) return;
    const starred = !current.starred;
    if (example) {
      if (!patch(current.id, { starred }, true)) notify.error({ title: '未能保存会话星标' });
      return;
    }
    if (liveRow?.connection?.connectionState !== 'connected' || !inbox?.setStar) return;
    const scopeKey = getMemoryCacheScope();
    setSavingStar(true);
    try {
      await inbox.setStar(liveRow.connection, liveRow.id, starred);
    } catch {
      notify.error({ title: '星标更新失败，请刷新会话后重试', scopeKey });
    } finally {
      setSavingStar(false);
    }
  }

  function choose(x: ChatConversationRecord) {
    openConversation(x.id);
    if (x.unread) patch(x.id, { unread: false });
  }

  function move(next: ChatStateKey) {
    if (!current || next === current.status || !Object.hasOwn(chatStates, next)) return;
    const persisted = patch(current.id, { status: next });
    if (!persisted) notify.error({ title: '无法保存会话状态，刷新后不会保留。' });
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
    if (!example) {
      const file = files[0];
      const ext = file.name.toLowerCase().match(/\.[^.]+$/)?.[0];
      const limit = capabilities?.attachmentMaxBytes ?? 0;
      let error = '';
      if (choices?.length) error = '快捷回复选项只能随文字发送，请先清空选项。';
      else if (attachments.length || files.length !== 1) error = '每次只能发送一个附件。';
      else if (!accept || !ext || !accept.split(',').includes(ext)) error = '该渠道不支持此文件，请选择 ' + accept;
      else if (!file.size || file.size > limit) error = '请选择非空且不超过 ' + limit / 1048576 + ' MB 的文件。';
      else if (liveRow?.connection?.channel !== 'website' && /^\.(png|jpe?g)$/.test(ext) && file.size > 5 * 1048576)
        error = '该渠道的图片不能超过 5 MB。';
      if (error) {
        setFileNotice(current.id, error);
        return [];
      }
    }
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
      (composeMode === 'reply' && (!canSubmit || (!!expires && expires <= Date.now()))) ||
      (!value && !attachments.length)
    )
      return;
    const id = current.id;
    if (!example) {
      if (attachments.length && !accept) return setFileNotice(id, '当前连接暂不支持附件。');
      if (attachments.length && value && liveRow?.connection?.provider !== 'native_website')
        return setFileNotice(id, '该渠道请分开发送文字和附件。');
      return send();
    }
    const note = composeMode === 'note';
    const logKey = note ? 'internalNotes' : 'replies';
    const sentAt = new Date().toISOString();
    let filesSaved = false;
    sending.current = true;
    setBusy(true);
    const scopeKey = getMemoryCacheScope();
    setFileNotice(id, '');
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
      if (!persisted) notify.error({ title: '浏览器未能保存这条内容，刷新后不会保留。', scopeKey });
    } catch {
      if (filesSaved) await chatAttachmentStore.removeLocalAttachments(attachments).catch(() => {});
      notify.error({ title: '无法保存这条内容，文字和附件仍在输入框，可重试。', scopeKey });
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

  useChatRead(liveRow, history, scroll);

  useScrollTopFade(listScrollRef, current?.id);
  useScrollTopFade(scroll, current?.id);
  const listScopeKey = `chat:${example ? 'demo' : 'live'}:${channel}:${selectedAccountId}:${filter}:${sort}:${q.trim()}`;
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
    enabled: isVirtualized && layout.showList,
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
    ready: !loadingConversations && layout.showList,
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
    enabled: layout.showList,
  });


  const filters = chatFilters(example, canStar, loadedUnreadCount);
  const filterTitle = filter === 'all' ? '对话列表' : filters.find(row => row.id === filter)?.name ?? '会话';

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

  function leaveDetail() {
    layout.closeNavigation();
    if (openedId) closeConversation();
  }
  function changeFilter(next: ChatNavFilter) {
    setFilter(next);
    leaveDetail();
  }
  function search(next: string) {
    setQ(next);
    if (openedId) closeConversation();
  }
  const detail = current && (
    <section
      className="cx-detail workspace-pane-inset"
      aria-label="会话详情"
      aria-busy={loadingHistory}
    >
      <header className="cx-detail-head workspace-split-toolbar workspace-pane-header cx-main-header">
        {!layout.showNav && !layout.split && (
          <WorkspaceSidebarToggleButton collapsed onToggle={layout.toggleNav} />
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
        <WorkspaceAction
          className="flex min-w-0 items-center gap-(--space-workspace-list-gap) text-start"
          aria-label={`查看 ${current.from} 的资料`}
          onClick={() => selectTool('contact')}
        >
          <ContactAvatar
            className={example ? 'hidden @xs/workspace-pane:inline-flex' : undefined}
            identity={readOptionalString(current, 'avatarIdentity') ?? chatIdentity(current)}
            channel={current.channel}
            providerAvatarUrl={readOptionalString(current, 'avatarUrl')}
            displayName={current.from}
            presence={presence}
          />
          <span className="cx-visitor">
            <strong>{current.from}</strong>
            {presence && <span className="sr-only">访客状态：{chatPresenceLabel[presence]}</span>}
            <small>
              {displayNumber && <span data-slot="chat-display-number">{displayNumber} · </span>}
              {example ? current.name : current.accountLabel || current.name}
            </small>
          </span>
        </WorkspaceAction>
        <div className="cx-detail-actions ms-auto flex shrink-0 items-center gap-(--space-workspace-list-gap)">
          {canStar && (example || liveRow?.connection?.connectionState === 'connected') && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="cx-icon"
              aria-label={current.starred ? '取消星标' : '标记星标'}
              aria-pressed={!!current.starred}
              disabled={savingStar}
              onClick={() => void toggleStar()}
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
            onClick={() =>
              activeFind
                ? closeFind()
                : setMessageFind({ scope: viewIdentity, input: '', query: '', selectedId: null })
            }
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
                title: `回复客户消息：${current.from}`,
                actionType: 'continue_chat',
                originType: 'chat',
                customerLabel: current.from,
                links: [
                  {
                    entityType: 'chat_conversation',
                    entityRef: liveRow?.id ?? current.id,
                    sourceAccountRef: liveRow?.accountId ?? '',
                    label: current.from,
                    subtitle: current.channel,
                  },
                ],
              })
            }
          >
            <SquareCheckBig className="size-3.5" aria-hidden="true" />
            <span className="hidden @md/workspace-pane:inline text-xs">添加待办</span>
          </Button>
        </div>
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
            onCompositionStart={() => {
              composingFind.current = true;
            }}
            onCompositionEnd={(event) => {
              composingFind.current = false;
              changeFind(event.currentTarget.value, true);
            }}
            onChange={(event) => changeFind(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing || composingFind.current)
                return;
              event.preventDefault();
              moveFind(event.shiftKey ? -1 : 1);
            }}
          />
          <div className="ml-auto flex items-center gap-2">
            <span
              role="status"
              className="shrink-0 text-xs text-muted-foreground"
              aria-label="已加载消息匹配情况"
            >
              {activeFind.query.trim()
                ? findIds.length
                  ? `已加载 · ${findActiveIndex + 1}/${findIds.length}`
                  : '已加载消息无匹配'
                : '仅已加载消息'}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="上一匹配消息"
              disabled={findIds.length < 2}
              onClick={() => moveFind(-1)}
            >
              <ChevronUp aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="下一匹配消息"
              disabled={findIds.length < 2}
              onClick={() => moveFind(1)}
            >
              <ChevronDown aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="关闭消息查找"
              onClick={closeFind}
            >
              <X aria-hidden="true" />
            </Button>
          </div>
        </div>
      )}
      <ResizablePanelGroup orientation="vertical" className="cx-vertical-split min-h-0 flex-1">
        <ResizablePanel minSize="7rem" className="cx-thread-panel">
          {/* ChatMessageHistory owns the scroll anchor for virtualized history and search. */}
          <MessageScrollerProvider
            key={current.id}
            autoScroll={!findActiveId && messages.length < LIST_DEFAULTS.virtualizeThreshold}
          >
            <MessageScroller className="cx-thread-scroll min-w-0 flex-1">
              <MessageScrollerViewport
                className="cx-thread-viewport workspace-scroll-no-gutter"
                ref={scroll}
                aria-label="聊天记录"
              >
                <MessageScrollerContent className={undefined}>
                  <div className="cx-thread workspace-content-width" data-content-width="reading">
                    <div data-chat-history-controls="">
                      {capabilities?.recentHistoryLimit != null &&
                        history.messages.length >= capabilities.recentHistoryLimit && (
                        <p className="text-xs text-muted-foreground" role="note">
                          Instagram 仅提供此会话最近 {capabilities.recentHistoryLimit} 条消息的详情。
                        </p>
                      )}
                      {capabilities?.textReply &&
                        !globalThis.isSecureContext &&
                        !liveRow?.archived && (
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
                      onQuote={
                        capabilities?.quoteReply &&
                        canReply &&
                        !busy &&
                        !closed &&
                        !liveRow?.archived
                          ? quoteMessage
                          : undefined
                      }
                      scrollElementRef={scroll}
                      refreshing={history.refreshing}
                      contact={current.from}
                      identity={chatIdentity(current)}
                      avatarIdentity={readOptionalString(current, 'avatarIdentity')}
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
            <ResizableHandle withHandle className="cx-composer-grip" aria-label="调整回复框高度" />
            <ResizablePanel
              defaultSize={example ? '13rem' : '8rem'}
              minSize={example ? '10rem' : '6rem'}
              maxSize="23rem"
              groupResizeBehavior="preserve-pixel-size"
              className="cx-bottom-panel"
            >
              <div className="cx-bottom workspace-content-width" data-content-width="reading">
                {!example && capabilities?.replyWindowEnforced && (
                  <p className="text-xs text-muted-foreground" role="note">
                    {closed
                      ? '普通回复时限已过，请等待客户再次发来消息。'
                      : invalidChoices
                        ? '当前渠道不支持这些快捷回复选项，请调整后发送。'
                        : expires
                          ? '普通回复截止 ' +
                            new Date(expires).toLocaleString() +
                            '，以平台校验为准。'
                          : '回复须符合平台规定的时限，是否可发送以平台实际校验为准。'}
                  </p>
                )}
                <ChatComposer
                  key={draftKey}
                  recipient={current.from}
                  mode={composeMode}
                  canReply={canSubmit}
                  quickReplyLimit={capabilities?.quickReplyLimit}
                  quote={quote}
                  plainText={!example}
                  accept={choices?.length ? undefined : accept}
                  onMode={(mode) => {
                    if (busy || (mode === 'reply' && !canReply)) return;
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
                {fileNotice && (
                  <p className="cx-status" role="status">
                    <Check className="size-3.5" />
                    {fileNotice}
                  </p>
                )}
                {activeResolution && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      activeResolutionCanResolve ? setResolutionOpen(true) : void send(true)
                    }
                  >
                    {activeResolutionCanResolve ? '核对发送结果' : '重新检查发送状态'}
                  </Button>
                )}
              </div>
            </ResizablePanel>
          </>
        )}
      </ResizablePanelGroup>
    </section>
  );

  const list = layout.showList && (
    <section
      className="cx-detail cx-directory workspace-pane-inset"
      aria-label="会话列表"
      aria-busy={loadingConversations}
    >
      <header className="workspace-split-toolbar workspace-pane-header cx-main-header">
        <div className="flex min-w-0 items-center gap-1">
          {!layout.showNav && (
            <WorkspaceSidebarToggleButton collapsed onToggle={layout.toggleNav} />
          )}
          <h1 className="truncate text-sm font-semibold" title={filterTitle}>
            {filterTitle}
          </h1>
          <span className="cx-list-total">
            <WorkspaceNavigationCount title="已加载的会话">
              {visible.length}
            </WorkspaceNavigationCount>
          </span>
        </div>
        <div className="flex shrink-0 items-center">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="会话筛选"
                  title="会话筛选"
                />
              }
            >
              <ListFilter aria-hidden="true" />
            </DropdownMenuTrigger>
            <WorkspaceMenuContent align="end" aria-label="会话筛选">
              <DropdownMenuRadioGroup
                value={filter}
                onValueChange={(next: ChatNavFilter) => changeFilter(next)}
              >
                {filters.map(({ id, name, icon }) => (
                  <WorkspaceMenuItem
                    key={id}
                    kind="radio"
                    rowId={id}
                    value={id}
                    label={name}
                    icon={icon}
                  />
                ))}
              </DropdownMenuRadioGroup>
            </WorkspaceMenuContent>
          </DropdownMenu>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="会话排序"
                  title={sortLabels[sort]}
                />
              }
            >
              <ArrowUpDown aria-hidden="true" />
            </DropdownMenuTrigger>
            <WorkspaceMenuContent align="end" aria-label="会话排序">
              <DropdownMenuRadioGroup
                value={sort}
                onValueChange={(value: keyof typeof sortLabels) => setSort(value)}
              >
                {Object.entries(sortLabels).map(([value, label]) => (
                  <WorkspaceMenuItem
                    key={value}
                    kind="radio"
                    rowId={value}
                    value={value}
                    label={label}
                  />
                ))}
              </DropdownMenuRadioGroup>
            </WorkspaceMenuContent>
          </DropdownMenu>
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
          {(
            [
              ['单列', Square, false],
              ['双列', Columns2, true],
            ] as const
          ).map(([label, Icon, double]) => (
            <ActionTooltip
              key={label}
              label={double && !layout.canSplit ? '加宽窗口可显示双列' : label}
              trigger={
                <Button
                  type="button"
                  variant={layout.split === double ? 'secondary' : 'ghost'}
                  size="icon-sm"
                  aria-label={label}
                  aria-pressed={layout.split === double}
                  aria-disabled={double && !layout.canSplit}
                  onClick={() => {
                    if (double && !layout.canSplit) return;
                    layout.chooseLayout(double);
                    if (!double && openedId) closeConversation();
                  }}
                >
                  <Icon aria-hidden="true" />
                </Button>
              }
            />
          ))}
        </div>
      </header>
      {!layout.showNav && !layout.narrow && (
        <WorkspaceSearch
          appearance="surface"
          aria-label="搜索会话"
          placeholder="搜索联系人或消息"
          rootClassName="mb-2 shrink-0"
          value={q}
          onChange={(event) => search(event.target.value)}
        />
      )}
      {!layout.showNav && activeAccount && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="mb-2 max-w-full self-start"
          aria-label="清除账号筛选"
          onClick={() => {
            setSelectedAccountId('all');
            leaveDetail();
          }}
        >
          <span className="truncate">{activeAccount.label}</span>
          <X aria-hidden="true" />
        </Button>
      )}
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
                void inbox
                  .fetchNextPage(targetPage?.connectionId)
                  .then(() =>
                    setLinkFailure((failure) => (failure?.id === openedId ? null : failure)),
                  );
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
        ) : !linkError &&
          !loadingConversations &&
          !visible.length &&
          (inbox?.error || inbox?.data?.failedAccountIds.length || unavailableProviderLabel) ? (
          <ListError
            message={
              inbox?.error ||
              (unavailableProviderLabel
                ? unavailableProviderLabel + ' 暂时无法读取，无法确认列表为空。'
                : '有账号的会话未能读取，无法确认列表为空。')
            }
            onRetry={() => inbox?.refresh(selectedPage?.connectionId)}
          />
        ) : !visible.length && !linkError ? (
          <ListEmpty
            centered={!q.trim()}
            isSearchResult={Boolean(q.trim())}
            title={
              q.trim()
                ? '当前已加载会话没有匹配项'
                : filter === 'all'
                  ? '暂无会话'
                  : `暂无${filterTitle}`
            }
            description={
              !q.trim() && filter === 'all'
                ? '已连接渠道的新入站私信与客户对话将显示在此处。'
                : undefined
            }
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
                    ref={!example && x.channel === 'instagram' ? observeRow : undefined}
                    data-workspace-row={x.id}
                    data-chat-row-key={x.id}
                    data-account-id={example ? exampleAccount(x).id : String(x.accountId)}
                    aria-current={(current?.id ?? focusedKey) === x.id ? 'true' : undefined}
                    className={'cx-row workspace-current-row ' + (x.unread ? 'cx-unread' : '')}
                    onClick={() => choose(x)}
                  >
                    <ContactAvatar
                      size="lg"
                      coloredChannel
                      identity={readOptionalString(x, 'avatarIdentity') ?? chatIdentity(x)}
                      channel={x.channel}
                      providerAvatarUrl={avatarUrl}
                      displayName={x.from}
                      presence={
                        x.presence === 'online' || x.presence === 'offline' ? x.presence : undefined
                      }
                    />
                    <span className="cx-row-body">
                      <span className="cx-row-head">
                        <strong>{x.from}</strong>
                        {handleLabel && <span className="cx-row-handle">· {handleLabel}</span>}
                        {viaLabel && !activeAccount && (
                          <span className="cx-row-via">· {viaLabel}</span>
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
                      {viaLabel && !activeAccount && (
                        <span className="cx-row-account">{viaLabel}</span>
                      )}
                    </span>
                    <span className="cx-row-side">
                      <small className="cx-row-time">
                        {latest?.time ??
                          (example ? x.time : chatTime({ sentAt: x.time }, new Date(nowMs)).time)}
                      </small>
                      {showUnreadDot &&
                        Boolean(x.unread) &&
                        (typeof x.unreadCount === 'number' && x.unreadCount > 0 ? (
                          <WorkspaceNavigationCount title={`${x.unreadCount} 条未读消息`}>
                            {x.unreadCount}
                          </WorkspaceNavigationCount>
                        ) : (
                          <span className="cx-dot" aria-label="未读" />
                        ))}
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
              onRetry={
                listNextPageRequiresRefresh
                  ? () => inbox.refresh(selectedPage?.connectionId)
                  : () => void inbox.fetchNextPage(selectedPage?.connectionId)
              }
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
    </section>
  );

  return (
    <WorkspaceSplit
      ref={layout.frame}
      className="cx"
      sheetEdges="start end"
      narrow="switch"
      activePane={layout.narrow && layout.showNav ? 'sidebar' : 'main'}
      onCompactChange={layout.setNarrow}
    >
      {layout.showNav && (
        <ChatSidebar
          example={example}
          filter={filter}
          onFilterChange={changeFilter}
          query={q}
          onSearchChange={search}
          accounts={accounts}
          selectedAccountId={activeAccount?.id ?? 'all'}
          onAccountChange={(accountId) => {
            setSelectedAccountId(accountId);
            leaveDetail();
          }}
          filters={filters}
          unreadByAccount={unreadByAccount}
          onCollapseSidebar={layout.toggleNav}
        />
      )}
      <WorkspaceSplitMain ref={layout.main} aria-label="聊天收件箱">
        <ResizablePanelGroup
          orientation="horizontal"
          disabled={!layout.split}
          resizeTargetMinimumSize={{ fine: 20, coarse: 34 }}
          onLayoutChanged={layout.remember}
          data-chat-layout={layout.split ? 'double' : 'single'}
        >
          <ResizablePanel id="chat-list" panelRef={layout.list} {...layout.listSize}>
            {list}
          </ResizablePanel>
          {layout.split && (
            <ResizableHandle
              className="workspace-split-handle"
              aria-label="调整联系人列表宽度"
              title="拖动调整宽度，双击恢复默认"
              withHandle
              disableDoubleClick
              onDoubleClick={layout.resetWidth}
            />
          )}
          <ResizablePanel
            id="chat-reader"
            minSize={layout.split ? '64%' : '0%'}
            maxSize={layout.showList && !layout.split ? '0%' : '100%'}
          >
            {detail ||
              (layout.split && (
                <ListEmpty
                  centered
                  title="选择一条会话"
                  description="从左侧列表选择联系人，查看消息并回复。"
                />
              ))}
          </ResizablePanel>
        </ResizablePanelGroup>
      </WorkspaceSplitMain>
      <AlertDialog
        open={resolutionOpen && Boolean(activeResolution)}
        onOpenChange={(open: boolean) => {
          if (!open && !busy) setResolutionOpen(false);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>核对聊天回复的发送结果</AlertDialogTitle>
            <AlertDialogDescription>
              请在原来的平台账号中打开对应会话，核实这条回复是否确实发出。
              选择未发送可能允许下一次重新提交，只有在确定原消息未发出时才能选择。
              本操作只记录核实结果，不直接发送消息。
              {activeResolution?.localAttempt
                ? ' 此为旧版浏览器的本地记录，不是平台送达回执。'
                : ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => setResolutionOpen(false)}
            >
              稍后核对
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => void resolveReplyIntent('user_confirmed_sent')}
            >
              我已核实：已发送
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => void resolveReplyIntent('user_confirmed_not_sent')}
            >
              我已核实：未发送
            </Button>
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
