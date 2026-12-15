import { chatChannelNames, type ChatChannelKey } from '../config/chat-channels.ts';

export const chatStates = {
  open: { name: '进行中', replyable: true },
  pending: { name: '等待中', replyable: true },
  resolved: { name: '已解决', replyable: false },
} as const;

export type ChatStateKey = keyof typeof chatStates;
export type NormalizedChatStatus = ChatStateKey | 'spam';

export interface ChatRecordInput {
  folder?: string;
  status?: string;
  channel?: string;
}

export function normalizeChat<T extends ChatRecordInput>(
  record: T,
): Omit<T, 'folder' | 'status' | 'channel'> & {
  status: NormalizedChatStatus;
  channel: ChatChannelKey;
} {
  const { folder, status, channel, ...rest } = record;
  const resolvedStatus: NormalizedChatStatus =
    status === 'spam'
      ? 'spam'
      : status === 'snoozed'
        ? 'pending'
        : status && Object.hasOwn(chatStates, status)
          ? (status as ChatStateKey)
          : folder === '已结束'
            ? 'resolved'
            : 'open';
  const resolvedChannel: ChatChannelKey =
    channel && Object.hasOwn(chatChannelNames, channel)
      ? (channel as ChatChannelKey)
      : 'web';
  return {
    ...rest,
    // Preserve excluded spam records and map the previous snoozed status.
    status: resolvedStatus,
    channel: resolvedChannel,
  };
}
