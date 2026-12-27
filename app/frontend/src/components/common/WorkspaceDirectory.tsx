import type { ComponentPropsWithoutRef, ComponentType, ReactNode } from 'react';
import {
  WorkspaceSplit,
  WorkspaceSplitSidebar,
  WorkspaceSplitMain,
  WorkspaceSidebarToggleButton,
  useWorkspaceSidebarCollapsed,
} from './WorkspaceSplit';
import { WorkspaceNavigation, WorkspaceNavigationCount, type WorkspaceNavigationRow } from './WorkspaceNavigation';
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
  rows.map((row) => ({ ...row, compact, trailing: <WorkspaceNavigationCount>{row.count}</WorkspaceNavigationCount> }));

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
  const [sidebarCollapsed, setSidebarCollapsed] = useWorkspaceSidebarCollapsed(
    `getrich.directory.sidebar.collapsed:${sidebarLabel}`,
  );
  return (
    <WorkspaceSplit sheetEdges="start end">
      {!sidebarCollapsed && (
        <WorkspaceSplitSidebar className="workspace-split-scroll" aria-label={sidebarLabel}>
          <header className="workspace-split-toolbar workspace-pane-header workspace-sidebar-header">
            <h2 className="text-sm font-semibold">{mainLabel}</h2>
            <WorkspaceSidebarToggleButton
              collapsed={false}
              onToggle={() => setSidebarCollapsed(true)}
            />
          </header>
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
            rows={countedRows(categories, true)}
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
      )}
      <WorkspaceSplitMain aria-label={mainLabel}>
        <header className="workspace-split-toolbar workspace-pane-header">
          <div className="flex min-w-0 items-center gap-1.5">
            {sidebarCollapsed && (
              <WorkspaceSidebarToggleButton
                collapsed
                onToggle={() => setSidebarCollapsed(false)}
              />
            )}
            {showHeading && (
              <div className="flex min-w-0 items-baseline gap-2">
                <h1 className="truncate text-sm font-semibold">{title}</h1>
                <span className="truncate text-xs text-muted-foreground" role="status">
                  {resultText}
                </span>
              </div>
            )}
          </div>
          {filtered && (
            <TypedButton variant="ghost" size="xs" onClick={onClear}>
              清除筛选
            </TypedButton>
          )}
        </header>
        <div className={paneClass}>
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
