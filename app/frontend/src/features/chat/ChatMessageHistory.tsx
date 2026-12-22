import React, { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { VirtualList } from '@/components/list/VirtualList';
import { useListVirtualizer } from '@/hooks/list/useListVirtualizer';
import { LIST_DEFAULTS, type VirtualListRow } from '@/lib/list';
import { CheckCheck, Languages } from 'lucide-react';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import {
  Popover as ReuiPopover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from '@/components/ui/popover';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import { Button, buttonVariants } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import type { ApiContractError } from '@/services/http-client';
import { translateTexts } from '@/services/integrations/google-translate';
import { Message, MessageAvatar, MessageContent, MessageGroup, MessageHeader } from '@/components/ui/message';
import { cleanRichHtml } from '@/components/editor/safe-rich-html';
import { chatReadReceipt, type ChatDisplayMessage } from './chat-state';
import { chatDayHeadings, groupChatMessages } from './chat-grouping';
import { ChatAvatar } from '@/components/common/ChatAvatar';
import { ChatAttachment } from './ChatAttachment';
import demoOperatorAvatar from './assets/demo-operator.png?inline';

export const operatorIdentity = 'chat-operator-studio';

function ChatText({ message }: { message: ChatDisplayMessage }) {
  const html = useMemo(() => message.richHtml ? cleanRichHtml(message.richHtml).clean.body.innerHTML : '', [message.richHtml]);
  if (html) return <div className="cx-rich-body mx-rich-message" dangerouslySetInnerHTML={{ __html: html }} />;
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
          className={'inline-flex ' + (read ? 'text-(--color-accent)' : 'text-(--color-text-muted)')}
        >
          <CheckCheck className="size-3.5" aria-hidden="true" />
        </span>
      }
    />
  );
}

