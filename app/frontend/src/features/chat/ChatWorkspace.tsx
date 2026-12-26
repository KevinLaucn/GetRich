import { useScrollTopFade } from '@/hooks/useScrollTopFade';
import { getActiveCacheScopeKey, getCacheSessionGeneration, getUiViewState, setUiViewState } from '@/lib/query-client';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { QuickTaskDialog, type QuickTaskDraft } from '@/components/common/QuickTaskDialog';
import { createTaskAndRefresh } from '@/services/tasks';
import { SquareCheckBig } from 'lucide-react';
import {
  WorkspaceListHeader,
  WorkspaceSplit,
  WorkspaceSplitMain,
} from '@/components/common/WorkspaceSplit';
import { Button } from '@/components/ui/button';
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
import { ArrowLeft, Check, RefreshCw, Star } from 'lucide-react';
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
  formatChatConversationNumber,
  type ChatReplyEntry,
} from './chat-state';
import type { ChatStateKey } from '@/lib/chat-record';
import { ChatStatusMenu } from './ChatStatusMenu';
import { ChatSidebar, type ChatNavFilter } from './ChatSidebar';
import {
  socialReplyFailure,
  useSocialInboxMessages,
  type SocialInboxState,
} from './useSocialInbox';
import { chatTime } from '@/lib/chat-time';
import {
  chatReplyAttemptStorageKey,
  chatReplyFingerprint,
  loadChatReplyAttempts,
  saveChatReplyAttempts,
} from './chat-reply-attempt';
import { useDateTimeState } from '@/lib/datetime/index';
import { dayKey } from '@/lib/local-date';
import { chatChannelNames, type ChatChannelKey } from '@/config/chat-channels';
import { workspacePaths } from '@/config/page-paths';
import { requestAccountOperation } from '@/services/http-client';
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
  if (channel !== 'whatsapp' && channel !== 'website' && !clean.startsWith('@') && !clean.startsWith('+') && !clean.includes('@')) {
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

function readOptionalString(record: object, key: 'avatarUrl' | 'handle'): string | undefined {
  const value = (record as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export interface ChatWorkspaceProps {
  channel: string;
  onContactChange?: (contact: ChatConversationRecord | null) => void;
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
  const [drafts, setDrafts] = useState<Record<string, ChatDraft>>({});
  const [notice, setNotice] = useState('');
  const [fileDrafts, setFileDrafts] = useState<Record<string, ChatAttachmentEntry[]>>({});
  const [composeModes, setComposeModes] = useState<Record<string, ChatComposerMode>>({});
  const [fileNotices, setFileNotices] = useState<Record<string, string>>({});
  const [taskDialogDraft, setTaskDialogDraft] = useState<QuickTaskDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const replyAttempts = useRef({
    generation: getCacheSessionGeneration(),
    byConversation: new Map<string, Map<string, string>>(),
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
        if (liveAccountId !== selectedAccountId) return false;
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
  }, [channel, example, filter, q, selectedAccountId, sourceList]);

  const loadedUnreadCount = useMemo(
    () =>
      sourceList.filter((item) => {
        if (!example && selectedAccountId !== 'all') {
          const liveAccountId = (item as { row?: { accountId: string } }).row?.accountId;
          if (liveAccountId !== selectedAccountId) return false;
        }
        return Boolean(item.unread) && (channel === 'all' || item.channel === channel);
      }).length,
    [channel, example, selectedAccountId, sourceList],
  );

  const current = useMemo(
    () => (openedId ? (visible.find((x) => x.id === openedId) ?? null) : null),
    [openedId, visible],
  );
  const liveRow = useMemo(
    () =>
      example || !current
        ? undefined
        : liveItems.find((item) => item.id === current.id)?.row,
    [current, example, liveItems],
  );

  // Only fetch conversation message history when a conversation is explicitly opened!
  const history = useSocialInboxMessages(liveRow?.accountId, liveRow?.id);
  const loadingConversations = !example && Boolean(inbox?.loading && !inbox.data);
  const loadingHistory = Boolean(liveRow && history.initialLoading);
  const linkError = !example && openedId && !current
    ? (linkFailure?.id === openedId ? linkFailure.message : inbox?.nextPageError)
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
      if (inbox.isFetching) return;
      if (inbox.nextPageError) {
        // A failed cursor is not an exhausted inbox. Even a successful
        // background head refresh must not silently restart this lookup.
        if (linkFailure?.id !== openedId) {
          setLinkFailure({ id: openedId, message: inbox.nextPageError });
        }
        return;
      }
      if (linkFailure?.id === openedId || (!inbox.data && inbox.error)) return;
      if (inbox.hasNextPage) {
        void inbox.fetchNextPage();
        return;
      }
    }
    navigateTo(chatLocation(null), { replace: true });
  }, [current, example, inbox, linkFailure, loadingConversations, openedId]);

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
        text: message.text,
        sentAt: message.sentAt ?? undefined,
        author: message.outgoing ? ('operator' as const) : ('visitor' as const),
        status: message.deliveryStatus ?? undefined,
        ...chatTime({ sentAt: message.sentAt }),
      })), [exampleConversation, example, history.messages, prefs, today]);

  const displayNumber = formatChatConversationNumber(current?.displayNumber);
  const presence = example ? exampleChatVisitorSession(current)?.presence : undefined;

  const selectedContact = useMemo(
    () => !example && current
      ? { ...current, time: chatTime({ sentAt: current.time }).time }
      : current,
    [current, example, prefs, today],
  );
  useEffect(() => {
    onContactChange?.(selectedContact ?? null);
  }, [selectedContact, onContactChange]);

  const currentStatus: ChatStateKey =
    current && Object.hasOwn(chatStates, current.status)
      ? (current.status as ChatStateKey)
      : 'open';
  const canReply = !!(
    current &&
    chatStates[currentStatus]?.replyable &&
    (example || globalThis.isSecureContext)
  );
  const currentId = current?.id ?? '';
  const composeMode: ChatComposerMode = canReply ? (composeModes[currentId] ?? 'reply') : 'note';
  const draftKey = currentId + ':' + composeMode;
  const draft = drafts[draftKey] ?? {};
  const attachments = fileDrafts[draftKey] ?? [];
  const fileNotice = fileNotices[currentId] ?? '';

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
    setFileNotices((prev) => ({ ...prev, [id]: message }));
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
      if (!liveRow || liveRow.archived || !value || !globalThis.isSecureContext) return;
      const scope = getActiveCacheScopeKey();
      const generation = getCacheSessionGeneration();
      if (!scope) {
        setFileNotice(id, '账号状态已更新，请重新打开会话后再发送。');
        return;
      }
      const isCurrent = () =>
        scope === getActiveCacheScopeKey() && generation === getCacheSessionGeneration();
      const attemptStorageKey = chatReplyAttemptStorageKey(scope, liveRow.accountId, liveRow.id);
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
        const attempts = byConversation.get(attemptStorageKey) ?? loadChatReplyAttempts(attemptStorageKey);
        const existingKey = attempts.get(digest);
        const key = existingKey ?? crypto.randomUUID();
        attempts.set(digest, key);
        byConversation.set(attemptStorageKey, attempts);
        const persisted = saveChatReplyAttempts(attemptStorageKey, attempts);
        function settle() {
          if (!isCurrent()) return;
          attempts.delete(digest);
          if (!attempts.size) byConversation.delete(attemptStorageKey);
          saveChatReplyAttempts(attemptStorageKey, attempts);
        }
        try {
          await requestAccountOperation('socialInboxReply', {
            body: {
              accountId: liveRow.accountId,
              conversationId: liveRow.id,
              text: value,
              idempotencyKey: key,
            },
          });
          if (!isCurrent()) return;
          settle();
          setDrafts((previous) => ({ ...previous, [draftKey]: {} }));
          setFileNotice(id, '已提交，送达状态以平台回执为准。');
          inbox?.refresh();
        } catch (error: unknown) {
          if (!isCurrent()) return;
          const failure = socialReplyFailure(error);
          if (!existingKey && failure.definitelyNotSent) settle();
          setFileNotice(id, failure.message + (!failure.definitelyNotSent && !persisted
            ? ' 浏览器无法保存重试凭据，刷新后请先核对聊天记录，避免重复发送。'
            : ''));
        }
      } catch {
        if (isCurrent()) setFileNotice(id, '无法安全准备回复，请稍后重试。');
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

  const repliesLength = Array.isArray(current?.replies) ? current.replies.length : 0;
  const internalNotesLength = Array.isArray(current?.internalNotes)
    ? current.internalNotes.length
    : 0;
  useEffect(() => {
    if (scroll.current && !scroll.current.querySelector('.cx-virtual-history')) {
      scroll.current.scrollTop = scroll.current.scrollHeight;
    }
  }, [current?.id, repliesLength, internalNotesLength]);

  const firstLiveMessage = history.messages[0]?.id;
  const previousLive = useRef<{ conversation?: string; first?: string }>({});
  useEffect(() => {
    if (
      liveRow &&
      firstLiveMessage &&
      scroll.current && !scroll.current.querySelector('.cx-virtual-history') &&
      (previousLive.current.conversation !== current?.id || !previousLive.current.first)
    ) {
      scroll.current.scrollTop = scroll.current.scrollHeight;
    }
    previousLive.current = { conversation: current?.id, first: firstLiveMessage };
  }, [liveRow, current?.id, firstLiveMessage]);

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
      />
      <WorkspaceSplitMain
        className="cx-detail workspace-pane-inset"
        aria-label={current ? '会话详情' : filterTitle}
        aria-busy={loadingConversations || loadingHistory}
      >
        {current ? (
          <>
            <header
              className="cx-detail-head workspace-split-toolbar workspace-content-width"
              data-content-width="reading"
            >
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
                  {current.name}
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
                        entityRef: current.id,
                        sourceAccountRef: typeof current.accountId === 'string' ? current.accountId : '',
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
              {(example || (liveRow && !liveRow.archived)) && (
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
                      <ChatComposer
                        key={current.id}
                        recipient={current.from}
                        mode={composeMode}
                        canReply={canReply}
                        plainText={!example}
                        onMode={(mode) => {
                          if (busy || (mode === 'reply' && !canReply)) return;
                          setNotice('');
                          setFileNotice(current.id, '');
                          setComposeModes((prev) => ({ ...prev, [current.id]: mode }));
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
                    </div>
                  </ResizablePanel>
                </>
              )}
            </ResizablePanelGroup>
          </>
        ) : (
          <>
            <WorkspaceListHeader
              heading="h1"
              actions={inbox ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="刷新会话"
                  disabled={inbox.loading}
                  onClick={inbox.refresh}
                >
                  <RefreshCw aria-hidden="true" />
                </Button>
              ) : undefined}
            >
              {filterTitle}
            </WorkspaceListHeader>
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
                    hasNextPage: Boolean(inbox.hasNextPage),
                    isFetchingNextPage: Boolean(inbox.isFetching),
                    hasError: Boolean(inbox.error || linkError),
                  })
                ) {
                  void inbox.fetchNextPage();
                }
              }}
            >

              {linkError && !inbox?.isFetchingNextPage && (
                <ListError
                  title="会话链接暂时无法打开"
                  message={linkError}
                  onRetry={() => {
                    if (!inbox) return;
                    if (inbox.hasNextPage && !inbox.nextPageRequiresRefresh) {
                      void inbox.fetchNextPage().then(() => setLinkFailure((failure) =>
                        failure?.id === openedId ? null : failure));
                    } else {
                      setLinkFailure(null);
                      inbox.refresh();
                    }
                  }}
                />
              )}
              {loadingConversations && !visible.length ? (
                <ListSkeleton rows={8} />
              ) : !linkError && !loadingConversations && inbox?.error && !visible.length ? (
                <ListError message={inbox.error} onRetry={inbox.refresh} />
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
                  {Boolean(inbox?.data?.failedAccountIds.length) && (
                    <p className="px-3 py-2 text-xs text-muted-foreground" role="status">
                      有账号的会话未能读取，请检查 Zernio 私信权限后刷新。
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
                      const viaLabel = formatViaAccount(x.name, x.channel);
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
                            identity={chatIdentity(x)}
                            channel={x.channel}
                            providerAvatarUrl={avatarUrl}
                            displayName={x.from}
                          />
                          <span className="cx-row-body">
                            <span className="cx-row-head">
                              <strong>{x.from}</strong>
                              {handleLabel && (
                                <span className="cx-row-handle">· {handleLabel}</span>
                              )}
                              {viaLabel && (
                                <span className="cx-row-via">· via {viaLabel}</span>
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
              {inbox && !linkError && (visible.length > 0 || inbox.hasNextPage) ? (
                inbox.nextPageError ? (
                  <ListError
                    title="加载下一页失败"
                    message={inbox.nextPageError}
                    retryLabel={inbox.nextPageRequiresRefresh ? '刷新列表' : '重试'}
                    onRetry={inbox.nextPageRequiresRefresh ? inbox.refresh : () => void inbox.fetchNextPage()}
                  />
                ) : (
                  <ListLoadingMore
                    hasNextPage={Boolean(inbox.hasNextPage)}
                    isFetchingNextPage={Boolean(inbox.isFetching)}
                    isError={Boolean(inbox.error) && visible.length > 0}
                    onLoadMore={() => void inbox.fetchNextPage()}
                  />
                )
              ) : null}
            </div>
          </>
        )}
      </WorkspaceSplitMain>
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
