import { dayAt } from '../../lib/local-date.js';
import { chatTime } from '../../lib/chat-time.js';
import { chatChannelNames } from '../../config/chat-channels.js';
export { chatChannelNames };

export const chatStates = {
  open: { name: '进行中', replyable: true },
  pending: { name: '等待中', replyable: true },
  resolved: { name: '已解决', replyable: false },
};
export function normalizeChat(record) {
  const { folder, status, channel, ...rest } = record;
  return {
    ...rest,
    // Retain excluded spam records in storage; merge the old snooze category into waiting.
    status: status === 'spam' ? 'spam' : status === 'snoozed' ? 'pending' :
      Object.hasOwn(chatStates, status) ? status : folder === '已结束' ? 'resolved' : 'open',
    channel: Object.hasOwn(chatChannelNames, channel) ? channel : 'web',
  };
}
export function matchesChat(record, channel, status, query) {
  return (channel === 'all' || record.channel === channel) &&
    record.status === status &&
    [record.name, record.from, record.body, record.topic].join(' ').toLowerCase().includes(query.trim().toLowerCase());
}

export function chatMessages(record, history = [], now = new Date(), includeInternal = true) {
  if (!record) return [];
  const initialOffset = (history.some((x) => x.daysAgo === 0) || record.time === '昨天') ? 1 : 0;
  const firstTime = record.time === '昨天' ? '' : record.time;
  const messages = [
    { id: 'original', author: 'visitor', date: dayAt(now, initialOffset), time: firstTime, text: record.body },
    ...history.map((message) => ({
      ...message,
      date: dayAt(now, message.daysAgo ?? initialOffset),
    })),
    ...localChatTimeline(record, includeInternal),
  ];
  return messages.map((message) => ({ ...message, ...chatTime(message, now) }));
}

function localChatTimeline(record, includeInternal) {
  const replies = (record.replies ?? []).map((value, i) => ({
    ...(typeof value === 'string' ? { text: value } : value),
    id: 'local-' + i, author: 'operator',
  }));
  if (!includeInternal || !record.internalNotes?.length) return replies;
  const notes = record.internalNotes.map((entry, i) => ({
    ...entry, id: 'note-' + i, author: 'operator', kind: 'private-note',
  }));
  return [...replies, ...notes].sort((a, b) =>
    (Date.parse(a.sentAt) || 0) - (Date.parse(b.sentAt) || 0),
  );
}

// Channel capability alone never implies that the recipient opened a message.
export function chatReadReceipt(channel, message) {
  if (channel !== 'web' || message.author !== 'operator' || message.kind === 'private-note') return null;
  if (message.mockReadByVisitor === true) return 'read';
  if (message.mockReadByVisitor === false) return 'unread';
  return null;
}

export { chatIdentity, formatChatConversationNumber } from '../../lib/chat-identity.js';
