import { dayAt } from '../../lib/local-date.ts';
import { parseDateTime } from '../../lib/datetime/index.ts';
import type { CrmCommunicationItemDto } from '../../generated/api/types.gen.ts';
import type { CrmRecord } from '../crm-browser-store.ts';
import { matchingContacts } from '../contact-identity.ts';
import { chatSeed } from './chat-fixtures.ts';
import { demoChatHistory } from './chat-histories.ts';

export function listDemoContactConversations(record: CrmRecord): CrmCommunicationItemDto[] {
  return chatSeed.flatMap((chat) => {
    const channel = chat.channel ?? 'web';
    const externalValue = channel === 'web' ? chat.visitorId : chat.handle;
    if (!externalValue || !matchingContacts([record], { channel, externalValue }).length) return [];
    const last = demoChatHistory(chat.id).at(-1);
    const clock = last?.time ?? chat.time;
    const day = dayAt(Date.now(), last?.daysAgo ?? (chat.time === '昨天' ? 1 : 0));
    const time = parseDateTime(day + 'T' + clock);
    if (!time) return [];
    return [
      {
        id: chat.id,
        channel,
        occurredAt: time.date.toISOString(),
        subjectOrTitle: chat.topic || chat.name,
        targetType: 'chat_conversation',
        targetId: chat.id,
      },
    ];
  });
}
