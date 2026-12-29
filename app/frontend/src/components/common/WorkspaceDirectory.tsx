import { useWorkspaceWidth } from '@/hooks/useWorkspaceWidth';
import {
  useCallback,
  useLayoutEffect,
  useState,
  type ComponentPropsWithoutRef,
  type ComponentType,
  type ReactNode,
} from 'react';
import {
  WorkspaceSplit,
  WorkspaceSplitSidebar,
  WorkspaceSplitMain,
  WorkspaceSidebarToggleButton,
  useWorkspaceSidebarCollapsed,
} from './WorkspaceSplit';
import {
  WorkspaceNavigation,
  WorkspaceNavigationCount,
  type WorkspaceNavigationRow,
} from './WorkspaceNavigation';
import { WorkspaceSearch, type WorkspaceSearchProps } from './WorkspaceField';
import { Button } from '@/components/ui/button';

const TypedButton = Button as ComponentType<
  ComponentPropsWithoutRef<'button'> & { variant?: string; size?: string }
>;

export interface WorkspaceDirectoryCountedItem<TId extends string = string> extends Omit<
  WorkspaceNavigationRow<TId>,
  'compact' | 'trailing'
> {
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
  title: ReactNode;
  resultText: ReactNode;
  filtered?: boolean;
  onClear?: () => void;
  demoNote?: ReactNode;
  sidebarAction?: ReactNode;
  channelLabel?: string;
  sidebarFooter?: ReactNode;
  collapseBelow?: number;
  shortcuts?: {
    label: string;
    rows: ReadonlyArray<WorkspaceDirectoryCountedItem>;
    active: string;
    onSelect: (value: string) => void;
  };
  headerAction?: ReactNode;
  children: ReactNode | ((search: ReactNode, toolbarHost: HTMLDivElement | null) => ReactNode);
}

const paneClass = 'workspace-pane-inset workspace-split-scroll workspace-scroll-no-gutter';
const countedRows = <TId extends string>(
  rows: ReadonlyArray<WorkspaceDirectoryCountedItem<TId>>,
  compact = true,
): WorkspaceNavigationRow<TId>[] =>
  rows.map((row) => ({
    ...row,
    compact,
    trailing: <WorkspaceNavigationCount>{row.count}</WorkspaceNavigationCount>,
  }));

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
  collapseBelow,
  shortcuts,
  headerAction,
  children,
}: WorkspaceDirectoryProps<TCategory, TChannel>) {
  const [desktopCollapsed, setDesktopCollapsed] = useWorkspaceSidebarCollapsed(
    `getrich.directory.sidebar.collapsed:${sidebarLabel}`,
  );
  // Compact navigation is transient. Resizing must not change the saved desktop preference.
  const [pane, setPane] = useState<'sidebar' | 'main' | null>(null);
  const onCompactChange = useCallback((next: boolean) => {
    setPane(next ? 'main' : null);
  }, []);
  const compact = pane !== null;
  const { ref: frame, width } = useWorkspaceWidth(Boolean(collapseBelow));
  const constrained = Boolean(collapseBelow && width < collapseBelow);
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => setExpanded(false), [constrained, compact]);
  const sidebarCollapsed = compact ? pane === 'main' : constrained ? !expanded : desktopCollapsed;
  function finishSelection() {
    if (compact) setPane('main');
    if (constrained) setExpanded(false);
  }
  const toggleSidebar = () => {
    if (compact) setPane(sidebarCollapsed ? 'sidebar' : 'main');
    else if (constrained) setExpanded(!expanded);
    else setDesktopCollapsed(!desktopCollapsed);
  };
  const [toolbarHost, setToolbarHost] = useState<HTMLDivElement | null>(null);
  const searchInContent = typeof children === 'function';
  const search = (
    <WorkspaceSearch
      appearance="surface"
      className={searchInContent ? 'min-w-0 flex-1 @2xl/workspace-pane:max-w-xs' : 'shrink-0'}
      aria-label={searchLabel}
      placeholder={searchPlaceholder}
      value={query}
      onChange={(event) => onQueryChange(event.target.value)}
      {...searchComposition}
    />
  );
  return (
    <WorkspaceSplit
      ref={frame}
      sheetEdges="start end"
      narrow="switch"
      activePane={pane ?? 'main'}
      onCompactChange={onCompactChange}
    >
      {(compact || !sidebarCollapsed) && (
        <WorkspaceSplitSidebar className="workspace-split-scroll" aria-label={sidebarLabel}>
          <header
            className="workspace-split-toolbar workspace-pane-header workspace-sidebar-header"
            data-compact-navigation=""
          >
            <h2 className="text-sm font-semibold">{mainLabel}</h2>
            <WorkspaceSidebarToggleButton collapsed={false} onToggle={toggleSidebar} />
          </header>
          {sidebarAction && <div className="mb-3">{sidebarAction}</div>}
          {!searchInContent && search}
          <p className="workspace-nav-section" data-first="">
            {categoryLabel}
          </p>
          <WorkspaceNavigation
            label={categoryLabel}
            rows={countedRows(categories, true)}
            current={category}
            onSelect={(next) => {
              onCategoryChange(next);
              finishSelection();
            }}
          />
          {shortcuts && (
            <>
              <p className="workspace-nav-section">{shortcuts.label}</p>
              <WorkspaceNavigation
                label={shortcuts.label}
                current={shortcuts.active}
                rows={countedRows(shortcuts.rows)}
                onSelect={(value) => {
                  shortcuts.onSelect(value);
                  finishSelection();
                }}
              />
            </>
          )}
          <p className="workspace-nav-section">{channelLabel}</p>
          <WorkspaceNavigation
            label={`${mainLabel}${channelLabel}`}
            rows={countedRows(channels, false)}
            current={channel}
            onSelect={(next) => {
              onChannelChange(next);
              finishSelection();
            }}
          />
          {sidebarFooter}
          {demoNote && <p className="mt-6 px-2 text-xs text-muted-foreground">{demoNote}</p>}
        </WorkspaceSplitSidebar>
      )}
      <WorkspaceSplitMain aria-label={mainLabel}>
        <header className="workspace-split-toolbar workspace-pane-header">
          <div className="flex min-w-0 items-center gap-1.5">
            {sidebarCollapsed && (
              <WorkspaceSidebarToggleButton collapsed onToggle={toggleSidebar} />
            )}
            <h1 className="shrink-0 text-sm font-semibold">{title}</h1>
            <span className="truncate text-xs text-muted-foreground" role="status">
              {resultText}
            </span>
          </div>
          {searchInContent && constrained && sidebarCollapsed && width >= 720 && (
            <div ref={setToolbarHost} className="min-w-0 flex-1 empty:hidden" />
          )}
          {(filtered || headerAction) && (
            <div className="flex shrink-0 items-center gap-1.5">
              {filtered && (
                <TypedButton variant="ghost" size="xs" onClick={onClear}>
                  清除筛选
                </TypedButton>
              )}
              {headerAction}
            </div>
          )}
        </header>
        <div
          className={
            searchInContent
              ? 'workspace-pane-inset flex min-h-0 min-w-0 flex-1 flex-col'
              : paneClass
          }
        >
          {searchInContent ? children(search, toolbarHost) : children}
        </div>
      </WorkspaceSplitMain>
    </WorkspaceSplit>
  );
}
