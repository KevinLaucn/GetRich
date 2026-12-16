import React, { useMemo } from 'react';
import { CheckCheck } from 'lucide-react';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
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
  contact: string;
  identity: string;
  channel: string;
  avatarUrl?: string;
  example?: boolean;
}

// 访客小部件：不要复用后台的本地文件/便签数据。只渲染访客 API 返回的公开消息附件，
// 先显示有尺寸的缩略图，点开再用会话授权的原图 URL；完整约定见 docs/contracts/chat-conversations.md。
export function ChatMessageHistory({
  messages,
  contact,
  identity,
  channel,
  avatarUrl,
  example = true,
}: ChatMessageHistoryProps) {
  const groups = groupChatMessages(messages);
  const headings = chatDayHeadings(groups);
  return groups.map((group, groupIndex) => {
    const first = group[0];
    const own = first.author === 'operator';
    const note = first.kind === 'private-note';
    const align = own ? 'end' : 'start';
    const heading = headings[groupIndex];
    return (
      <React.Fragment key={first.id}>
        {heading && <div className="cx-day"><span>{heading}</span></div>}
        <MessageGroup className="cx-turn" data-author={first.author} data-kind={first.kind} data-group-size={group.length}>
          {group.map((message, index) => {
            const last = index === group.length - 1;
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
                  {!index && (
                    <MessageHeader className={own && !note ? 'sr-only cx-turn-sender' : 'cx-turn-sender px-0'}>
                      {note ? '私人便签' : own ? '我' : contact}
                    </MessageHeader>
                  )}
                  {hasText && (
                    <Bubble className="max-w-full" variant={own ? 'tinted' : 'muted'} align={align}>
                      <BubbleContent className={own ? 'rounded-br-(--radius-tip)' : 'rounded-bl-(--radius-tip)'} render={undefined}>
                        <ChatText message={message} />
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
          })}
        </MessageGroup>
      </React.Fragment>
    );
  });
}
