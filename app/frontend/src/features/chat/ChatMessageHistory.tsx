import React, {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { VirtualList } from '@/components/list/VirtualList';
import { useListVirtualizer } from '@/hooks/list/useListVirtualizer';
import { LIST_DEFAULTS, type VirtualListRow } from '@/lib/list';
import { CheckCheck, Languages, Reply } from 'lucide-react';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { useTextTranslation } from '@/hooks/translation/useTextTranslation';
import { useTranslationPreferences } from '@/hooks/translation/useTranslationPreferences';
import type { TranslationPreferences } from '@/services/translation';
import {
  Message,
  MessageAvatar,
  MessageContent,
  MessageGroup,
  MessageHeader,
} from '@/components/ui/message';
import { cleanRichHtml } from '@/components/editor/safe-rich-html';
import { chatReadReceipt, type ChatDisplayMessage } from '@/services/chat/chat-state';
import { chatDayHeadings, groupChatMessages } from './chat-grouping';
import { ContactAvatar } from '@/components/common/ContactAvatar';
import { ChatAttachment } from './ChatAttachment';
import demoOperatorAvatar from './assets/demo-operator.png?inline';

export const operatorIdentity = 'chat-operator-studio';

function ChatText({ message }: { message: ChatDisplayMessage }) {
  const html = useMemo(
    () => (message.richHtml ? cleanRichHtml(message.richHtml).clean.body.innerHTML : ''),
    [message.richHtml],
  );
  if (html)
    return (
      <div className="cx-rich-body mx-rich-message" dangerouslySetInnerHTML={{ __html: html }} />
    );
  return message.text ? <p>{message.text}</p> : null;
}

function ChatReadReceipt({ state }: { state: 'read' | 'unread' | null }) {
  if (state !== 'read' && state !== 'unread') return null;
  const read = state === 'read';
  const label = read ? '对方已读' : '对方未读';

  return (
    <ActionTooltip
      label={label}
      trigger={
        <span
          role="img"
          aria-label={label}
          tabIndex={0}
          data-slot="read-receipt"
          data-state={state}
          className={
            'inline-flex ' + (read ? 'text-(--color-accent)' : 'text-(--color-text-muted)')
          }
        >
          <CheckCheck className="size-3.5" aria-hidden="true" />
        </span>
      }
    />
  );
}

function ChatMessageTranslateAction({
  translation,
}: {
  translation: ReturnType<typeof useTextTranslation>;
}) {
  if (!translation.available) return null;
  const label = translation.shown ? '显示原文' : translation.error ? '重试翻译' : '翻译消息';
  return (
    <ActionTooltip
      label={label}
      trigger={
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={label}
          aria-pressed={translation.shown}
          disabled={translation.disabled}
          onClick={translation.toggle}
        >
          {translation.busy ? (
            <Spinner className="size-3" aria-label="正在翻译" />
          ) : (
            <Languages className="size-3" aria-hidden="true" />
          )}
        </Button>
      }
    />
  );
}

function ChatMessageMeta({
  message,
  channel,
  last,
  onQuote,
  translation,
}: {
  message: ChatDisplayMessage;
  channel: string;
  last: boolean;
  onQuote?: (id: string) => void;
  translation?: ReturnType<typeof useTextTranslation>;
}) {
  const receipt = last ? chatReadReceipt(channel, message) : null;
  const labels: Record<string, string> = {
    queued: '待发送',
    pending: '待发送',
    sending: '提交中',
    accepted: '已受理',
    unknown: '待核对',
    sent: '已发送',
    delivered: '已送达',
    read: '已读',
    played: '已播放',
    failed: '发送失败',
    deleted: '已删除',
  };
  const delivery =
    message.author === 'operator' && message.status &&
    (last || ['failed', 'unknown', 'pending', 'sending', 'accepted', 'read', 'delivered'].includes(message.status))
      ? labels[message.status] : undefined;
  if (!onQuote && !message.echo && !message.label && !receipt && !delivery && !translation?.available) return null;
  return (
    <div className="cx-bubble-meta">
      {message.label && <time dateTime={message.dateTime}>{message.label}</time>}
      {translation && <ChatMessageTranslateAction translation={translation} />}
      {onQuote && <ActionTooltip label="引用回复" trigger={
        <Button type="button" variant="ghost" size="icon-xs" aria-label="引用回复" onClick={() => onQuote(message.id)}>
          <Reply aria-hidden="true" />
        </Button>
      } />}
      {message.echo && <span data-chat-echo>平台回显</span>}
      <ChatReadReceipt state={receipt} />
      {delivery && <span>{delivery}</span>}
    </div>
  );
}

function ChatHistoryMessage({
  message,
  first,
  last,
  contact,
  identity,
  avatarIdentity,
  channel,
  avatarUrl,
  example,
  preferences,
  preferencesLoading,
  refreshPreferences,
  onQuote, quote,
  searchActive = false,
}: {
  message: ChatDisplayMessage;
  first: boolean;
  last: boolean;
  contact: string;
  identity: string;
  avatarIdentity?: string;
  channel: string;
  avatarUrl?: string;
  example: boolean;
  preferences?: TranslationPreferences;
  preferencesLoading: boolean;
  refreshPreferences: () => void;
  onQuote?: (id: string) => void;
  quote?: string;
  searchActive?: boolean;
}) {
  const own = message.author === 'operator';
  const system = message.author === 'system';
  const note = message.kind === 'private-note';
  const align = own ? 'end' : 'start';
  const hasText = !!(message.text || message.richHtml);
  const hasFiles = !!message.attachments?.length;
  const text = useMemo(
    () =>
      message.text?.trim() ||
      (message.richHtml
        ? cleanRichHtml(message.richHtml).clean.body.textContent?.trim() || ''
        : ''),
    [message.text, message.richHtml],
  );
  const translation = useTextTranslation({
    identity: JSON.stringify([identity, channel, message.id]),
    text,
    enabled: !example && hasText && !system && message.status !== 'deleted',
    preferences,
    preferencesLoading,
    refreshPreferences,
  });
  const showMeta = last || translation.available || !!onQuote || message.echo ||
    (own && (message.status === 'failed' || message.status === 'read'));
  const searchHighlight = searchActive ? ' rounded-md ring-2 ring-inset ring-ring' : '';
  if (system) {
    return (
      <p className={'text-xs text-muted-foreground text-center' + searchHighlight} role="note" data-chat-search-active={searchActive || undefined}>
        {message.text || '平台消息状态未知'} {message.label && <time dateTime={message.dateTime}>{message.label}</time>}
      </p>
    );
  }
  return (
    <Message align={align} className={'cx-turn-row' + searchHighlight} data-chat-search-active={searchActive || undefined}>
      <MessageAvatar
        className={own ? 'justify-end bg-transparent' : 'justify-start bg-transparent'}
      >
        {last && (
          <ContactAvatar
            identity={own ? operatorIdentity : (avatarIdentity ?? identity)}
            providerAvatarUrl={!own ? avatarUrl : undefined}
            displayName={!own ? contact : undefined}
            avatarSrc={own && example ? demoOperatorAvatar : undefined}
            size="sm"
          />
        )}
      </MessageAvatar>
      <MessageContent className="cx-turn-body">
        {first && (
          <MessageHeader
            className={own && !note ? 'sr-only cx-turn-sender' : 'cx-turn-sender px-0'}
          >
            {note ? '私人便签' : own ? '我' : contact}
          </MessageHeader>
        )}
        {quote && <span className="max-w-full truncate text-xs text-muted-foreground">引用 · {quote}</span>}
        {!own && message.interaction?.quickReplyPayload && <span className="text-xs text-muted-foreground">客户已选择快捷回复</span>}
        {hasText && (
          <Bubble className="max-w-full" variant={own ? 'tinted' : 'muted'} align={align}>
            <BubbleContent
              className={own ? 'rounded-br-(--radius-tip)' : 'rounded-bl-(--radius-tip)'}
              render={undefined}
            >
              {translation.shown ? (
                <p data-slot="chat-translated-text" aria-live="polite">
                  {translation.translatedText}
                </p>
              ) : (
                <ChatText message={message} />
              )}
              {!!message.interaction?.quickReplies?.length && (
                <div className="flex flex-wrap gap-1" aria-label="快捷回复选项">
                  {message.interaction.quickReplies.map(({ title }) =>
                    <Button key={title} type="button" size="sm" variant="outline" className="max-w-full" disabled>
                      <span className="truncate">{title}</span>
                    </Button>)}
                </div>
              )}
              {translation.error && (
                <p role="alert" className="text-xs text-destructive">
                  {translation.error}
                </p>
              )}
              {showMeta && !hasFiles && (
                <ChatMessageMeta
                  message={message}
                  channel={channel}
                  last={last}
                  translation={translation}
                  onQuote={onQuote}
                />
              )}
            </BubbleContent>
          </Bubble>
        )}
        {message.attachments?.map((entry) => (
          <ChatAttachment key={entry.remote?.id ? JSON.stringify(entry.remote) : entry.id} entry={entry} align={align} />
        ))}
        {showMeta && hasFiles && (
          <div data-slot="chat-file-meta">
            <ChatMessageMeta
              message={message}
              channel={channel}
              last={last}
              translation={translation}
              onQuote={onQuote}
            />
          </div>
        )}
      </MessageContent>
    </Message>
  );
}

export interface ChatMessageHistoryProps {
  onQuote?: (id: string) => void;
  messages: ChatDisplayMessage[];
  scrollElementRef: RefObject<HTMLDivElement | null>;
  refreshing: boolean;
  contact: string;
  identity: string;
  avatarIdentity?: string;
  channel: string;
  avatarUrl?: string;
  example?: boolean;
  searchTargetId?: string | null;
  searchQuery?: string;
}

// 访客小部件：不要复用后台的本地文件/便签数据。只渲染访客 API 返回的公开消息附件，
// 先显示有尺寸的缩略图，点开再用会话授权的原图 URL；完整约定见 docs/contracts/chat-conversations.md。
type HistoryItem = {
  message: ChatDisplayMessage;
  first: boolean;
  last: boolean;
  heading: string | null;
};

export const ChatMessageHistory = React.memo(function ChatMessageHistory({
  messages,
  onQuote,
  scrollElementRef,
  refreshing,
  contact,
  identity,
  avatarIdentity,
  channel,
  avatarUrl,
  example = true,
  searchTargetId = null,
  searchQuery = '',
}: ChatMessageHistoryProps) {
  const translationPrefs = useTranslationPreferences(
    !example && messages.some((message) => Boolean(message.text || message.richHtml)),
  );
  const originals = useMemo(() => new Map(messages.map((message) => [message.id, message])), [messages]);
  const groups = useMemo(() => groupChatMessages(messages), [messages]);
  const headings = useMemo(() => chatDayHeadings(groups), [groups]);
  const isVirtualized = messages.length >= LIST_DEFAULTS.virtualizeThreshold;
  const rows = useMemo<VirtualListRow<HistoryItem>[]>(() => {
    if (!isVirtualized) return [];
    const next: VirtualListRow<HistoryItem>[] = [];
    groups.forEach((group, groupIndex) =>
      group.forEach((message, index) => {
        next.push({
          key: message.id,
          kind: 'item',
          itemIndex: next.length,
          groupIndex,
          item: {
            message,
            first: index === 0,
            last: index === group.length - 1,
            heading: index === 0 ? headings[groupIndex] : null,
          },
        });
      }),
    );
    return next;
  }, [groups, headings, isVirtualized]);
  const anchorRef = useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const lastScrollMargin = useRef<number | null>(null);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const { virtualizer, keyToIndex, scrollToKey } = useListVirtualizer({
    rows,
    scrollElementRef,
    enabled: isVirtualized,
    estimateRowHeight: 80,
    overscanPx: 320,
    scrollMargin,
    focusedKey,
    anchorTo: 'end',
  });

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    const viewport = scrollElementRef.current;
    if (!isVirtualized || !anchor || !viewport) return;
    let correctionFrame = 0;
    const readOffset = () => {
      const next =
        anchor.getBoundingClientRect().top -
        viewport.getBoundingClientRect().top +
        viewport.scrollTop -
        viewport.clientTop;
      const last = lastScrollMargin.current;
      lastScrollMargin.current = next;
      // A disappearing "Load older" control changes the origin outside the
      // virtualizer's rows. Keep the on-screen anchor in the same place.
      setScrollMargin(next);
      if (last !== null && Math.abs(next - last) >= 0.5) {
        cancelAnimationFrame(correctionFrame);
        correctionFrame = requestAnimationFrame(() => {
          if (viewport.scrollTop > 0) viewport.scrollTop += next - last;
        });
      }
    };
    readOffset();
    const observer = new ResizeObserver(readOffset);
    observer.observe(viewport);
    if (anchor.previousElementSibling) observer.observe(anchor.previousElementSibling);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(correctionFrame);
      lastScrollMargin.current = null;
    };
  }, [isVirtualized, scrollElementRef]);

  const firstUnvirtualized = useRef<string | undefined>(undefined);
  const enteredVirtualHistory = useRef(false);
  const initialHeadRefresh = useRef(false);
  const userMoved = useRef(false);
  const firstId = messages[0]?.id;
  const lastId = messages.at(-1)?.id;

  const previousFindJump = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!searchTargetId) {
      previousFindJump.current = null;
      return;
    }
    const jump = JSON.stringify([searchTargetId, searchQuery]);
    if (previousFindJump.current === jump) return;
    const viewport = scrollElementRef.current;
    if (!viewport) return;
    // Search is an intentional navigation action, so initial virtualization
    // anchoring must no longer jump back to the most recent message.
    userMoved.current = true;
    if (isVirtualized) scrollToKey(searchTargetId, 'center');
    let frame = 0;
    let remainingFrames = 6;
    const locate = () => {
      const target = viewport.querySelector<HTMLElement>('[data-chat-search-active="true"]');
      if (!target) {
        if (--remainingFrames > 0) frame = requestAnimationFrame(locate);
        return;
      }
      const row = target.getBoundingClientRect();
      const view = viewport.getBoundingClientRect();
      // Correct against the measured row instead of the estimated virtual
      // offset. Do not scroll any containing pane or move keyboard focus.
      viewport.scrollTop += row.top - view.top - (viewport.clientHeight - row.height) / 2;
      previousFindJump.current = jump;
    };
    frame = requestAnimationFrame(locate);
    return () => cancelAnimationFrame(frame);
  }, [isVirtualized, searchTargetId, searchQuery, scrollToKey, scrollElementRef]);
  useEffect(() => {
    const viewport = scrollElementRef.current;
    if (!isVirtualized || !viewport) return;
    const stopInitialJump = () => {
      userMoved.current = true;
    };
    const events = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    for (const event of events) viewport.addEventListener(event, stopInitialJump);
    return () => {
      for (const event of events) viewport.removeEventListener(event, stopInitialJump);
    };
  }, [isVirtualized, scrollElementRef]);

  useEffect(() => {
    if (!isVirtualized) {
      firstUnvirtualized.current = firstId;
      enteredVirtualHistory.current = false;
      initialHeadRefresh.current = false;
      return;
    }
    const entering = !enteredVirtualHistory.current;
    if (!lastId || (!entering && (!initialHeadRefresh.current || refreshing))) return;
    const previousFirst = firstUnvirtualized.current;
    const index = keyToIndex.get(previousFirst ?? lastId);
    if (index === undefined) return;
    // A cached conversation can finish its first authoritative head read
    // during viewport mount. Complete the initial jump against that final
    // snapshot as well, but never move a reader who's started interacting.
    const frame = requestAnimationFrame(() => {
      enteredVirtualHistory.current = true;
      initialHeadRefresh.current = entering && !previousFirst && refreshing;
      if (!userMoved.current) {
        const viewport = scrollElementRef.current;
        if (viewport && !previousFirst) viewport.scrollTop = viewport.scrollHeight;
        virtualizer.scrollToIndex(index, { align: previousFirst ? 'start' : 'end' });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [firstId, isVirtualized, keyToIndex, lastId, refreshing, scrollElementRef, virtualizer]);

  function renderMessage({ message, first, last }: HistoryItem) {
    const target = message.interaction?.replyToExternalMessageId;
    const original = target ? originals.get(target) : undefined;
    return (
      <ChatHistoryMessage
        key={message.id}
        onQuote={message.canQuote && message.status !== 'deleted' ? onQuote : undefined}
        quote={target ? (!original ? '原消息未加载' : original.status === 'deleted'
          ? '原消息已删除' : original.text || '附件') : undefined}
        message={message}
        first={first}
        last={last}
        contact={contact}
        identity={identity}
        avatarIdentity={avatarIdentity}
        channel={channel}
        avatarUrl={avatarUrl}
        example={example}
        preferences={translationPrefs.query.data}
        preferencesLoading={translationPrefs.query.isPending && !example}
        refreshPreferences={() => void translationPrefs.query.refetch()}
        searchActive={message.id === searchTargetId}
      />
    );
  }

  function renderDay(heading: string | null) {
    return (
      heading && (
        <div className="cx-day">
          <span>{heading}</span>
        </div>
      )
    );
  }

  if (!isVirtualized) {
    return groups.map((group, groupIndex) => (
      <React.Fragment key={group[0].id}>
        {renderDay(headings[groupIndex])}
        <MessageGroup
          className="cx-turn"
          data-author={group[0].author}
          data-kind={group[0].kind}
          data-group-size={group.length}
        >
          {group.map((message, index) =>
            renderMessage({
              message,
              first: index === 0,
              last: index === group.length - 1,
              heading: null,
            }),
          )}
        </MessageGroup>
      </React.Fragment>
    ));
  }

  return (
    <div
      className="cx-virtual-history"
      ref={anchorRef}
      onFocusCapture={(event) => {
        const key = (event.target as HTMLElement).closest<HTMLElement>('[data-chat-history-key]')
          ?.dataset.chatHistoryKey;
        if (key) setFocusedKey(key);
      }}
    >
      <VirtualList
        rows={rows}
        isVirtualized
        virtualizer={virtualizer}
        renderItem={(item) => (
          <div
            className="cx-virtual-history-row"
            data-chat-history-key={item.message.id}
            data-first={item.first}
          >
            {renderDay(item.heading)}
            <MessageGroup
              className="cx-turn"
              data-author={item.message.author}
              data-kind={item.message.kind}
            >
              {renderMessage(item)}
            </MessageGroup>
          </div>
        )}
      />
    </div>
  );
});
