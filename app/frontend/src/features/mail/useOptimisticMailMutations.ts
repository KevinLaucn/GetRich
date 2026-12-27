import { useMemo, useSyncExternalStore } from 'react';
import type { InfiniteData } from '@tanstack/react-query';
import { notify } from '@/components/common/notifications';
import {
  appQueryClient, broadcastQueryInvalidation, getActiveCacheScopeKey,
  getMemoryCacheScope, queryKeys, removePersistentIdbEntries, subscribeCacheScope,
} from '@/lib/query-client';
import { mergeHeadPageIntoInfiniteData } from '@/lib/list/cache';
import { listHeadQueryKey } from '@/lib/list/head-refresh';
import { desktopPlatform, isDesktopRuntime } from '@/lib/platform';
import {
  archiveMailThread, awaitMailMutation, readAuthoritativeMailInbox,
  spamMailThread, trashMailThread, updateMailStar, updateMailUnread,
} from '@/services/integrations/mail';
import type { BaseThread, MailInboxResponse, MailThread, MailView } from '@/services/http-client';
import { settleMailMutationViews } from './mail-mutation-reconcile-budget';
import {
  mutationCountDeltas, mutationUnread, projectMailMutationRows, type MailMutationAction,
  type MailMutationChange, type MailMutationCountKey, type MailMutationCounts, type MailMutationDeltas,
} from './mail-mutation-projection';

type Pages = InfiniteData<MailInboxResponse, string | null>;
type Pending = MailMutationChange & { key: string; deltas: MailMutationDeltas };
type CountGroup = Partial<MailMutationCounts>;
type Snapshot = {
  changes: ReadonlyMap<string, Pending>;
  counts: ReadonlyMap<string, CountGroup>;
};
const listeners = new Set<() => void>();
let snapshot: Snapshot = { changes: new Map(), counts: new Map() };
const mailboxKey = (scope: string, account: string) => JSON.stringify([scope, account]);
const threadKey = (scope: string, account: string, thread: string) => JSON.stringify([scope, account, thread]);
const reconciles = new Map<string, Promise<boolean>>();
const admissions = new Map<string, { active: number; waiting: (() => void)[] }>();
const pageRowIndex = new WeakMap<Pages, Map<string, MailThread>>();
const publish = (next: Snapshot) => { snapshot = next; for (const notify of listeners) notify(); };
export const subscribeMailMutations = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const getSnapshot = () => snapshot;

// The store lives above individual folders/reader components (and never goes
// to disk). A new login, server or data source retires every old receipt.
subscribeCacheScope(() => {
  const scope = getMemoryCacheScope();
  const changes = new Map([...snapshot.changes].filter(([, entry]) => entry.scope === scope));
  const counts = new Map([...snapshot.counts].filter(([key]) => JSON.parse(key)[0] === scope));
  if (changes.size !== snapshot.changes.size || counts.size !== snapshot.counts.size) publish({ changes, counts });
});

export function useMailMutations(account?: string | null) {
  const current = useSyncExternalStore(subscribeMailMutations, getSnapshot);
  const scope = getMemoryCacheScope();
  const changes = useMemo(() => new Map([...current.changes.values()]
      .filter((entry) => entry.scope === scope && entry.account === account)
      .map((entry) => [entry.thread.id, entry] as const)), [current.changes, scope, account]);
  return {
    changes,
    counts: account ? current.counts.get(mailboxKey(scope, account)) : undefined,
  };
}

export const mailMutationPending = (account: string, thread: string) =>
  snapshot.changes.has(threadKey(getMemoryCacheScope(), account, thread));

function readSidebarCounts(account: string): MailMutationCounts {
  const sidebar = appQueryClient.getQueryData<{ junkUnreadCount: number | null; trashUnreadCount: number | null }>(
    [...queryKeys.mail.totalCount(account), 'sidebar-v2']);
  return {
    inbox: appQueryClient.getQueryData<number | null>(queryKeys.mail.unreadCount(account)) ?? null,
    junk: sidebar?.junkUnreadCount ?? null,
    trash: sidebar?.trashUnreadCount ?? null,
  };
}

function stage(change: MailMutationChange): Pending | null {
  const key = threadKey(change.scope, change.account, change.thread.id);
  if (snapshot.changes.has(key)) return null;
  const entry = { ...change, key, deltas: mutationCountDeltas(change) };
  const changes = new Map(snapshot.changes).set(key, entry);
  const groupKey = mailboxKey(change.scope, change.account);
  const counts = new Map(snapshot.counts);
  const group = { ...counts.get(groupKey) };
  const baseline = readSidebarCounts(change.account);
  for (const [field, delta] of Object.entries(entry.deltas) as [MailMutationCountKey, number][]) {
    const value = Object.hasOwn(group, field) ? group[field] : baseline[field];
    group[field] = typeof value === 'number' ? Math.max(0, value + delta) : null;
  }
  counts.set(groupKey, group);
  publish({ changes, counts });
  return entry;
}

