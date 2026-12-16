import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BoundedScrollStore,
  LIST_DEFAULTS,
  batchUpdateItemsInPages,
  computeAnchorScrollOffset,
  flattenPages,
  nextFocusedKeyAfterDelete,
  prependItemInPages,
  removeItemsInPages,
  resolveSafeNextCursor,
  restoreItemInPages,
  selectAllKeys,
  selectRangeSelection,
  shouldAutoFillContainer,
  shouldAutoPrefetch,
  toggleMultiSelection,
  toggleSingleSelection,
  updateItemInPages,
  upsertItemInPages,
} from '../../app/frontend/src/lib/list/index.ts';

const getItems = (page) => page.items;
const setItems = (page, items) => ({ ...page, items });
const getKey = (item) => item.id;

test('flattenPages deduplicates across pages and resolveSafeNextCursor blocks looping cursors', () => {
  const seen = new Set();
  assert.equal(resolveSafeNextCursor(seen, 'c1', true), 'c1');
  assert.equal(resolveSafeNextCursor(seen, 'c1', true), undefined);
  assert.equal(resolveSafeNextCursor(seen, 'c2', false), undefined);

  const items = flattenPages(
    [
      { items: [{ id: '1', v: 1 }, { id: '2', v: 2 }], nextCursor: 'c1' },
      { items: [], nextCursor: 'c2' },
      { items: [{ id: '2', v: 20 }, { id: '3', v: 3 }], nextCursor: null },
    ],
    getItems,
    getKey,
  );
  assert.deepEqual(items, [
    { id: '1', v: 1 },
    { id: '2', v: 20 },
    { id: '3', v: 3 },
  ]);
});

test('prefetch and auto-fill respect bounds, errors, and thresholds', () => {
  assert.equal(
    shouldAutoPrefetch({
      scrollHeight: 2000,
      scrollTop: 1000,
      clientHeight: 500,
      hasNextPage: true,
      isFetchingNextPage: false,
      hasError: false,
    }),
    true,
  );
  assert.equal(
    shouldAutoPrefetch({
      scrollHeight: 2000,
      scrollTop: 1000,
      clientHeight: 500,
      hasNextPage: true,
      isFetchingNextPage: false,
      hasError: true,
    }),
    false,
  );
  assert.equal(
    shouldAutoFillContainer({
      scrollHeight: 400,
      clientHeight: 600,
      hasNextPage: true,
      isFetchingNextPage: false,
      autoFilledPages: 2,
      hasError: false,
    }),
    true,
  );
  assert.equal(
    shouldAutoFillContainer({
      scrollHeight: 400,
      clientHeight: 600,
      hasNextPage: true,
      isFetchingNextPage: false,
      autoFilledPages: LIST_DEFAULTS.autoFillMaxPages,
      hasError: false,
    }),
    false,
  );
});

test('cache helpers support prepend, upsert, update, batch update, remove, and restore', () => {
  const initial = {
    pages: [
      { items: [{ id: 'a', unread: true }, { id: 'b', unread: false }] },
      { items: [{ id: 'c', unread: true }] },
    ],
    pageParams: [null, 'c1'],
  };

  const prepended = prependItemInPages(initial, { id: 'z', unread: true }, getItems, setItems, getKey);
  assert.deepEqual(prepended.pages[0].items.map(getKey), ['z', 'a', 'b']);

  const upserted = upsertItemInPages(prepended, { id: 'b', unread: true }, getItems, setItems, getKey);
  assert.equal(upserted.pages[0].items[2].unread, true);

  const updated = updateItemInPages(
    upserted,
    'a',
    (item) => ({ ...item, unread: false }),
    getItems,
    setItems,
    getKey,
  );
  assert.equal(updated.pages[0].items[1].unread, false);

  const batchRemoved = removeItemsInPages(updated, new Set(['a', 'c']), getItems, setItems, getKey);
  assert.deepEqual(flattenPages(batchRemoved.pages, getItems, getKey).map(getKey), ['z', 'b']);

  const batchUpdated = batchUpdateItemsInPages(
    updated,
    new Set(['z', 'b']),
    (item) => ({ ...item, unread: false }),
    getItems,
    setItems,
    getKey,
  );
  assert.equal(batchUpdated.pages[0].items.every((i) => !i.unread), true);

  const restored = restoreItemInPages(
    batchRemoved,
    { id: 'a', unread: false },
    1,
    getItems,
    setItems,
    getKey,
  );
  assert.deepEqual(restored.pages[0].items.map(getKey), ['z', 'a', 'b']);
});

