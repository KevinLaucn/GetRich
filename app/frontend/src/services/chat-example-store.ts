import { normalizeChat } from '../lib/chat-record.ts';
import { chatSeed, type ChatSeedEntry } from './mock/chat-fixtures.ts';
import { demoChatHistory, type DemoChatHistoryMessage } from './mock/chat-histories.ts';
import { websiteVisitorSession } from './mock/chat-visitor-sessions.ts';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ChatConversationRecord extends ChatSeedEntry {
  status: string;
  channel: string;
  [key: string]: unknown;
}

const key = 'fcj-chat';
const seed: ChatConversationRecord[] = chatSeed.map((entry) =>
  normalizeChat(entry) as ChatConversationRecord,
);
const ids = new Set<string>(seed.map(({ id }) => id));

export function loadExampleConversations(storage?: StorageLike): ChatConversationRecord[] {
  try {
    const raw = (storage ?? globalThis.localStorage).getItem(key);
    const saved: unknown = raw ? JSON.parse(raw) : null;
    if (Array.isArray(saved)) {
      const validSaved = saved.filter(
        (item): item is Partial<ChatConversationRecord> & { id: string } =>
          Boolean(item) && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string',
      );
      const byId = new Map(validSaved.map((item) => [item.id, item]));
      return [
        ...seed.map((record) =>
          byId.has(record.id)
            ? { ...record, ...(normalizeChat(byId.get(record.id)!) as Partial<ChatConversationRecord>) }
            : record,
        ),
        ...validSaved
          .filter((item) => !ids.has(item.id))
          .map((item) => normalizeChat(item) as ChatConversationRecord),
      ];
    }
  } catch {
    // The demo is usable even when storage is disabled or contains invalid JSON.
  }
  return seed;
}

function exampleTimeOrder(time: unknown): number | null {
  if (time === '昨天') return -1;
  if (typeof time !== 'string' || !/^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(time)) return null;
  const [hour, minute] = time.split(':').map(Number);
  return hour * 60 + minute;
}

export function sortExampleConversations(
  records: readonly ChatConversationRecord[],
  direction: 'recent' | 'oldest',
): ChatConversationRecord[] {
  return [...records].sort((a, b) => {
    const left = exampleTimeOrder(a.time);
    const right = exampleTimeOrder(b.time);
    if (left === null) return right === null ? 0 : 1;
    if (right === null) return -1;
    return direction === 'recent' ? right - left : left - right;
  });
}

export function saveExampleConversations(
  records: ChatConversationRecord[],
  storage?: StorageLike,
): boolean {
  try {
    (storage ?? globalThis.localStorage).setItem(key, JSON.stringify(records));
    return true;
  } catch {
    return false;
  }
}

export function exampleChatHistory(
  conversation?: { id: string } | null,
): DemoChatHistoryMessage[] {
  return conversation ? demoChatHistory(conversation.id) : [];
}

export const exampleChatVisitorSession = websiteVisitorSession;
