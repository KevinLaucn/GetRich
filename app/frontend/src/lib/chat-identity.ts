export interface ChatIdentityRecord {
  id: string;
  channel: string;
  contactId?: string | null;
}

export function chatIdentity(record: ChatIdentityRecord): string {
  return record.contactId || record.channel + ':' + record.id;
}

// API 约定：后端返回工作区内唯一的正整数 display_number（UI 映射为 displayNumber）。
// 前端只补齐最少 4 位，不能自行发号、截断长号码或拿展示短号当线程主键。
export function formatChatConversationNumber(value: unknown): string {
  const digits = typeof value === 'number' && Number.isSafeInteger(value)
    ? String(value) : typeof value === 'string' ? value : '';
  if (!/^[1-9][0-9]*$/.test(digits)) return '';
  return '#' + digits.padStart(4, '0');
}
