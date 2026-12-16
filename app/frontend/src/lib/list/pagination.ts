import { LIST_DEFAULTS } from './types.ts';

export function flattenPages<TPage, TItem>(
  pages: readonly TPage[] | undefined,
  getItems: (page: TPage) => readonly TItem[],
  getItemKey: (item: TItem) => string,
): TItem[] {
  if (!pages?.length) return [];
  const deduped = new Map<string, TItem>();
  for (const page of pages) {
    for (const item of getItems(page)) {
      deduped.set(getItemKey(item), item);
    }
  }
  return [...deduped.values()];
}

export function resolveSafeNextCursor<TCursor>(
  seenCursors: Set<string>,
  rawNextCursor: TCursor | null | undefined,
  hasMore?: boolean,
): TCursor | undefined {
  if (hasMore === false || rawNextCursor == null) return undefined;
  const serialized = String(rawNextCursor);
  if (!serialized || seenCursors.has(serialized)) {
    return undefined;
  }
  seenCursors.add(serialized);
  return rawNextCursor;
}

export function shouldAutoPrefetch({
  scrollHeight,
  scrollTop,
  clientHeight,
  thresholdPx = LIST_DEFAULTS.prefetchDistancePx,
  hasNextPage,
  isFetchingNextPage,
  hasError,
}: {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
  thresholdPx?: number;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  hasError: boolean;
}): boolean {
  if (!hasNextPage || isFetchingNextPage || hasError || clientHeight <= 0) {
    return false;
  }
  const distanceToBottom = scrollHeight - (scrollTop + clientHeight);
  return distanceToBottom <= thresholdPx;
}

export function shouldAutoFillContainer({
  scrollHeight,
  clientHeight,
  hasNextPage,
  isFetchingNextPage,
  autoFilledPages,
  maxAutoFillPages = LIST_DEFAULTS.autoFillMaxPages,
  hasError,
}: {
  scrollHeight: number;
  clientHeight: number;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  autoFilledPages: number;
  maxAutoFillPages?: number;
  hasError: boolean;
}): boolean {
  if (
    !hasNextPage ||
    isFetchingNextPage ||
    hasError ||
    clientHeight <= 0 ||
    autoFilledPages >= maxAutoFillPages
  ) {
    return false;
  }
  return scrollHeight <= clientHeight + 24;
}
