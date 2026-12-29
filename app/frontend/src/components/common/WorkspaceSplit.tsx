import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ComponentType,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from 'react';
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { cn } from 'cn';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { Button } from '@/components/ui/button';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable';
import { workspaceSplitMinWidth } from './workspace-layout';
import './workspace-split.css';

const TypedResizablePanelGroup = ResizablePanelGroup as ComponentType<{
  orientation?: 'horizontal' | 'vertical';
  disabled?: boolean;
  elementRef?: Ref<HTMLDivElement>;
  className?: string;
  'data-narrow'?: string;
  'data-pane'?: string;
  onLayoutChanged?: (layout: Record<string, number>, meta: { isUserInteraction: boolean }) => void;
  children?: ReactNode;
}>;
const TypedResizablePanel = ResizablePanel as ComponentType<{
  'data-split-pane'?: string;
  groupResizeBehavior?: string;
  style?: CSSProperties;
  minSize?: string | number;
  maxSize?: string | number;
  defaultSize?: string | number;
  children?: ReactNode;
}>;
const TypedResizableHandle = ResizableHandle as ComponentType<{
  className?: string;
  'aria-label'?: string;
}>;

const sidebarDefaultWidth = 256;
const sidebarMinWidth = 224;
const sidebarMaxWidth = 360;
const sidebarWidthPreferenceKey = 'getrich.workspace.sidebar.width';
const clampSidebarWidth = (width: number) => Math.min(sidebarMaxWidth, Math.max(sidebarMinWidth, Math.round(width)));

function readSidebarWidth() {
  try {
    const raw = globalThis.localStorage?.getItem(sidebarWidthPreferenceKey) ?? globalThis.localStorage?.getItem(`${sidebarWidthPreferenceKey}:mail`);
    if (raw !== null && raw !== undefined) {
      const width = JSON.parse(raw);
      if (typeof width === 'number' && Number.isFinite(width)) return clampSidebarWidth(width);
    }
  } catch { /* unavailable or invalid device preferences */ }
  return sidebarDefaultWidth;
}
const mainMinSize = '21rem';
const paneStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  minWidth: 0,
  minHeight: 0,
  overflow: 'hidden',
};

export interface WorkspaceSplitProps {
  className?: string;
  narrow?: 'stack' | 'switch';
  activePane?: 'sidebar' | 'main';
  sheetEdges?: string;
  ref?: Ref<HTMLDivElement>;
  leading?: ReactNode;
  leadingLabel?: string;
  onCompactChange?: (compact: boolean) => void;
  children: ReactNode;
}

/**
 * Two panels inside the existing AppShell content area. The caller owns
 * selection and business state; narrow layouts either stack or switch panes.
 */
