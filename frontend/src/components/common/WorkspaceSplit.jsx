import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { cn } from 'cn';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable';
import './workspace-split.css';

const sidebarMinSize = '16rem';
const sidebarSize = { minSize: sidebarMinSize, maxSize: '26rem' };
const sidebarDefaults = { min: sidebarSize.minSize, standard: '17.5rem', max: sidebarSize.maxSize };
const mainMinSize = '21rem';
const paneStyle = {
  display: 'flex',
  flexDirection: 'column',
  minWidth: 0,
  minHeight: 0,
  overflow: 'hidden',
};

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
}) {
  const container = useRef(null);
  const group = useRef(null);
  const [compact, setCompact] = useState(false);
  const setGroupElement = useCallback(
    (element) => {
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
    const observer = new ResizeObserver(measure);
    observer.observe(container.current);
    return () => observer.disconnect();
  }, []);

  const panels = (
    <ResizablePanelGroup
      orientation="horizontal"
      disabled={compact}
      elementRef={setGroupElement}
      className={cn('workspace-split-grid', className)}
      data-narrow={narrow}
      data-pane={activePane}
    >
      {children}
    </ResizablePanelGroup>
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

export function WorkspaceSplitSidebar({
  className,
  children,
  defaultWidth = 'standard',
  ...props
}) {
  const initialWidth = sidebarDefaults[defaultWidth] ?? defaultWidth;
  return (
    <>
      <ResizablePanel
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
      </ResizablePanel>
      <ResizableHandle className="workspace-split-handle" aria-label="调整侧栏宽度" />
    </>
  );
}

export function WorkspaceSplitMain({ className, children, ...props }) {
  return (
    <ResizablePanel data-split-pane="main" minSize={mainMinSize} style={paneStyle}>
      <section className={cn('workspace-split-main', className)} {...props}>
        {children}
      </section>
    </ResizablePanel>
  );
}
