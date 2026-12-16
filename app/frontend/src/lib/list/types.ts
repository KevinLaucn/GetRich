export const LIST_DEFAULTS = {
  pageSize: 50,
  mailPageSize: 100,
  prefetchDistancePx: 600,
  overscanPx: 500,
  estimateRowHeight: 56,
  mailEstimateRowHeight: 52,
  staleTimeMs: 60_000,
  gcTimeMs: 30 * 60_000,
  autoFillMaxPages: 3,
  virtualizeThreshold: 30,
  scrollCacheLimit: 100,
} as const;

export interface CursorPage<TItem, TCursor = string> {
  items: TItem[];
  nextCursor: TCursor | null;
  hasMore?: boolean;
}

export interface ListGroup<TItem> {
  key: string;
  label: string;
  items: TItem[];
}

export type VirtualListRow<TItem> =
  | {
      kind: 'header';
      key: string;
      label: string;
      groupIndex: number;
    }
  | {
      kind: 'item';
      key: string;
      item: TItem;
      itemIndex: number;
      groupIndex: number;
    };

export interface ScrollAnchor {
  scrollOffset: number;
  anchorKey: string | null;
  anchorOffsetPx: number;
  focusedKey: string | null;
  selectedKeys?: string[];
}