export function WorkspaceSplit({
  className,
  narrow = 'stack',
  activePane = 'sidebar',
  sheetEdges,
  ref,
  leading,
  leadingLabel,
  onCompactChange,
  children,
}: WorkspaceSplitProps) {
  const container = useRef<HTMLDivElement | null>(null);
  const group = useRef<HTMLDivElement | null>(null);
  const [compact, setCompact] = useState(false);
  const onLayoutChanged = useCallback((_layout: Record<string, number>, meta: { isUserInteraction: boolean }) => {
    // Only explicit drag/keyboard changes count. A narrow viewport or a panel
    // temporarily constrained by its neighbor must not overwrite the preference.
    if (!meta.isUserInteraction || !group.current || compact) return;
    const width = group.current.querySelector('[data-split-pane="sidebar"]')?.getBoundingClientRect().width;
    if (width === undefined || !Number.isFinite(width) || width < sidebarMinWidth - 1 || width > sidebarMaxWidth + 1) return;
    try { globalThis.localStorage?.setItem(sidebarWidthPreferenceKey, JSON.stringify(clampSidebarWidth(width))); } catch { /* UI still works without storage */ }
  }, [compact]);
  const setGroupElement = useCallback(
    (element: HTMLDivElement | null) => {
      group.current = element;
      if (typeof ref === 'function') ref(element);
      else if (ref) ref.current = element;
    },
    [ref],
  );
  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    let lastCompact: boolean | undefined;
    const measure = () => {
      const next = element.clientWidth < workspaceSplitMinWidth();
      if (next === lastCompact) return;
      lastCompact = next;
      setCompact(next);
      onCompactChange?.(next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [onCompactChange]);

  const panels = (
    <TypedResizablePanelGroup
      orientation="horizontal"
      disabled={compact}
      elementRef={setGroupElement}
      className={cn('workspace-split-grid', className)}
      data-narrow={narrow}
      data-pane={activePane}
      onLayoutChanged={onLayoutChanged}
    >
      {children}
    </TypedResizablePanelGroup>
  );

  return (
    <div className="workspace-split" data-compact={compact || undefined} data-sheet-edges={sheetEdges} ref={container}>
      {leading ? (
        <div className="workspace-split-frame">
          <aside
            className="workspace-split-leading workspace-split-scroll"
            aria-label={leadingLabel}
          >
            {leading}
          </aside>
          {panels}
        </div>
      ) : (
        panels
      )}
    </div>
  );
}

export type WorkspaceSplitSidebarProps = ComponentPropsWithoutRef<'aside'>;

export function WorkspaceSplitSidebar({
  className,
  children,
  ...props
}: WorkspaceSplitSidebarProps) {
  const [preferredWidth] = useState(readSidebarWidth);
  return (
    <>
      <TypedResizablePanel
        data-split-pane="sidebar"
        groupResizeBehavior="preserve-pixel-size"
        style={paneStyle}
        minSize={`${sidebarMinWidth}px`}
        defaultSize={`${preferredWidth}px`}
        maxSize={`${sidebarMaxWidth}px`}
      >
        <aside
          className={cn(
            'workspace-split-sidebar workspace-pane-inset workspace-scroll-no-gutter',
            className,
          )}
          {...props}
        >
          {children}
        </aside>
      </TypedResizablePanel>
      <TypedResizableHandle className="workspace-split-handle" aria-label="调整侧栏宽度" />
    </>
  );
}

export type WorkspaceSplitMainProps = ComponentPropsWithoutRef<'section'> & {
  ref?: React.Ref<HTMLElement>;
};

export function WorkspaceSplitMain({ className, children, ref, ...props }: WorkspaceSplitMainProps) {
  return (
    <TypedResizablePanel data-split-pane="main" minSize={mainMinSize} style={paneStyle}>
      <section ref={ref} className={cn('workspace-split-main', className)} {...props}>
        {children}
      </section>
    </TypedResizablePanel>
  );
}

export interface WorkspaceListHeaderProps extends Pick<ComponentPropsWithoutRef<'header'>, 'aria-hidden'> {
  children: ReactNode;
  heading?: 'h1' | 'h2';
  actions?: ReactNode;
  className?: string;
}

/** Compact title for a record list or group; complex detail toolbars remain separate. */
export function WorkspaceListHeader({
  children,
  heading: Heading = 'h2',
  actions,
  className,
  'aria-hidden': ariaHidden,
}: WorkspaceListHeaderProps) {
  return (
    <header className={cn('workspace-list-header', className)} data-slot="workspace-list-header" aria-hidden={ariaHidden}>
      <Heading className="workspace-list-title">{children}</Heading>
      {actions && <div className="workspace-list-actions">{actions}</div>}
    </header>
  );
}

export function useWorkspaceSidebarCollapsed(storageKey: string) {
  const [compact, setCompact] = useState(false);
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return globalThis.localStorage?.getItem(storageKey) === '1';
    } catch {
      return false;
    }
  });
  const toggleCollapsed = useCallback(
    (next: boolean) => {
      setCollapsed(next);
      try {
        if (next) globalThis.localStorage?.setItem(storageKey, '1');
        else globalThis.localStorage?.removeItem(storageKey);
      } catch {
        /* UI still works without storage */
      }
    },
    [storageKey],
  );
  // List/detail routes own their compact navigation. A collapsed desktop
  // sidebar must not remove the folder or filter list on the return trip.
  return [!compact && collapsed, toggleCollapsed, setCompact] as const;
}

export function WorkspaceSidebarToggleButton({
  collapsed,
  onToggle,
}: {
  collapsed: boolean;
  onToggle: () => void;
}) {
  const label = collapsed ? '展开侧栏' : '收起侧栏';
  return (
    <ActionTooltip
      side="bottom"
      label={label}
      trigger={
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="text-(--shell-ink-soft) hover:text-(--shell-ink) aria-expanded:bg-transparent aria-expanded:text-(--shell-ink-soft) hover:aria-expanded:bg-muted hover:aria-expanded:text-(--shell-ink)"
          aria-label={label}
          aria-expanded={!collapsed}
          onClick={onToggle}
        >
          {collapsed ? (
            <PanelLeftOpen className="size-4.5" aria-hidden="true" />
          ) : (
            <PanelLeftClose className="size-4.5" aria-hidden="true" />
          )}
        </Button>
      }
    />
  );
}
