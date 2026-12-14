import { chatChannelNames } from '../config/chat-channels.js';

export const chatStates = {
  open: { name: '进行中', replyable: true },
  pending: { name: '等待中', replyable: true },
  resolved: { name: '已解决', replyable: false },
};

export function normalizeChat(record) {
  const { folder, status, channel, ...rest } = record;
  return {
    ...rest,
    // Preserve excluded spam records and map the previous snoozed status.
    status: status === 'spam' ? 'spam' : status === 'snoozed' ? 'pending' :
      Object.hasOwn(chatStates, status) ? status : folder === '已结束' ? 'resolved' : 'open',
    channel: Object.hasOwn(chatChannelNames, channel) ? channel : 'web',
  };
}
