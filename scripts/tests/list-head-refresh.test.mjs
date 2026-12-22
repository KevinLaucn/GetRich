import assert from 'node:assert/strict';
import test from 'node:test';
import { InfiniteQueryObserver, QueryClient } from '@tanstack/react-query';
import { invalidatePagedListHeads, refreshInfiniteListHead, registerActiveListHead } from '../../app/frontend/src/lib/list/head-refresh.ts';

const listQueryKey = ['fixture-mail', 'inbox'];
const helpers = {
  queryKey: listQueryKey,
  getItems: (page) => page.items,
  setItems: (page, items) => ({ ...page, items }),
  getItemKey: (item) => item,
  getNextPageParam: (page) => page.next,
};
const nextPage = (n) => ({ items: ['row-' + n], next: n + 1 });
const fullList = () => ({
  pages: Array.from({ length: 12 }, (_, n) => nextPage(n)),
  pageParams: [null, ...Array.from({ length: 11 }, (_, n) => n + 1)],
});

test('refreshing twelve loaded pages issues one head GET and preserves the valid tail', async (t) => {
  const queryClient = new QueryClient();
  t.after(() => queryClient.clear());
  queryClient.setQueryData(listQueryKey, fullList());
  let reads = 0;
  let resolve;
  const read = () => {
    reads += 1;
    return new Promise((ok) => { resolve = ok; });
  };
  const first = refreshInfiniteListHead({ ...helpers, queryClient, read });
  const second = refreshInfiniteListHead({ ...helpers, queryClient, read });
  assert.equal(reads, 1);
  assert.equal(queryClient.getQueryData(listQueryKey).pages.length, 12);
  resolve({ items: ['new', 'row-0', 'row-1'], next: 1 });
  await Promise.all([first, second]);
  const list = queryClient.getQueryData(listQueryKey);
  assert.equal(list.pages.length, 12);
  assert.deepEqual(list.pages[0].items, ['new', 'row-0', 'row-1']);
  assert.equal(list.pages.flatMap(helpers.getItems).filter(x => x === 'row-1').length, 1);
});

test('changed boundary leaves one validated head and the next request uses the new cursor', async (t) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  t.after(() => queryClient.clear());
  queryClient.setQueryData(listQueryKey, fullList());
  let used;
  const observer = new InfiniteQueryObserver(queryClient, {
    queryKey: listQueryKey, initialPageParam: null, staleTime: Infinity,
    getNextPageParam: helpers.getNextPageParam,
    queryFn: async ({ pageParam }) => { used = pageParam; return nextPage(pageParam); },
  });
  t.after(observer.subscribe(() => {}));
  await refreshInfiniteListHead({
    ...helpers, queryClient, read: async () => ({ items: ['new-boundary'], next: 33 }),
  });
  assert.equal(queryClient.getQueryData(listQueryKey).pages.length, 1);
  assert.equal(used, undefined, 'head refresh itself never replays the tail');
  await observer.fetchNextPage();
  assert.equal(used, 33);
});

test('failed or late head reads never erase cached content or revive a cleared account', async (t) => {
  const queryClient = new QueryClient();
  t.after(() => queryClient.clear());
  queryClient.setQueryData(listQueryKey, fullList());
  await assert.rejects(refreshInfiniteListHead({
    ...helpers, queryClient, read: async () => { throw Error('temporary'); },
  }), /temporary/);
  assert.equal(queryClient.getQueryData(listQueryKey).pages.length, 12);
  let resolve;
  const reads = refreshInfiniteListHead({
    ...helpers, queryClient, read: () => new Promise((ok) => { resolve = ok; }),
  });
  const cancelled = assert.rejects(reads);
  queryClient.clear();
  queryClient.setQueryData(listQueryKey, { pages: [nextPage(50)], pageParams: [null] });
  resolve(nextPage(999));
  await cancelled;
  assert.deepEqual(queryClient.getQueryData(listQueryKey).pages, [nextPage(50)]);
});

test('passive mailbox invalidation refreshes one active head and leaves other views cached', async (t) => {
  const queryClient = new QueryClient();
  t.after(() => queryClient.clear());
  queryClient.setQueryData(listQueryKey, fullList());
  const other = ['fixture-mail', 'sent'];
  queryClient.setQueryData(other, fullList());
  let fullRequests = 0;
  let headRequests = 0;
  const observer = new InfiniteQueryObserver(queryClient, {
    queryKey: listQueryKey, initialPageParam: null, staleTime: Infinity,
    queryFn: async () => { fullRequests += 1; return nextPage(0); },
    getNextPageParam: helpers.getNextPageParam,
  });
  t.after(observer.subscribe(() => {}));
  t.after(registerActiveListHead(queryClient, listQueryKey, () =>
    refreshInfiniteListHead({ ...helpers, queryClient, read: async () => {
      headRequests += 1; return nextPage(0);
    } }),
  ));
  await invalidatePagedListHeads(queryClient, ['fixture-mail']);
  assert.equal(fullRequests, 0);
  assert.equal(headRequests, 1);
  assert.equal(queryClient.getQueryData(listQueryKey).pages.length, 12);
  assert.equal(queryClient.getQueryData(other).pages.length, 12);
  assert.equal(queryClient.getQueryState(other).isInvalidated, true);
});