function finish(entry: Pending, succeeded: boolean) {
  if (snapshot.changes.get(entry.key) !== entry) return;
  const changes = new Map(snapshot.changes);
  changes.delete(entry.key);
  const key = mailboxKey(entry.scope, entry.account);
  const counts = new Map(snapshot.counts);
  if (![...changes.values()].some((other) => other.scope === entry.scope && other.account === entry.account)) {
    counts.delete(key);
  } else if (!succeeded) {
    const group = { ...counts.get(key) };
    for (const [field, delta] of Object.entries(entry.deltas) as [MailMutationCountKey, number][]) {
      const value = group[field];
      if (typeof value === 'number') group[field] = Math.max(0, value - delta);
    }
    counts.set(key, group);
  }
  publish({ changes, counts });
}

async function refreshAuthoritative(entry: Pending, succeeded: boolean, partial: boolean) {
  const { scope, account, thread } = entry;
  const controller = new AbortController();
  const sameScope = () => getMemoryCacheScope() === scope;
  const current = () => sameScope() && !controller.signal.aborted;
  const unsubscribe = subscribeCacheScope(() => { if (!sameScope()) controller.abort(); });
  // Bound the serialized authoritative reads even when a desktop bridge or
  // validator chunk fails to respond to cancellation. Late results are fenced
  // by current() before they are allowed to modify a cache.
  const lists = queryKeys.mail.lists(account);
  const listQueries = () => appQueryClient.getQueryCache().findAll({ queryKey: lists });
  const countsKey = [...queryKeys.mail.totalCount(account), 'sidebar-v2'];
  const unreadKey = queryKeys.mail.unreadCount(account);
  const threadKey = queryKeys.mail.thread(account, thread.id);
  const threadPages = { queryKey: threadKey, predicate: ({ queryKey }: { queryKey: readonly unknown[] }) => queryKey[4] === 'pages' };
  try {
    // In-flight head reads use their own key; cancel them as well as old
    // pagination reads. No old data can overwrite the post-commit patch.
    await Promise.all([
      appQueryClient.cancelQueries({ queryKey: lists }),
      ...listQueries().map(({ queryKey }) =>
        appQueryClient.cancelQueries({ queryKey: listHeadQueryKey(queryKey), exact: true })),
      appQueryClient.cancelQueries({ queryKey: unreadKey }),
      appQueryClient.cancelQueries({ queryKey: countsKey }),
      appQueryClient.cancelQueries(threadPages),
    ]);
    if (!current()) return;
    const change = new Map([[thread.id, entry]]);
    if (succeeded) {
      // Now, and only now, the durable server result permits changing known
      // cached membership. A server refresh will replace the guessed preview.
      for (const query of listQueries()) {
        const queryKey = query.queryKey;
        const view = queryKey[3];
        if (typeof view !== 'string') continue;
        const search = typeof queryKey[4] === 'string' ? queryKey[4] : '';
        appQueryClient.setQueryData<Pages>(queryKey, (data) => {
          if (!data?.pages.length) return data;
          const exists = data.pages.some((page) => page.threads.some(({ id }) => id === thread.id));
          const pages = data.pages.map((page, index) => {
            const rows = projectMailMutationRows(page.threads, view, change, !search && !exists && index === 0);
            return rows === page.threads ? page : { ...page, threads: rows };
          });
          return pages.some((page, i) => page !== data.pages[i]) ? { ...data, pages } : data;
        });
      }
      const unread = mutationUnread(entry.action);
      if (unread !== undefined) {
        appQueryClient.setQueriesData<InfiniteData<{ messages: { id: string; unread?: boolean | null }[] }>>(
          threadPages,
          data => data && { ...data, pages: data.pages.map(page => ({
            ...page, messages: page.messages.map(message =>
              entry.knownMessageIds?.has(message.id) ? { ...message, unread } : message),
          })) },
        );
      }
    }
    void removePersistentIdbEntries(`mailLists:${getActiveCacheScopeKey()}:${account}:`);
    void removePersistentIdbEntries(`mailThreads:${getActiveCacheScopeKey()}:["${account}","${thread.id}"`);
    await Promise.all([
      appQueryClient.invalidateQueries({ queryKey: lists, refetchType: 'none' }),
      appQueryClient.invalidateQueries({ ...threadPages, refetchType: 'none' }),
    ]);
    if (isDesktopRuntime()) void desktopPlatform.triggerMailSync(account).catch(() => {});

    // Read actual server pages (desktop local fallback isn't proof).
    // Ordinary committed writes need only a first page; an uncertain/partial
    // operation touching a loaded tail uses its new cursor to repair that tail.
    const active = listQueries().filter(query => query.isActive());
    const settled = new Set<unknown>();
    const results = await settleMailMutationViews(active, controller, async (query) => {
      const view = query.queryKey[3] as MailView;
      const search = typeof query.queryKey[4] === 'string' ? query.queryKey[4] : '';
      const data = appQueryClient.getQueryData<Pages>(query.queryKey);
      const fresh = await readAuthoritativeMailInbox(account, view, null, controller.signal, search);
      if (!current() || appQueryClient.getQueryCache().find({ queryKey: query.queryKey, exact: true }) !== query) return;
      const targetInTail = data?.pages.slice(1).some(page => page.threads.some(row => row.id === thread.id));
      if (partial && targetInTail) {
        const pages = [fresh];
        const pageParams: (string | null)[] = [null];
        const cursors = new Set<string>();
        for (let i = 1; i < (data?.pages.length ?? 1); i++) {
          const cursor = pages.at(-1)?.nextCursor;
          if (!current()) return;
          if (!cursor) break;
          if (cursors.has(cursor)) throw new Error('Repeated mail page cursor');
          cursors.add(cursor);
          const next = await readAuthoritativeMailInbox(account, view, cursor, controller.signal, search);
          pages.push(next);
          pageParams.push(cursor);
        }
        if (current() && appQueryClient.getQueryCache().find({ queryKey: query.queryKey, exact: true }) === query) {
          appQueryClient.setQueryData<Pages>(query.queryKey, { pages, pageParams });
          settled.add(query);
        }
        return;
      }
      appQueryClient.setQueryData<Pages>(query.queryKey, previous =>
        mergeHeadPageIntoInfiniteData(previous, fresh, page => page.threads,
          (page, threads) => ({ ...page, threads }), row => row.id, page => page.nextCursor));
      settled.add(query);
    });
    if (!sameScope()) return false;
    const complete = active.length > 0 && results.every((result, index) => result.status === 'fulfilled' && settled.has(active[index]));
    // Successful views already converged. A failed view is independently
    // invalidated; ordinary query retry/focus can heal it without holding the
    // same-mailbox reconciliation queue or repeating successful reads.
    for (const query of active) {
      if (!settled.has(query)) void appQueryClient.invalidateQueries({
        queryKey: query.queryKey, exact: true, refetchType: 'active',
      });
    }
    if (partial) {
      appQueryClient.removeQueries({ queryKey: lists, type: 'inactive' });
      void appQueryClient.refetchQueries({ ...threadPages, type: 'active' });
    } else if (mutationUnread(entry.action) !== undefined) {
      void appQueryClient.refetchQueries({ ...threadPages, type: 'active' });
    }
    if (sameScope()) {
      // Counts are ancillary: a failed or slow count endpoint must never keep
      // a finished mutation pending. Retain the last known server counts and
      // let active subscribers refresh them independently.
      void appQueryClient.invalidateQueries({ queryKey: unreadKey });
      void appQueryClient.invalidateQueries({ queryKey: countsKey });
      broadcastQueryInvalidation(lists);
      broadcastQueryInvalidation(unreadKey);
      broadcastQueryInvalidation(queryKeys.mail.totalCount(account));
    }
    return complete;
  } finally {
    unsubscribe();
  }
}

