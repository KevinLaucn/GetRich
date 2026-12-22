import type { ComponentPropsWithoutRef, ComponentType, ReactNode } from 'react';
import { WorkspaceSplit, WorkspaceSplitSidebar, WorkspaceSplitMain } from './WorkspaceSplit';
import { WorkspaceNavigation, type WorkspaceNavigationRow } from './WorkspaceNavigation';
import { WorkspaceSearch, type WorkspaceSearchProps } from './WorkspaceField';
import { Button } from '@/components/ui/button';

const TypedButton = Button as ComponentType<
  ComponentPropsWithoutRef<'button'> & { variant?: string; size?: string }
>;

export interface WorkspaceDirectoryCountedItem<TId extends string = string>
  extends Omit<WorkspaceNavigationRow<TId>, 'compact' | 'trailing'> {
  count: ReactNode;
}

export interface WorkspaceDirectoryProps<
  TCategory extends string = string,
  TChannel extends string = string,
> {
  sidebarLabel: string;
  mainLabel: string;
  searchLabel: string;
  searchPlaceholder?: string;
  query: string;
  onQueryChange: (query: string) => void;
  searchComposition?: Pick<WorkspaceSearchProps, 'onCompositionStart' | 'onCompositionEnd'>;
  categoryLabel: string;
  categories: ReadonlyArray<WorkspaceDirectoryCountedItem<TCategory>>;
  category: TCategory;
  onCategoryChange: (category: TCategory) => void;
  channels: ReadonlyArray<WorkspaceDirectoryCountedItem<TChannel>>;
  channel: TChannel;
  onChannelChange: (channel: TChannel) => void;
  title?: ReactNode;
  resultText: ReactNode;
  filtered?: boolean;
  onClear?: () => void;
  demoNote?: ReactNode;
  sidebarAction?: ReactNode;
  channelLabel?: string;
  sidebarFooter?: ReactNode;
  showHeading?: boolean;
  children: ReactNode;
}

const paneClass = 'workspace-pane-inset workspace-split-scroll workspace-scroll-no-gutter';
const countedRows = <TId extends string>(
  rows: ReadonlyArray<WorkspaceDirectoryCountedItem<TId>>,
  compact = true,
): WorkspaceNavigationRow<TId>[] =>
  rows.map((row) => ({ ...row, compact, trailing: <small>{row.count}</small> }));

// Shared directory chrome; the business page owns the query and filter rules.
export function WorkspaceDirectory<
  TCategory extends string = string,
  TChannel extends string = string,
>({
  sidebarLabel,
  mainLabel,
  searchLabel,
  searchPlaceholder,
  query,
  onQueryChange,
  searchComposition,
  categoryLabel,
  categories,
  category,
  onCategoryChange,
  channels,
  channel,
  onChannelChange,
  title,
  resultText,
  filtered,
  onClear,
  demoNote,
  sidebarAction,
  channelLabel = '沟通渠道',
  sidebarFooter,
  showHeading = true,
  children,
}: WorkspaceDirectoryProps<TCategory, TChannel>) {
  return (
    <WorkspaceSplit sheetEdges="start end">
      <WorkspaceSplitSidebar className="workspace-split-scroll" aria-label={sidebarLabel}>
        {sidebarAction && <div className="mb-3">{sidebarAction}</div>}
        <WorkspaceSearch
          appearance="surface"
          className="shrink-0"
          aria-label={searchLabel}
          placeholder={searchPlaceholder}
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          {...searchComposition}
        />
        <p className="workspace-nav-section" data-first="">
          {categoryLabel}
        </p>
        <WorkspaceNavigation
          label={categoryLabel}
          rows={countedRows(categories)}
          current={category}
          onSelect={onCategoryChange}
        />
        <p className="workspace-nav-section">{channelLabel}</p>
        <WorkspaceNavigation
          label={`${mainLabel}${channelLabel}`}
          rows={countedRows(channels, false)}
          current={channel}
          onSelect={onChannelChange}
        />
        {sidebarFooter}
        <p className="mt-6 px-2 text-xs text-muted-foreground">{demoNote}</p>
      </WorkspaceSplitSidebar>
      <WorkspaceSplitMain aria-label={mainLabel}>
        <div className={paneClass}>
          {(showHeading || filtered) && (
            <header className="mb-3 flex flex-wrap items-center justify-between gap-2">
              {showHeading && (
                <div className="flex min-w-0 flex-col gap-1">
                  <h1 className="text-sm font-medium">{title}</h1>
                  <p className="text-xs text-muted-foreground" role="status">
                    {resultText}
                  </p>
                </div>
              )}
              {filtered && (
                <TypedButton variant="ghost" size="sm" onClick={onClear}>
                  清除筛选
                </TypedButton>
              )}
            </header>
          )}
          {!showHeading && (
            <span className="sr-only" role="status">
              {resultText}
            </span>
          )}
          {children}
        </div>
      </WorkspaceSplitMain>
    </WorkspaceSplit>
  );
}
