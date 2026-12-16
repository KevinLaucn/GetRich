import type { KeyboardEventHandler, ReactNode, RefObject } from 'react';
import type { Virtualizer } from '@tanstack/react-virtual';
import type { VirtualListRow } from '@/lib/list';
import { VirtualList } from './VirtualList';
import { ListSkeleton } from './ListSkeleton';
import { ListEmpty } from './ListEmpty';
import { ListError } from './ListError';
import { ListLoadingMore } from './ListLoadingMore';

export interface InfiniteListProps<TItem> {
  rows: readonly VirtualListRow<TItem>[];
  itemCount: number;
  isVirtualized: boolean;
  virtualizer: Virtualizer<HTMLElement, Element>;
  scrollElementRef: RefObject<HTMLDivElement | null>;
  onScroll: () => void;
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  isPending: boolean;
  isFetching: boolean;
  isFetchingNextPage: boolean;
  isError: boolean;
  hasNextPage: boolean;
  onRetry: () => void;
  onLoadMore: () => void;
  renderItem: (item: TItem, itemIndex: number) => ReactNode;
  renderGroupHeader?: (label: string, groupIndex: number) => ReactNode;
  renderSkeleton?: () => ReactNode;
  renderEmpty?: () => ReactNode;
  renderError?: () => ReactNode;
  stickyHeaders?: boolean;
  className?: string;
  header?: ReactNode;
  footer?: ReactNode;
}

export function InfiniteList<TItem>({
  rows,
  itemCount,
  isVirtualized,
  virtualizer,
  scrollElementRef,
  onScroll,
  onKeyDown,
  isPending,
  isFetching,
  isFetchingNextPage,
  isError,
  hasNextPage,
  onRetry,
  onLoadMore,
  renderItem,
  renderGroupHeader,
  renderSkeleton,
  renderEmpty,
  renderError,
  stickyHeaders,
  className,
  header,
  footer,
}: InfiniteListProps<TItem>) {
  return (
    <div
      ref={scrollElementRef}
      onScroll={onScroll}
      onKeyDown={onKeyDown}
      tabIndex={onKeyDown ? 0 : undefined}
      className={className ?? 'h-full overflow-y-auto'}
    >
      {header}
      {isFetching && itemCount > 0 && !isFetchingNextPage ? (
        <div className="sr-only" aria-live="polite">
          正在后台刷新
        </div>
      ) : null}
      {isPending && itemCount === 0 ? (
        renderSkeleton ? (
          renderSkeleton()
        ) : (
          <ListSkeleton />
        )
      ) : isError && itemCount === 0 ? (
        renderError ? (
          renderError()
        ) : (
          <ListError onRetry={onRetry} />
        )
      ) : itemCount === 0 ? (
        renderEmpty ? (
          renderEmpty()
        ) : (
          <ListEmpty />
        )
      ) : (
        <>
          <VirtualList
            rows={rows}
            isVirtualized={isVirtualized}
            virtualizer={virtualizer}
            renderItem={renderItem}
            renderGroupHeader={renderGroupHeader}
            stickyHeaders={stickyHeaders}
          />
          <ListLoadingMore
            hasNextPage={hasNextPage}
            isFetchingNextPage={isFetchingNextPage}
            isError={isError && itemCount > 0}
            onLoadMore={onLoadMore}
          />
        </>
      )}
      {footer}
    </div>
  );
}
