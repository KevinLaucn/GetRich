import { dayAt } from '../../lib/local-date.ts';
import { chatTime, type ChatTimeResult } from '../../lib/chat-time.ts';
export { chatChannelNames } from '../../config/chat-channels.ts';
export { chatStates } from '../../lib/chat-record.ts';

export interface ChatMessageAttachment {
  id: string;
  name: string;
  size: number;
  type: string;
  file?: File;
  pasted?: boolean;
  remote?: import('../../generated/api/types.gen.ts').ChatDownloadData['query'];
}

export interface ChatReplyEntry {
  text?: string;
  richHtml?: string;
  sentAt?: string;
  attachments?: ChatMessageAttachment[];
  mockReadByVisitor?: boolean;
  [key: string]: unknown;
}

export interface ChatTimelineRecord {
  id: string;
  name?: string;
  from?: string;
  body: string;
  topic?: string;
  time?: string;
  channel?: string;
  status?: string;
  replies?: Array<string | ChatReplyEntry>;
  internalNotes?: ChatReplyEntry[];
  [key: string]: unknown;
}

export interface ChatHistoryInputMessage {
  id: string;
  author: string;
  text?: string;
  richHtml?: string;
  daysAgo?: number;
  time?: string;
  sentAt?: string;
  senderId?: string;
  status?: string;
  kind?: string;
  attachments?: ChatMessageAttachment[];
  mockReadByVisitor?: boolean;
}

export interface ChatDisplayMessage extends ChatTimeResult {
  canQuote?: boolean;
  interaction?: import('@/services/http-client').ChatInteraction | null;
  echo?: boolean;
  id: string;
  author: string;
  text?: string;
  richHtml?: string;
  date?: string;
  time: string;
  sentAt?: string;
  senderId?: string;
  status?: string;
  kind?: string;
  attachments?: ChatMessageAttachment[];
  mockReadByVisitor?: boolean;
}

export function matchesChat(
  record: {
    channel: string;
    status: string;
    name?: string;
    from?: string;
    participantName?: string;
    handle?: string;
    accountLabel?: string;
    body?: string;
    topic?: string;
  },
  channel: string,
  status: string,
  query: string,
): boolean {
  return (
    (channel === 'all' || record.channel === channel) &&
    record.status === status &&
    ([record.name, record.from, record.body, record.topic, record.participantName, record.handle, record.accountLabel]
      .join(' ').toLowerCase().includes(query.trim().toLowerCase()) ||
      (record.channel === 'whatsapp' && /^[+0-9 ()-]+$/.test(query) && /\d/.test(query) &&
        [record.handle, record.accountLabel].some((number) =>
          number?.replace(/\D/g, '').includes(query.replace(/\D/g, '')))))
  );
}

/** Search the original text of each loaded message; a multiword term is one literal phrase. */
export function findChatMessageIds(
  messages: ReadonlyArray<Pick<ChatDisplayMessage, 'id' | 'text'>>,
  query: string,
): string[] {
  const term = query.trim().normalize('NFC').toLowerCase();
  if (!term) return [];
  return messages.filter(({ text }) => text?.normalize('NFC').toLowerCase().includes(term))
    .map(({ id }) => id);
}

export function chatMessages(
  record: ChatTimelineRecord | null | undefined,
  history: ChatHistoryInputMessage[] = [],
  now: Date = new Date(),
  includeInternal = true,
): ChatDisplayMessage[] {
  if (!record) return [];
  const initialOffset = history.some((x) => x.daysAgo === 0) || record.time === '昨天' ? 1 : 0;
  const firstTime = record.time === '昨天' ? '' : record.time;
  const messages: Array<Omit<ChatDisplayMessage, 'day' | 'label' | 'dateTime'>> = [
    {
      id: 'original',
      author: 'visitor',
      date: dayAt(now, initialOffset),
      time: firstTime ?? '',
      text: record.body,
    },
    ...history.map((message) => ({
      ...message,
      time: message.time ?? '',
      date: dayAt(now, message.daysAgo ?? initialOffset),
    })),
    ...localChatTimeline(record, includeInternal),
  ];
  return messages.map((message) => ({ ...message, ...chatTime(message, now) }));
}

function localChatTimeline(
  record: ChatTimelineRecord,
  includeInternal: boolean,
): Array<Omit<ChatDisplayMessage, 'day' | 'label' | 'dateTime'>> {
  const replies: Array<Omit<ChatDisplayMessage, 'day' | 'label' | 'dateTime'>> = (
    record.replies ?? []
  ).map((value, i) => ({
    ...(typeof value === 'string' ? { text: value } : value),
    id: 'local-' + i,
    author: 'operator',
    time: '',
  }));
  if (!includeInternal || !record.internalNotes?.length) return replies;
  const notes: Array<Omit<ChatDisplayMessage, 'day' | 'label' | 'dateTime'>> =
    record.internalNotes.map((entry, i) => ({
      ...entry,
      id: 'note-' + i,
      author: 'operator',
      kind: 'private-note',
      time: '',
    }));
  return [...replies, ...notes].sort(
    (a, b) => (Date.parse(a.sentAt ?? '') || 0) - (Date.parse(b.sentAt ?? '') || 0),
  );
}

// Channel capability alone never implies that the recipient opened a message.
export function chatReadReceipt(
  channel: string,
  message: { author: string; kind?: string; mockReadByVisitor?: boolean },
): 'read' | 'unread' | null {
  if (channel !== 'web' || message.author !== 'operator' || message.kind === 'private-note')
    return null;
  if (message.mockReadByVisitor === true) return 'read';
  if (message.mockReadByVisitor === false) return 'unread';
  return null;
}

export { chatIdentity, formatChatConversationNumber } from '../../lib/chat-identity.ts';
