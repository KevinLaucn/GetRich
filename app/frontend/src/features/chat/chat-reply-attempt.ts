/**
 * Persist only a scoped content fingerprint and provider idempotency key.
 * Never put the reply text into browser storage. Reusing the key after a
 * reload in the same authenticated scope protects an uncertain submission.
 */
const PREFIX = 'getrich:chat-reply-attempt:v2:';
const DIGEST = /^[0-9a-f]{64}$/;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function chatReplyAttemptStorageKey(scope: string, accountId: string, conversationId: string): string {
  return PREFIX + JSON.stringify([scope, accountId, conversationId]);
}

export async function chatReplyFingerprint(storageKey: string, text: string): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([storageKey, text.trim()]));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export interface ChatReplyAttempt {
  key: string;
  authGeneration?: string;
}

export function loadChatReplyLedger(storageKey: string): Map<string, ChatReplyAttempt> {
  try {
    const raw = globalThis.sessionStorage.getItem(storageKey);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!Array.isArray(parsed)) return new Map();
    const attempts = new Map<string, ChatReplyAttempt>();
    for (const entry of parsed) {
      if (Array.isArray(entry) && (entry.length === 2 || entry.length === 3) &&
          typeof entry[0] === 'string' && DIGEST.test(entry[0]) &&
          typeof entry[1] === 'string' && UUID_V4.test(entry[1]) &&
          (entry.length === 2 || (typeof entry[2] === 'string' && UUID_V4.test(entry[2])))) {
        attempts.set(entry[0], { key: entry[1], ...(entry[2] ? { authGeneration: entry[2] } : {}) });
      }
    }
    return attempts;
  } catch {
    return new Map();
  }
}

export function saveChatReplyLedger(storageKey: string, attempts: ReadonlyMap<string, ChatReplyAttempt>): boolean {
  try {
    if (attempts.size) {
      globalThis.sessionStorage.setItem(storageKey, JSON.stringify([...attempts].map(([digest, attempt]) =>
        attempt.authGeneration ? [digest, attempt.key, attempt.authGeneration] : [digest, attempt.key])));
    } else {
      globalThis.sessionStorage.removeItem(storageKey);
    }
    return true;
  } catch {
    // A session can still keep retry metadata in memory when storage is unavailable.
    return false;
  }
}

// Legacy v2 callers only persisted scoped fingerprints and provider UUIDs.
export function loadChatReplyAttempts(storageKey: string): Map<string, string> {
  return new Map([...loadChatReplyLedger(storageKey)].map(([digest, attempt]) => [digest, attempt.key]));
}

export function saveChatReplyAttempts(storageKey: string, attempts: ReadonlyMap<string, string>): boolean {
  return saveChatReplyLedger(storageKey, new Map([...attempts].map(([digest, key]) => [digest, { key }])));
}
