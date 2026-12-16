import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  LIST_DEFAULTS,
  shouldAutoFillContainer,
  shouldAutoPrefetch,
  type ListGroup,
  type VirtualListRow,
} from '@/lib/list';
import { useInfiniteList, type UseInfiniteListOptions } from './useInfiniteList';
import { useListVirtualizer } from './useListVirtualizer';
import { useListScrollRestoration } from './useListScrollRestoration';
import { useListSelection } from './useListSelection';
import { useListKeyboard } from './useListKeyboard';

export interface UseListControllerOptions<TPage, TItem, TCursor = string | null>
  extends UseInfiniteListOptions<TPage, TItem, TCursor> {
  scopeKey: string;
  groupBy?: (items: readonly TItem[]) => readonly ListGroup<TItem>[];
  estimateRowHeight?: number;
  estimateHeaderHeight?: number;
  overscanPx?: number;
  prefetchDistancePx?: number;
  autoFillMaxPages?: number;
  virtualizeThreshold?: number;
  virtualize?: boolean;
  enableKeyboard?: boolean;
  onOpenItem?: (key: string) => void;
}

export function useListController<TPage, TItem, TCursor = string | null>(
  options: UseListControllerOptions<TPage, TItem, TCursor>,
) {
  const {
    scopeKey,
    groupBy,
    estimateRowHeight = LIST_DEFAULTS.estimateRowHeight,
    estimateHeaderHeight = 32,
    overscanPx = LIST_DEFAULTS.overscanPx,
    prefetchDistancePx = LIST_DEFAULTS.prefetchDistancePx,
    autoFillMaxPages = LIST_DEFAULTS.autoFillMaxPages,
    virtualizeThreshold = LIST_DEFAULTS.virtualizeThreshold,
    virtualize = true,
    enableKeyboard = false,
    onOpenItem,
    getItemKey,
  } = options;

  const list = useInfiniteList(options);
  const scrollElementRef = useRef<HTMLDivElement | null>(null);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const autoFilledRef = useRef(0);

  useEffect(() => {
    autoFilledRef.current = 0;
  }, [scopeKey]);

  const rows = useMemo<VirtualListRow<TItem>[]>(() => {
    if (!groupBy) {
      return list.items.map((item, itemIndex) => ({
        kind: 'item',
        key: getItemKey(item),
        item,
        itemIndex,
        groupIndex: 0,
      }));
    }
    const result: VirtualListRow<TItem>[] = [];
    let itemIndex = 0;
    const groups = groupBy(list.items);
    groups.forEach((group, groupIndex) => {
      result.push({
        kind: 'header',
        key: `header:${group.key}`,
        label: group.label,
        groupIndex,
      });
      for (const item of group.items) {
        result.push({
          kind: 'item',
          key: getItemKey(item),
          item,
          itemIndex,
          groupIndex,
        });
        itemIndex += 1;
      }
    });
    return result;
  }, [getItemKey, groupBy, list.items]);

  const orderedKeys = useMemo(
    () => list.items.map((item) => getItemKey(item)),
    [getItemKey, list.items],
  );

  const isVirtualized = virtualize && rows.length >= virtualizeThreshold;
  const { virtualizer, keyToIndex, scrollToKey } = useListVirtualizer({
    rows,
    scrollElementRef,
    estimateRowHeight,
    estimateHeaderHeight,
    overscanPx,
    focusedKey,
    enabled: isVirtualized,
  });

  const getAnchorItemTop = useCallback(
    (anchorKey: string) => {
      const index = keyToIndex.get(anchorKey);
      if (index === undefined) return null;
      const offset = virtualizer.getOffsetForIndex(index, 'start');
      return offset ? offset[0] : null;
    },
    [keyToIndex, virtualizer],
  );

  const findVisibleAnchor = useCallback(
    (scrollTop: number) => {
      if (!isVirtualized) return null;
      const items = virtualizer.getVirtualItems();
      const firstVisible = items.find(
        (v) => v.end > scrollTop && rows[v.index]?.kind === 'item',
      );
      if (!firstVisible) return null;
      const row = rows[firstVisible.index];
      if (!row || row.kind !== 'item') return null;
      return { key: row.key, offsetPx: firstVisible.start - scrollTop };
    },
    [isVirtualized, rows, virtualizer],
  );

  const { save: saveScroll } = useListScrollRestoration({
    scopeKey,
    scrollElementRef,
    ready: !list.isPending,
    getAnchorItemTop,
    findVisibleAnchor,
    focusedKey,
    onRestoreFocus: setFocusedKey,
  });

  const maybePrefetch = useCallback(() => {
    const el = scrollElementRef.current;
    if (!el) return;
    if (
      shouldAutoPrefetch({
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        clientHeight: el.clientHeight,
        thresholdPx: prefetchDistancePx,
        hasNextPage: list.hasNextPage,
        isFetchingNextPage: list.isFetchingNextPage,
        hasError: list.isError,
      })
    ) {
      void list.fetchNextPage();
    }
  }, [list, prefetchDistancePx]);

  useEffect(() => {
    const el = scrollElementRef.current;
    if (!el || list.isPending) return;
    if (
      shouldAutoFillContainer({
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        hasNextPage: list.hasNextPage,
        isFetchingNextPage: list.isFetchingNextPage,
        autoFilledPages: autoFilledRef.current,
        maxAutoFillPages: autoFillMaxPages,
        hasError: list.isError,
      })
    ) {
      autoFilledRef.current += 1;
      void list.fetchNextPage();
    }
  }, [autoFillMaxPages, list, rows.length]);

  const onScroll = useCallback(() => {
    saveScroll();
    maybePrefetch();
  }, [maybePrefetch, saveScroll]);

  const selection = useListSelection(orderedKeys);
  const keyboard = useListKeyboard({
    orderedKeys,
    focusedKey,
    onFocusChange: setFocusedKey,
    onOpen: onOpenItem,
    onScrollToKey: scrollToKey,
    enabled: enableKeyboard,
  });

  return {
    ...list,
    rows,
    orderedKeys,
    isVirtualized,
    scrollElementRef,
    virtualizer,
    scrollToKey,
    onScroll,
    focusedKey,
    setFocusedKey,
    selection,
    keyboard,
  };
}
