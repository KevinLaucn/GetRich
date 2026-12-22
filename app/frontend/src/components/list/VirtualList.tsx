import type { ReactNode } from 'react';
import type { Virtualizer } from '@tanstack/react-virtual';
import type { VirtualListRow } from '@/lib/list';

export interface VirtualListProps<TItem> {
  rows: readonly VirtualListRow<TItem>[];
  isVirtualized: boolean;
  virtualizer: Virtualizer<HTMLElement, Element>;
  renderItem: (item: TItem, itemIndex: number) => ReactNode;
  renderGroupHeader?: (label: string, groupIndex: number) => ReactNode;
  stickyHeaders?: boolean;
}

export function VirtualList<TItem>({
  rows,
  isVirtualized,
  virtualizer,
  renderItem,
  renderGroupHeader,
  stickyHeaders = false,
}: VirtualListProps<TItem>) {
  if (!isVirtualized) {
    return (
      <div>
        {rows.map((row) =>
          row.kind === 'header' ? (
            <div
              key={row.key}
              className={stickyHeaders ? 'sticky top-0 z-10 bg-background/95 backdrop-blur-xs' : undefined}
            >
              {renderGroupHeader ? renderGroupHeader(row.label, row.groupIndex) : row.label}
            </div>
          ) : (
            <div key={row.key}>{renderItem(row.item, row.itemIndex)}</div>
          ),
        )}
      </div>
    );
  }

  const virtualItems = virtualizer.getVirtualItems();
  const activeStickyHeader = (() => {
    if (!stickyHeaders || !virtualItems.length) return null;
    const scrollOffset = virtualizer.scrollOffset ?? 0;
    const firstVisible = virtualItems.find((item) => item.end > scrollOffset) ?? virtualItems[0];
    for (let idx = firstVisible.index; idx >= 0; idx--) {
      const candidate = rows[idx];
      if (candidate?.kind === 'header') return candidate;
    }
    return null;
  })();

  return (
    <div
      style={{
        height: `${virtualizer.getTotalSize()}px`,
        width: '100%',
        position: 'relative',
      }}
    >
      {activeStickyHeader ? (
        <div
          key={`sticky:${activeStickyHeader.key}`}
          data-virtual-list-sticky-header=""
          className="sticky top-0 z-10 bg-background/95 backdrop-blur-xs"
        >
          {renderGroupHeader
            ? renderGroupHeader(activeStickyHeader.label, activeStickyHeader.groupIndex)
            : activeStickyHeader.label}
        </div>
      ) : null}
      {virtualItems.map((virtualRow) => {
        const row = rows[virtualRow.index];
        if (!row) return null;
        if (stickyHeaders && row.kind === 'header' && activeStickyHeader?.key === row.key) {
          return null;
        }
        return (
          <div
            key={row.key}
            data-index={virtualRow.index}
            ref={virtualizer.measureElement}
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: '100%',
              transform: `translateY(${virtualRow.start - virtualizer.options.scrollMargin}px)`,
            }}
          >
            {row.kind === 'header'
              ? renderGroupHeader
                ? renderGroupHeader(row.label, row.groupIndex)
                : row.label
              : renderItem(row.item, row.itemIndex)}
          </div>
        );
      })}
    </div>
  );
}