function ChatMessageTranslateAction({ text }: { text: string }) {
  const [translated, setTranslated] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const abortRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);

  useLayoutEffect(() => {
    seqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setTranslated(null);
    setLoading(false);
    setError('');
    return () => {
      seqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [text]);

  if (!text.trim()) return null;

  async function handleTranslate() {
    if (loading) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++seqRef.current;
    setLoading(true);
    setError('');
    try {
      const res = await translateTexts({ texts: [text] }, controller.signal);
      if (controller.signal.aborted || seqRef.current !== seq) return;
      const first = res.translations[0];
      if (!first?.translatedText) {
        setError('翻译服务未返回译文，原文已保留。');
      } else {
        setTranslated(first.translatedText);
      }
    } catch (err) {
      if (controller.signal.aborted || seqRef.current !== seq) return;
      const code = (err as ApiContractError)?.code ?? '';
      setError(
        code === 'missing_configuration'
          ? '尚未配置 Google Translate'
          : code === 'integration_disabled'
            ? 'Google Translate 已停用'
            : code === 'rate_limited'
              ? '上游翻译限额已触发'
              : '翻译失败，原文已保留',
      );
    } finally {
      if (seqRef.current === seq) {
        setLoading(false);
      }
    }
  }

  return (
    <ReuiPopover>
      <ActionTooltip
        label="翻译消息"
        side="top"
        wrapTrigger
        trigger={
          <PopoverTrigger
            className={buttonVariants({
              variant: 'ghost',
              size: 'icon-xs',
            })}
            aria-label="翻译消息"
          >
            <Languages className="size-3" aria-hidden="true" />
          </PopoverTrigger>
        }
      />
      <PopoverContent align="start" className="w-72 max-w-[calc(100vw-2rem)]">
        <PopoverHeader>
          <PopoverTitle>消息翻译</PopoverTitle>
          <PopoverDescription>手动翻译 · 原消息保持可见</PopoverDescription>
        </PopoverHeader>
        {translated ? (
          <div className="max-h-48 overflow-y-auto whitespace-pre-wrap text-sm">{translated}</div>
        ) : null}
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
        <div className="mt-2 flex items-center justify-end">
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={loading}
            onClick={handleTranslate}
          >
            {loading ? <Spinner className="mr-1 size-3" /> : <Languages className="mr-1 size-3" />}
            {translated ? '重新翻译' : '翻译'}
          </Button>
        </div>
      </PopoverContent>
    </ReuiPopover>
  );
}

function ChatMessageMeta({ message, channel }: { message: ChatDisplayMessage; channel: string }) {
  const receipt = chatReadReceipt(channel, message);
  const labels: Record<string, string> = {
    queued: '待发送', pending: '待发送', sent: '已发送', delivered: '已送达',
    read: '已读', played: '已播放', failed: '发送失败', deleted: '已删除',
  };
  const delivery = message.author === 'operator' && message.status ? labels[message.status] : undefined;
  if (!message.label && !receipt && !delivery) return null;
  return (
    <div className="cx-bubble-meta">
      {message.label && <time dateTime={message.dateTime}>{message.label}</time>}
      <ChatReadReceipt state={receipt} />
      {delivery && <span>{delivery}</span>}
    </div>
  );
}

export interface ChatMessageHistoryProps {
  messages: ChatDisplayMessage[];
  scrollElementRef: RefObject<HTMLDivElement | null>;
  refreshing: boolean;
  contact: string;
  identity: string;
  channel: string;
  avatarUrl?: string;
  example?: boolean;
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
  scrollElementRef,
  refreshing,
  contact,
  identity,
  channel,
  avatarUrl,
  example = true,
}: ChatMessageHistoryProps) {
  const groups = useMemo(() => groupChatMessages(messages), [messages]);
  const headings = useMemo(() => chatDayHeadings(groups), [groups]);
  const isVirtualized = messages.length >= LIST_DEFAULTS.virtualizeThreshold;
  const rows = useMemo<VirtualListRow<HistoryItem>[]>(() => {
    if (!isVirtualized) return [];
    const next: VirtualListRow<HistoryItem>[] = [];
    groups.forEach((group, groupIndex) => group.forEach((message, index) => {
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
    }));
    return next;
  }, [groups, headings, isVirtualized]);
  const anchorRef = useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const lastScrollMargin = useRef<number | null>(null);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const { virtualizer, keyToIndex } = useListVirtualizer({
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
      const next = anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top
        + viewport.scrollTop - viewport.clientTop;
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
  useEffect(() => {
    const viewport = scrollElementRef.current;
    if (!isVirtualized || !viewport) return;
    const stopInitialJump = () => { userMoved.current = true; };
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
    const own = message.author === 'operator';
    const note = message.kind === 'private-note';
    const align = own ? 'end' : 'start';
    const hasText = !!(message.text || message.richHtml);
    const hasFiles = !!message.attachments?.length;
    return (
      <Message align={align} key={message.id} className="cx-turn-row">
        <MessageAvatar className={own ? 'justify-end bg-transparent' : 'justify-start bg-transparent'}>
          {last && <ChatAvatar
            identity={own ? operatorIdentity : identity}
            providerAvatarUrl={!own ? avatarUrl : undefined}
            displayName={!own ? contact : undefined}
            avatarSrc={own && example ? demoOperatorAvatar : undefined}
            size="sm"
          />}
        </MessageAvatar>
        <MessageContent className="cx-turn-body">
          {first && (
            <MessageHeader className={own && !note ? 'sr-only cx-turn-sender' : 'cx-turn-sender px-0'}>
              {note ? '私人便签' : own ? '我' : contact}
            </MessageHeader>
          )}
          {hasText && (
            <Bubble className="max-w-full" variant={own ? 'tinted' : 'muted'} align={align}>
              <BubbleContent className={own ? 'rounded-br-(--radius-tip)' : 'rounded-bl-(--radius-tip)'} render={undefined}>
                <ChatText message={message} />
                {!example && message.text ? (
                  <div className="mt-1 flex items-center justify-end gap-1">
                    <ChatMessageTranslateAction text={message.text} />
                  </div>
                ) : null}
                {last && !hasFiles && <ChatMessageMeta message={message} channel={channel} />}
              </BubbleContent>
            </Bubble>
          )}
          {message.attachments?.map((entry) => <ChatAttachment key={entry.id} entry={entry} align={align} />)}
          {last && hasFiles && (
            <div data-slot="chat-file-meta"><ChatMessageMeta message={message} channel={channel} /></div>
          )}
        </MessageContent>
      </Message>
    );
  }

  function renderDay(heading: string | null) {
    return heading && <div className="cx-day"><span>{heading}</span></div>;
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
          {group.map((message, index) => renderMessage({
            message, first: index === 0, last: index === group.length - 1, heading: null,
          }))}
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
            <MessageGroup className="cx-turn" data-author={item.message.author} data-kind={item.message.kind}>
              {renderMessage(item)}
            </MessageGroup>
          </div>
        )}
      />
    </div>
  );
});