test('rollback restores the flattened position across overlapping pages without moving other rows', () => {
  const row = (id) => ({ id, timestamp: 100 });
  const initial = {
    pages: [
      { items: ['a', 'b'].map(row), nextCursor: 'p2' },
      { items: ['b', 'c', 'd', 'e'].map(row), nextCursor: 'p3' },
      { items: ['f', 'g'].map(row), nextCursor: null },
    ],
    pageParams: [null, 'p2', 'p3'],
  };
  const entries = flattenPages(initial.pages, getItems, getKey);
  for (const id of ['c', 'd', 'e', 'f', 'g']) {
    const index = entries.findIndex((entry) => entry.id === id);
    const removed = removeItemsInPages(initial, new Set([id]), getItems, setItems, getKey);
    const restored = restoreItemInPages(removed, entries[index], index, getItems, setItems, getKey);
    assert.deepEqual(flattenPages(restored.pages, getItems, getKey), entries, id);
    assert.equal(restored.pageParams, initial.pageParams);
    assert.equal(restored.pages[0], removed.pages[0]);
    assert.equal(flattenPages(removed.pages, getItems, getKey).length, entries.length - 1);
    assert.equal(restoreItemInPages(restored, row(id), 0, getItems, setItems, getKey), restored);
  }
});

test('rollback handles empty pages, out-of-range positions and a fresher copy on a later page', () => {
  const data = { pages: [{ items: [] }, { items: [{ id: 'a' }] }, { items: [] }], pageParams: [null, 'p2', 'p3'] };
  const restore = (id, index) => restoreItemInPages(data, { id }, index, getItems, setItems, getKey);
  assert.deepEqual(flattenPages(restore('z', 99).pages, getItems, getKey).map(getKey), ['a', 'z']);
  assert.deepEqual(flattenPages(restore('z', -1).pages, getItems, getKey).map(getKey), ['z', 'a']);
  assert.equal(restore('a', 0), data);
});

test('BoundedScrollStore enforces LRU capacity and anchor restoration handles inserts/deletes', () => {
  const store = new BoundedScrollStore(2);
  store.set('s1', { scrollOffset: 100, anchorKey: 'k1', anchorOffsetPx: 10, focusedKey: 'k1' });
  store.set('s2', { scrollOffset: 200, anchorKey: 'k2', anchorOffsetPx: 0, focusedKey: 'k2' });
  // Touch s1 so s2 becomes LRU
  assert.equal(store.get('s1')?.scrollOffset, 100);
  store.set('s3', { scrollOffset: 300, anchorKey: 'k3', anchorOffsetPx: 0, focusedKey: 'k3' });
  assert.equal(store.get('s2'), undefined);
  assert.equal(store.size, 2);

  // If new mail inserted above k1 pushes k1 down from 110 to 260, anchor offset keeps k1 steady
  const anchored = computeAnchorScrollOffset({
    anchor: store.get('s1'),
    getAnchorItemTop: (key) => (key === 'k1' ? 260 : null),
  });
  assert.equal(anchored, 250);

  // If k1 was deleted, falls back to saved scrollOffset
  const fallback = computeAnchorScrollOffset({
    anchor: store.get('s1'),
    getAnchorItemTop: () => null,
  });
  assert.equal(fallback, 100);
});

test('selection helpers support single, multi, range, selectAll, and next-focus after delete', () => {
  const keys = ['k1', 'k2', 'k3', 'k4'];
  assert.deepEqual([...toggleSingleSelection('k2')], ['k2']);
  assert.deepEqual([...toggleMultiSelection(new Set(['k1']), 'k3')], ['k1', 'k3']);
  assert.deepEqual([...toggleMultiSelection(new Set(['k1', 'k3']), 'k1')], ['k3']);
  assert.deepEqual([...selectRangeSelection(keys, 'k2', 'k4')], ['k2', 'k3', 'k4']);
  assert.deepEqual([...selectAllKeys(keys)], keys);
  assert.equal(nextFocusedKeyAfterDelete(keys, new Set(['k2']), 'k2'), 'k3');
  assert.equal(nextFocusedKeyAfterDelete(keys, new Set(['k4']), 'k4'), 'k3');
});

test('scale benchmark: 100 / 1,000 / 10,000 / 100,000 items flatten and overscan calculation', () => {
  const overscanMail = Math.max(1, Math.ceil(LIST_DEFAULTS.overscanPx / LIST_DEFAULTS.mailEstimateRowHeight));
  assert.equal(overscanMail, 10);

  for (const total of [100, 1_000, 10_000, 100_000]) {
    const start = performance.now();
    const page = {
      items: Array.from({ length: total }, (_, i) => ({ id: `item-${i}` })),
    };
    const flattened = flattenPages([page], getItems, getKey);
    const elapsedMs = performance.now() - start;
    assert.equal(flattened.length, total);
    assert.ok(elapsedMs < 2000, `flattenPages(${total}) took ${elapsedMs}ms`);
  }
});