async function reconcile(entry: Pending, succeeded: boolean, partial: boolean) {
  // Distinct threads are admitted independently; serialize only their cache
  // convergence so a slow earlier GET cannot overwrite a later completion.
  const key = mailboxKey(entry.scope, entry.account);
  const task = (reconciles.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
    if (getMemoryCacheScope() !== entry.scope) return false;
    try {
      return (await refreshAuthoritative(entry, succeeded, partial)) === true;
    } catch {
      if (getMemoryCacheScope() === entry.scope) {
        void appQueryClient.invalidateQueries({
          queryKey: queryKeys.mail.lists(entry.account), refetchType: 'active',
        });
      }
      return false;
    }
  });
  reconciles.set(key, task);
  try { return await task; }
  finally { if (reconciles.get(key) === task) reconciles.delete(key); }
}

async function admit<T>(entry: Pending, submit: () => Promise<T>): Promise<T> {
  const key = mailboxKey(entry.scope, entry.account);
  const queue = admissions.get(key) ?? { active: 0, waiting: [] };
  admissions.set(key, queue);
  // Stage every selected row immediately, but bound only admission requests.
  // Releasing a slot after its receipt lets unrelated jobs continue while
  // Gmail executes the already accepted mutations in order.
  if (queue.active >= 4) await new Promise<void>(resolve => queue.waiting.push(resolve));
  else queue.active++;
  try {
    if (entry.scope !== getMemoryCacheScope()) throw new DOMException('Account context changed', 'AbortError');
    return await submit();
  } finally {
    const next = queue.waiting.shift();
    if (next) next();
    else if (--queue.active === 0) admissions.delete(key);
  }
}

