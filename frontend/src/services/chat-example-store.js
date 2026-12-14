import { normalizeChat } from '../lib/chat-record.js';
import { chatSeed } from './mock/chat-fixtures.js';
import { demoChatHistory } from './mock/chat-histories.js';
import { websiteVisitorSession } from './mock/chat-visitor-sessions.js';

const key = 'fcj-chat';
const seed = chatSeed.map(normalizeChat);
const ids = new Set(seed.map(({ id }) => id));

export function loadExampleConversations(storage) {
  try {
    const saved = JSON.parse((storage ?? globalThis.localStorage).getItem(key));
    if (Array.isArray(saved)) {
      const byId = new Map(saved.filter(Boolean).map((item) => [item.id, item]));
      return [
        ...seed.map((record) => byId.has(record.id)
          ? { ...record, ...normalizeChat(byId.get(record.id)) }
          : record),
        ...saved.filter((item) => item && !ids.has(item.id)).map(normalizeChat),
      ];
    }
  } catch {
    // The demo is usable even when storage is disabled or contains invalid JSON.
  }
  return seed;
}

export function saveExampleConversations(records, storage) {
  try {
    (storage ?? globalThis.localStorage).setItem(key, JSON.stringify(records));
    return true;
  } catch {
    return false;
  }
}

export function exampleChatHistory(conversation) {
  return conversation ? demoChatHistory(conversation.id) : [];
}

export const exampleChatVisitorSession = websiteVisitorSession;
