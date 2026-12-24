import {
  getActiveCacheScopeKey, getCacheSessionGeneration, PERSISTENT_CACHE_POLICIES,
  readPersistentCache, writePersistentCache,
} from './query-client.ts';

// Only authoritative accepted receipts. No body, snippet, draft, or send action
// is persisted. Scope is the same server / owner / source as the mail cache.
type Receipt = {
  requestKey: string; accountId: string; timestamp: number; subject: string;
  recipient: string; jobId: string; threadId?: string;
};
const policy = PERSISTENT_CACHE_POLICIES.mailSentReceipts;

function read(scope: string): Receipt[] {
  const payload = readPersistentCache<unknown[]>('mailSentReceipts', scope,
    (value): value is unknown[] => Array.isArray(value))?.data ?? [];
  const minTime = (Date.now() - policy.diskTtlMs) / 1000;
  return payload.flatMap((value): Receipt[] => {
    if (!value || typeof value !== 'object') return [];
    const row = value as Partial<Receipt>;
    if (typeof row.requestKey !== 'string' || !row.requestKey || row.requestKey.length > 256 ||
        typeof row.accountId !== 'string' || !row.accountId || row.accountId.length > 256 ||
        typeof row.jobId !== 'string' || !row.jobId || row.jobId.length > 256 ||
        typeof row.timestamp !== 'number' || !Number.isFinite(row.timestamp) ||
        row.timestamp < minTime || row.timestamp > Date.now() / 1000 + 60 ||
        typeof row.subject !== 'string' || typeof row.recipient !== 'string') return [];
    return [{ requestKey: row.requestKey, accountId: row.accountId, jobId: row.jobId,
      timestamp: row.timestamp, subject: row.subject.slice(0, 512), recipient: row.recipient.slice(0, 512),
      ...(typeof row.threadId === 'string' && row.threadId.length <= 256 && row.threadId
        ? { threadId: row.threadId } : {}) }];
  }).sort((a, b) => b.timestamp - a.timestamp).slice(0, policy.maxEntries);
}

export function readMailSentReceipts(scope = getActiveCacheScopeKey()) {
  return read(scope).map((row) => ({ ...row, snippet: '', status: 'sent_syncing' as const }));
}

export function recordMailSentReceipt(receipt: Receipt, scope: string, generation: number) {
  const existing = read(scope);
  const row: Receipt = {
    requestKey: receipt.requestKey, accountId: receipt.accountId, timestamp: receipt.timestamp,
    subject: receipt.subject.slice(0, 512), recipient: receipt.recipient.slice(0, 512),
    jobId: receipt.jobId, ...(receipt.threadId ? { threadId: receipt.threadId } : {}),
  };
  writePersistentCache('mailSentReceipts', scope,
    [row, ...existing.filter((item) => item.requestKey !== row.requestKey)]
      .sort((a, b) => b.timestamp - a.timestamp).slice(0, policy.maxEntries), generation);
}

export function updateMailSentReceiptThread(key: string, threadId: string, scope = getActiveCacheScopeKey()) {
  const generation = getCacheSessionGeneration();
  const record = read(scope).find((row) => row.requestKey === key);
  if (record) recordMailSentReceipt({ ...record, threadId }, scope, generation);
}

export function removeMailSentReceipts(keys: readonly string[], scope = getActiveCacheScopeKey(), accountId?: string) {
  const generation = getCacheSessionGeneration();
  const remove = new Set(keys);
  const existing = read(scope);
  const kept = existing.filter((row) => !remove.has(row.requestKey) && row.accountId !== accountId);
  if (kept.length !== existing.length) writePersistentCache('mailSentReceipts', scope, kept, generation);
}