const labels = {
  trash: ['移至废纸篓', '已移至废纸篓'], restore: ['恢复邮件', '已恢复到收件箱'],
  archive: ['归档', '已完成并归档'], restoreArchive: ['取消归档', '已恢复到收件箱'],
  spam: ['移入垃圾邮件', '已移入垃圾邮件'], read: ['标记已读', ''], unread: ['标记未读', ''],
  star: ['收藏', ''], unstar: ['取消收藏', ''],
} as const;

export interface StartMailMutation {
  account: string;
  thread: BaseThread;
  row?: MailThread;
  action: MailMutationAction;
  view: string;
  silent?: boolean;
  onStage?: () => void;
  beforeSubmit?: Promise<unknown>;
  knownMessageIds?: readonly string[];
}

export async function startMailMutation(options: StartMailMutation): Promise<boolean> {
  const { account, thread, action, view, silent } = options;
  const scope = getMemoryCacheScope();
  const memberViews = new Set([view]);
  let row = options.row;
  for (const [queryKey, data] of appQueryClient.getQueriesData<Pages>({ queryKey: queryKeys.mail.lists(account) })) {
    if (!data) continue;
    let index = pageRowIndex.get(data);
    if (!index) {
      index = new Map(data.pages.flatMap(page => page.threads).map(item => [item.id, item]));
      pageRowIndex.set(data, index);
    }
    const found = index.get(thread.id);
    if (found && typeof queryKey[3] === 'string') {
      memberViews.add(queryKey[3]);
      row ??= found;
    }
  }
  const knownMessageIds = new Set(options.knownMessageIds);
  if (mutationUnread(action) !== undefined) {
    const cached = appQueryClient.getQueriesData<InfiniteData<{ messages: { id: string }[] }>>({
      queryKey: queryKeys.mail.thread(account, thread.id), predicate: ({ queryKey }) => queryKey[4] === 'pages',
    });
    for (const [, data] of cached) for (const page of data?.pages ?? []) {
      for (const message of page.messages) knownMessageIds.add(message.id);
    }
  }
  const entry = stage({ scope, account, thread, row, action, sourceView: view, memberViews, knownMessageIds });
  if (!entry) return false;
  options.onStage?.();
  let succeeded = false;
  let partial = false;
  let outcomeUnknown = false;
  let failure: unknown;
  try {
    await options.beforeSubmit;
    if (scope !== getMemoryCacheScope()) return false;
    const receipt = await admit<object>(entry, async () => action === 'trash' || action === 'restore'
      ? trashMailThread(account, thread.id, action === 'restore')
      : action === 'archive' || action === 'restoreArchive'
        ? archiveMailThread(account, thread.id, action === 'restoreArchive')
        : action === 'spam' ? spamMailThread(account, thread.id)
          : action === 'star' || action === 'unstar' ? updateMailStar(account, thread.id, action === 'star')
            : updateMailUnread(account, thread.id, action === 'unread'));
    await awaitMailMutation(account, receipt, scope);
    succeeded = true;
  } catch (error) {
    failure = error;
    const code = (error as { code?: string } | null)?.code;
    // A partial or unknown outcome needs actual server state, not an inverse
    // request or stale snapshot rollback. No pending receipt counts as success.
    const terminal = (error as { mutationTerminal?: boolean } | null)?.mutationTerminal === true;
    const http = (error as { status?: number } | null)?.status;
    outcomeUnknown = !terminal && (code === 'mail_mutation_pending' || !http || http >= 500 || http === 408);
    partial = terminal || outcomeUnknown || code === 'mail_mutation_partial';
  }
  if (scope !== getMemoryCacheScope()) return false;
  const reconciled = await reconcile(entry, succeeded, partial);
  if (scope !== getMemoryCacheScope()) return false;
  finish(entry, succeeded);
  if (!silent) {
    const [actionLabel, successLabel] = labels[action];
    if (succeeded) {
      if (successLabel) notify.success({ title: successLabel });
    } else if (outcomeUnknown) {
      notify.warning({ title: `${actionLabel}状态未确认`,
        description: reconciled ? '暂按服务器最新状态显示，不会自动重新提交。' : '暂时无法核对服务器状态，请稍后查看。' });
    } else if (partial) {
      notify.warning({ title: `${actionLabel}未能完全完成`,
        description: reconciled ? '已核对服务器最新状态。' : '暂时无法核对服务器状态，请稍后查看。' });
    } else {
      notify.error({ title: `${actionLabel}失败`, description: failure instanceof Error ? failure.message : undefined });
    }
  }
  return succeeded;
}
