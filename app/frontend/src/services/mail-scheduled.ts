import { getCacheSessionGeneration, getMemoryCacheScope } from '@/lib/query-client';
import { requestGeneratedOperation } from './http-client';
import type { ScheduledMailItem, ScheduledSendChange } from '@/generated/api';

export type { ScheduledMailItem };

export async function listScheduledMail(account: string, signal?: AbortSignal): Promise<ScheduledMailItem[]> {
  const scope = getMemoryCacheScope();
  const generation = getCacheSessionGeneration();
  const items = new Map<string, ScheduledMailItem>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await requestGeneratedOperation('mailScheduledList', {
      query: { account, ...(cursor ? { cursor } : {}) }, signal,
    });
    if (scope !== getMemoryCacheScope() || generation !== getCacheSessionGeneration()) {
      throw new DOMException('Mailbox session changed', 'AbortError');
    }
    for (const item of page.items) items.set(item.jobId, item);
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new Error('定时发送列表已变化，请刷新。');
    if (cursor) seen.add(cursor);
  } while (cursor);
  return [...items.values()];
}

export async function changeScheduledMail(
  account: string, item: ScheduledMailItem, action: ScheduledSendChange['action'], scheduledAt?: string,
): Promise<void> {
  await requestGeneratedOperation('mailScheduledChange', {
    query: { account },
    body: { jobId: item.jobId, revision: item.revision, action, ...(scheduledAt ? { scheduledAt } : {}) },
  });
}
