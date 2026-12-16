import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { WorkspaceSearch } from '@/components/common/WorkspaceField';
import {
  WorkspaceSplit,
  WorkspaceSplitMain,
  WorkspaceSplitSidebar,
} from '@/components/common/WorkspaceSplit';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/common/SegmentedControl';
import { Skeleton } from '@/components/ui/skeleton';
import { Message, MessageAvatar, MessageContent } from '@/components/ui/message';
import React, { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { ArrowLeft, Check, Inbox, MessageCircle, RefreshCw, Star } from 'lucide-react';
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
import { useMessageListGlide } from '@/hooks/useListGlide';
import { ListGlide } from '@/components/common/ListGlide';
import { ChatStatusMenu } from './ChatStatusMenu';
import { useSocialInboxMessages, type SocialInboxState } from './useSocialInbox';
import { chatTime } from '@/lib/chat-time';
import { chatChannelNames, type ChatChannelKey } from '@/config/chat-channels';
import { workspacePaths } from '@/config/page-paths';
import { requestAccountOperation } from '@/services/http-client';
import { socialReplyFailure } from './useSocialInbox';
import './chat-workspace.css';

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
  const liveItems = useMemo(() => (inbox?.data?.conversations ?? []).map((row) => ({
    row,
    id: `${row.accountId}:${row.id}`,
    from: row.name,
    name: inbox?.data?.accounts.find((account) => account.id === row.accountId)?.label
      ?? chatChannelNames[row.channel as ChatChannelKey],
    channel: row.channel,
    body: row.preview,
    time: chatTime({ sentAt: row.updatedAt }).time,
    topic: '',
    unread: row.unread,
    status: row.archived ? 'resolved' : 'open',
  })), [inbox?.data]);
  const [selection, setSelection] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState<ChatStateKey>('open');
  const [drafts, setDrafts] = useState<Record<string, ChatDraft>>({});
  const [notice, setNotice] = useState('');
  const [mobileThread, setMobileThread] = useState(false);
  const [fileDrafts, setFileDrafts] = useState<Record<string, ChatAttachmentEntry[]>>({});
  const [composeModes, setComposeModes] = useState<Record<string, ChatComposerMode>>({});
  const [fileNotices, setFileNotices] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const replyAttempts = useRef(new Map<string, Map<string, string>>());
  const itemsRef = useRef<ChatConversationRecord[]>(items);
  const scroll = useRef<HTMLDivElement | null>(null);
  const { hover, bindings, isHovered } = useMessageListGlide(
    JSON.stringify([channel, status, q, selection]),
  );
  const visible: ChatConversationRecord[] = (example ? items : liveItems).filter((x) => matchesChat(x, channel, status, q));
  const current = visible.find((x) => x.id === selection) ?? visible[0];
  const liveRow = example ? undefined : liveItems.find((item) => item.id === current?.id)?.row;
  const history = useSocialInboxMessages(liveRow?.accountId, liveRow?.id, inbox?.revision ?? 0);
  const loadingConversations = !example && Boolean(inbox?.loading && !inbox.data);
  const loadingHistory = Boolean(liveRow && history.initialLoading);
  const messages = example ? chatMessages(current, exampleChatHistory(current)) : history.messages.map((message) => ({
    id: message.id,
    text: message.text,
    sentAt: message.sentAt ?? undefined,
    author: message.outgoing ? 'operator' : 'visitor',
    status: message.deliveryStatus ?? undefined,
    ...chatTime({ sentAt: message.sentAt }),
  }));
  const displayNumber = formatChatConversationNumber(current?.displayNumber);
  // 后端接入约定（docs/contracts/chat-conversations.md）：在线状态只用于独立站实时聊天，
  // 由网站访客会话的心跳/连接状态提供；未提供就不显示，不能把未知当离线。
  // 社媒消息、已读回执或最后发送时间都不能推断访客在线。
  const presence = example ? exampleChatVisitorSession(current)?.presence : undefined;
  useEffect(() => {
    onContactChange?.(current ?? null);
  }, [current, onContactChange]);
  const currentStatus =
    current && Object.hasOwn(chatStates, current.status)
      ? (current.status as ChatStateKey)
      : 'open';
  const canReply = !!(current && chatStates[currentStatus]?.replyable && (example || globalThis.isSecureContext));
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
    setSelection(x.id);
    setNotice('');
    setMobileThread(true);
    if (x.unread) patch(x.id, { unread: false });
  }
  function move(next: ChatStateKey) {
    if (!current || next === current.status || !Object.hasOwn(chatStates, next)) return;
    const persisted = patch(current.id, { status: next });
    setStatus(next);
    setSelection(current.id);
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
      const attempts = replyAttempts.current.get(id) ?? new Map<string, string>();
      const existingKey = attempts.get(value);
      const key = existingKey ?? crypto.randomUUID();
      attempts.set(value, key);
      replyAttempts.current.set(id, attempts);
      function settle() {
        attempts.delete(value);
        if (!attempts.size) replyAttempts.current.delete(id);
      }
      sending.current = true;
      setBusy(true);
      setFileNotice(id, '');
      try {
        await requestAccountOperation('socialInboxReply', {
          body: { accountId: liveRow.accountId, conversationId: liveRow.id, text: value, idempotencyKey: key },
        });
        settle();
        setDrafts((previous) => ({ ...previous, [draftKey]: {} }));
        setFileNotice(id, '已提交，送达状态以平台回执为准。');
        inbox?.refresh();
      } catch (error: unknown) {
        const failure = socialReplyFailure(error);
        if (!existingKey && failure.definitelyNotSent) settle();
        setFileNotice(id, failure.message);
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
  const internalNotesLength = Array.isArray(current?.internalNotes) ? current.internalNotes.length : 0;
  useEffect(() => {
    if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [current?.id, repliesLength, internalNotesLength, mobileThread]);
  const firstLiveMessage = history.messages[0]?.id;
  const previousLive = useRef<{ conversation?: string; first?: string }>({});
  useEffect(() => {
    if (liveRow && firstLiveMessage && scroll.current &&
        (previousLive.current.conversation !== current?.id || !previousLive.current.first)) {
      scroll.current.scrollTop = scroll.current.scrollHeight;
    }
    previousLive.current = { conversation: current?.id, first: firstLiveMessage };
  }, [liveRow, current?.id, firstLiveMessage]);
  function changeFilter<T>(setter: (value: T) => void, value: T) {
    setter(value);
    setSelection(null);
    setMobileThread(false);
    setNotice('');
  }
  useEffect(() => {
    setSelection(null);
    setMobileThread(false);
    setNotice('');
  }, [channel]);
  const messagePlaceholder = (loadingConversations || loadingHistory) && (
    <div aria-hidden="true">
      {(['start', 'end', 'start'] as const).map((align, index) => (
        <Message key={index} align={align} className="cx-turn cx-turn-row">
          <MessageAvatar className="bg-transparent">
            <Skeleton className="size-6 rounded-full motion-reduce:animate-none" />
          </MessageAvatar>
          <MessageContent className="cx-turn-body">
            <Skeleton className={`h-10 max-w-full motion-reduce:animate-none ${align === 'start' ? 'w-56' : 'w-40'}`} />
          </MessageContent>
        </Message>
      ))}
    </div>
  );
  return (
    <WorkspaceSplit
      className="cx"
      sheetEdges="start end"
      narrow="switch"
      activePane={mobileThread && current ? 'main' : 'sidebar'}
    >
      <WorkspaceSplitSidebar className="cx-list" aria-label="会话列表">
        <div className="cx-tools">
          <WorkspaceSearch
            appearance="surface"
            className="cx-search"
            aria-label={example ? '搜索访客会话' : '搜索会话'}
            placeholder={example ? '搜访客、主题或消息' : '搜已加载的会话'}
            value={q}
            onChange={(e: ChangeEvent<HTMLInputElement>) => {
              setQ(e.target.value);
              setSelection(null);
              setMobileThread(false);
              setNotice('');
            }}
          />
          {inbox && (
            <Button type="button" variant="ghost" size="icon-sm" aria-label="刷新会话" disabled={inbox.loading} onClick={inbox.refresh}>
              <RefreshCw aria-hidden="true" />
            </Button>
          )}
        </div>
        <div className="cx-status-filter">
          <SegmentedControl
            label="会话状态"
            className={example ? 'grid w-full grid-cols-3' : 'grid w-full grid-cols-2'}
            appearance="pill"
            density="compact"
            active={status}
            select={(next: string) => changeFilter(setStatus, next as ChatStateKey)}
            items={example ? Object.entries(chatStates).map(([value, { name }]) => ({ value, label: name }))
              : [{ value: 'open', label: '会话' }, { value: 'resolved', label: '已归档' }]}
          />
        </div>
        <div
          className="cx-entries workspace-split-scroll workspace-scroll-no-gutter glide-list"
          aria-busy={loadingConversations}
          {...bindings}
        >
          <ListGlide hover={hover} />
          {loadingConversations && <span className="sr-only" role="status">正在加载会话</span>}
          {loadingConversations && Array.from({ length: 6 }, (_, index) => (
            <div className="cx-entry" aria-hidden="true" key={index}>
              <Skeleton className="size-8 shrink-0 rounded-full motion-reduce:animate-none" />
              <div className="cx-entry-main">
                <div className="cx-entry-head">
                  <Skeleton className="h-3.5 w-1/3 motion-reduce:animate-none" />
                  <Skeleton className="ml-auto h-3 w-7 motion-reduce:animate-none" />
                </div>
                <Skeleton className="h-3.5 w-1/4 motion-reduce:animate-none" />
                <Skeleton className="h-3 w-3/4 motion-reduce:animate-none" />
              </div>
            </div>
          ))}
          {visible.map((x) => {
            const latest = example ? chatMessages(x, exampleChatHistory(x), undefined, false).at(-1) : undefined;
            return (
              <WorkspaceAction
                type="button"
                key={x.id}
                data-glide-row={x.id}
                data-hovered={isHovered(x.id)}
                aria-current={current?.id === x.id ? 'true' : undefined}
                className={'cx-entry workspace-current-row ' + (x.unread ? 'cx-unread' : '')}
                onClick={() => choose(x)}
              >
                <ChatAvatar identity={chatIdentity(x)} channel={x.channel} />
                <span className="cx-entry-main">
                  <span className="cx-entry-head">
                    <strong>{x.from}</strong>
                    {Boolean(x.starred) && (
                      <Star fill="currentColor" className="size-3.25 cx-star" aria-label="已星标" />
                    )}
                    {showUnreadDot && Boolean(x.unread) && <span className="cx-dot" aria-label="未读" />}
                    <small>{latest?.time ?? x.time}</small>
                  </span>
                  <b>{x.name}</b>
                <span className="cx-preview">
                    {latest?.author === 'operator' ? '我：' : ''}
                    {example ? latest?.text || chatAttachmentSummary(latest?.attachments) : x.body}
                  </span>
                </span>
              </WorkspaceAction>
            );
          })}
          {!loadingConversations && inbox?.error && <p className="cx-empty" role="alert">{inbox.error}</p>}
          {Boolean(inbox?.data?.failedAccountIds.length) && (
            <p className="cx-empty" role="status">有账号的会话未能读取，请检查 Zernio 私信权限后刷新。</p>
          )}
          {inbox?.data?.truncated && <p className="cx-empty">仅显示每个账号各状态的最新 50 个会话</p>}
          {!visible.length && !loadingConversations && !inbox?.error && (
            <p className="cx-empty">
              <Inbox className="size-5.25" />
              {inbox?.data?.accounts.length === 0 ? (
                <Button variant="outline" size="sm" nativeButton={false} render={<a href={workspacePaths.settings + '/chat'} />}>
                  配置聊天收件账号
                </Button>
              ) : '暂无匹配会话'}
            </p>
          )}
        </div>
      </WorkspaceSplitSidebar>
      <WorkspaceSplitMain
        className="cx-detail workspace-pane-inset"
        aria-label="会话详情"
        aria-busy={loadingConversations || loadingHistory}
      >
        {current ? (
          <>
            <header className="cx-detail-head workspace-split-toolbar">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className={undefined}
                data-workspace-back
                aria-label="返回会话列表"
                onClick={() => {
                  setMobileThread(false);
                  setNotice('');
                }}
              >
                <ArrowLeft aria-hidden="true" />
              </Button>
              <ChatAvatar
                identity={chatIdentity(current)}
                channel={current.channel}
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
              {example && <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="cx-icon"
                aria-label={current.starred ? '取消星标' : '标记星标'}
                aria-pressed={!!current.starred}
                onClick={() => {
                  setSelection(current.id);
                  patch(current.id, { starred: !current.starred });
                }}
              >
                <Star aria-hidden="true" fill={current.starred ? 'currentColor' : 'none'} />
              </Button>}
              {example && <ChatStatusMenu value={currentStatus} onChange={move} />}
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
                        <div className="cx-thread">
                          {history.more && (
                            <Button type="button" size="sm" variant="outline" disabled={history.loading} onClick={history.loadMore}>加载更早消息</Button>
                          )}
                          {loadingHistory && <>
                            <span className="sr-only" role="status">正在读取消息</span>
                            {messagePlaceholder}
                          </>}
                          {liveRow && !loadingHistory && history.error && (
                            <div role="alert"><span>{history.error}</span><Button size="sm" variant="ghost" onClick={history.retry}>重试</Button></div>
                          )}
                          {liveRow && !loadingHistory && !history.error && !messages.length && <p>暂无可读取的消息</p>}
                          <ChatMessageHistory
                            messages={messages}
                            contact={current.from}
                            identity={chatIdentity(current)}
                            channel={current.channel}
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
              {(example || (liveRow && !liveRow.archived)) && <><ResizableHandle
                withHandle
                className="cx-composer-grip"
                aria-label="调整回复框高度"
              />
              <ResizablePanel
                defaultSize="13rem"
                minSize="10rem"
                maxSize="23rem"
                groupResizeBehavior="preserve-pixel-size"
                className="cx-bottom-panel"
              >
                <div className="cx-bottom">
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
              </ResizablePanel></>}
            </ResizablePanelGroup>
          </>
        ) : loadingConversations ? (
          <>
            <header className="cx-detail-head workspace-split-toolbar" aria-hidden="true">
              <Skeleton className="size-8 shrink-0 rounded-full motion-reduce:animate-none" />
              <div className="cx-visitor">
                <Skeleton className="h-3.5 w-28 max-w-full motion-reduce:animate-none" />
                <Skeleton className="h-3 w-16 max-w-full motion-reduce:animate-none" />
              </div>
            </header>
            <div className="cx-thread">{messagePlaceholder}</div>
          </>
        ) : (
          <div className="cx-detail-empty">
            <MessageCircle className="size-7.25" />
            <strong>选择一个会话</strong>
            <small>在左侧查看访客消息和历史回复。</small>
          </div>
        )}
      </WorkspaceSplitMain>
    </WorkspaceSplit>
  );
}
