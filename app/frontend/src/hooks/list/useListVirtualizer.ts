import { useCallback, useMemo, type RefObject } from 'react';
import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual';
import { LIST_DEFAULTS, type VirtualListRow } from '@/lib/list';

export interface UseListVirtualizerOptions<TItem> {
  rows: readonly VirtualListRow<TItem>[];
  scrollElementRef: RefObject<HTMLElement | null>;
  estimateRowHeight?: number;
  estimateHeaderHeight?: number;
  overscanPx?: number;
  focusedKey?: string | null;
  enabled?: boolean;
  scrollMargin?: number;
  anchorTo?: 'start' | 'end';
}

export function useListVirtualizer<TItem>({
  rows,
  scrollElementRef,
  estimateRowHeight = LIST_DEFAULTS.estimateRowHeight,
  estimateHeaderHeight = 32,
  overscanPx = LIST_DEFAULTS.overscanPx,
  focusedKey = null,
  enabled = true,
  scrollMargin = 0,
  anchorTo = 'start',
}: UseListVirtualizerOptions<TItem>) {
  const safeRowHeight = Math.max(16, estimateRowHeight);
  const overscan = Math.max(1, Math.ceil(overscanPx / safeRowHeight));

  const keyToIndex = useMemo(() => {
    const map = new Map<string, number>();
    rows.forEach((row, index) => {
      map.set(row.key, index);
    });
    return map;
  }, [rows]);

  const focusedIndex = focusedKey ? (keyToIndex.get(focusedKey) ?? -1) : -1;

  const rangeExtractor = useCallback(
    (range: Range) => {
      const next = defaultRangeExtractor(range);
      if (focusedIndex >= 0 && focusedIndex < rows.length && !next.includes(focusedIndex)) {
        next.push(focusedIndex);
        next.sort((a, b) => a - b);
      }
      return next;
    },
    [focusedIndex, rows.length],
  );

  const virtualizer = useVirtualizer({
    count: enabled ? rows.length : 0,
    getScrollElement: () => scrollElementRef.current,
    estimateSize: (index) =>
      rows[index]?.kind === 'header' ? estimateHeaderHeight : safeRowHeight,
    getItemKey: (index) => rows[index]?.key ?? String(index),
    overscan,
    rangeExtractor,
    scrollMargin,
    anchorTo,
  });

  const scrollToKey = useCallback(
    (key: string, align: 'auto' | 'center' | 'start' | 'end' = 'auto') => {
      const index = keyToIndex.get(key);
      if (index === undefined) return;
      virtualizer.scrollToIndex(index, { align });
    },
    [keyToIndex, virtualizer],
  );

  return {
    virtualizer,
    overscan,
    keyToIndex,
    scrollToKey,
  };
}
