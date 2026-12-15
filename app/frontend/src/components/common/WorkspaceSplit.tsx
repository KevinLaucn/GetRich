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
import { cn } from 'cn';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable';
import './workspace-split.css';

const TypedResizablePanelGroup = ResizablePanelGroup as ComponentType<{
  orientation?: 'horizontal' | 'vertical';
  disabled?: boolean;
  elementRef?: Ref<HTMLDivElement>;
  className?: string;
  'data-narrow'?: string;
  'data-pane'?: string;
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

const sidebarMinSize = '16rem';
const sidebarSize = { minSize: sidebarMinSize, maxSize: '26rem' };
const sidebarDefaults = { min: sidebarSize.minSize, standard: '17.5rem', max: sidebarSize.maxSize };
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
  narrow?: 'stack' | 'switch' | string;
  activePane?: 'sidebar' | 'main' | string;
  sheetEdges?: string;
  ref?: Ref<HTMLDivElement>;
  leading?: ReactNode;
  leadingLabel?: string;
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
  children,
}: WorkspaceSplitProps) {
  const container = useRef<HTMLDivElement | null>(null);
  const group = useRef<HTMLDivElement | null>(null);
  const [compact, setCompact] = useState(false);
  const setGroupElement = useCallback(
    (element: HTMLDivElement | null) => {
      group.current = element;
      if (typeof ref === 'function') ref(element);
      else if (ref) ref.current = element;
    },
    [ref],
  );
  useLayoutEffect(() => {
    const measure = () => {
      if (group.current) {
        setCompact(
          getComputedStyle(group.current).getPropertyValue('--split-compact').trim() === '1',
        );
      }
    };
    measure();
    if (!container.current) return;
    const observer = new ResizeObserver(measure);
    observer.observe(container.current);
    return () => observer.disconnect();
  }, []);

  const panels = (
    <TypedResizablePanelGroup
      orientation="horizontal"
      disabled={compact}
      elementRef={setGroupElement}
      className={cn('workspace-split-grid', className)}
      data-narrow={narrow}
      data-pane={activePane}
    >
      {children}
    </TypedResizablePanelGroup>
  );

  return (
    <div className="workspace-split" data-sheet-edges={sheetEdges} ref={container}>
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

export interface WorkspaceSplitSidebarProps extends ComponentPropsWithoutRef<'aside'> {
  defaultWidth?: keyof typeof sidebarDefaults | (string & {});
}

export function WorkspaceSplitSidebar({
  className,
  children,
  defaultWidth = 'standard',
  ...props
}: WorkspaceSplitSidebarProps) {
  const initialWidth =
    defaultWidth in sidebarDefaults
      ? sidebarDefaults[defaultWidth as keyof typeof sidebarDefaults]
      : defaultWidth;
  return (
    <>
      <TypedResizablePanel
        data-split-pane="sidebar"
        groupResizeBehavior="preserve-pixel-size"
        style={paneStyle}
        {...sidebarSize}
        defaultSize={initialWidth}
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
