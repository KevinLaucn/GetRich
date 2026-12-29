import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { cn } from 'cn';
import { ContextPanelHeader, PanelActionTarget } from './ContextPanelHeader';
import { useContextPanel } from './ContextPanelProvider';
import { ContextPanelResizeHandle } from './ContextPanelResizeHandle';
import { MAX_CONTEXT_PANEL_WIDTH, type ContextToolDefinition } from './types';
import { workspaceSplitMinWidth } from '../workspace-layout';

const PANEL_TRANSITION_FALLBACK_MS = 320;

export function ContextPanelContent({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pt-3 pb-4 text-(--shell-ink)">
      {children}
    </div>
  );
}

/**
 * 非模态右侧上下文面板：
 * - 作为工作区 Flex 布局的普通子容器，位于中央业务工作区与右侧固定工具栏之间；
 * - 无遮罩、无 Backdrop Blur、无 Focus Trap、无 Portal、不锁定主工作区交互与滚动；
 * - 顶部与底部高度严格跟随工作区与右侧固定工具栏对齐。
 */
export function ContextPanel() {
  const { tools, open, width, activeTool, dragging, setWidth, setDragging, setOpen } =
    useContextPanel();
  const asideRef = useRef<HTMLElement | null>(null);
  const [space, setSpace] = useState({ available: 0, dockedLimit: 0 });
  const [actionTarget, setActionTarget] = useState<HTMLDivElement | null>(null);
  const [retainedTool, setRetainedTool] = useState<ContextToolDefinition | null>(null);

  useEffect(() => {
    if (open && activeTool) {
      setRetainedTool(activeTool);
      return;
    }
    const timer = window.setTimeout(() => {
      setRetainedTool(null);
    }, PANEL_TRANSITION_FALLBACK_MS);
    return () => window.clearTimeout(timer);
  }, [activeTool, open]);

  useLayoutEffect(() => {
    const parent = asideRef.current?.parentElement;
    if (!parent || typeof ResizeObserver !== 'function') return;
    const measure = () => {
      const toolbarWidth = parent.querySelector('[data-slot="right-context-toolbar"]')?.getBoundingClientRect().width ?? 0;
      const available = Math.max(0, Math.floor(parent.clientWidth - toolbarWidth));
      const dockedLimit = available - workspaceSplitMinWidth();
      setSpace((prev) => prev.available === available && prev.dockedLimit === dockedLimit
        ? prev : { available, dockedLimit });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [open, tools.length]);

  if (tools.length === 0) return null;

  const overlay = width > space.dockedLimit;
  const maxAllowedWidth = Math.min(MAX_CONTEXT_PANEL_WIDTH, overlay ? space.available : space.dockedLimit);
  const effectiveWidth = Math.min(width, maxAllowedWidth);
  const visibleTool = open ? activeTool : retainedTool;

  return (
    <aside
      ref={asideRef}
      data-slot="context-panel"
      aria-label={visibleTool?.label ?? '上下文面板'}
      data-overlay={overlay || undefined}
      aria-hidden={!open}
      inert={!open || undefined}
      onTransitionEnd={(event) => {
        if (!open && event.target === asideRef.current && event.propertyName === 'width') {
          setRetainedTool(null);
        }
      }}
      style={{
        width: open ? `${effectiveWidth}px` : '0px',
        transitionProperty: dragging ? 'none' : 'width, opacity',
        transitionDuration: dragging ? '0ms' : 'var(--motion-disclosure-duration)',
        transitionTimingFunction: 'var(--motion-glide-ease)',
      }}
      className={cn(
        'flex min-h-0 shrink-0 overflow-hidden bg-(--shell-sheet) motion-reduce:transition-none!',
        overlay && 'absolute inset-y-0 end-(--size-context-toolbar) z-10',
        overlay && open && 'border-s border-(--color-workspace-outline)',
        open ? 'opacity-100' : 'pointer-events-none opacity-0',
      )}
    >
      {visibleTool ? (
        <div
          style={{ width: `${effectiveWidth}px` }}
          className="flex min-h-0 shrink-0 flex-1 items-stretch"
        >
          {!overlay && (
            <ContextPanelResizeHandle
              width={effectiveWidth}
              maxWidth={maxAllowedWidth}
              onWidthChange={setWidth}
              onDraggingChange={setDragging}
            />
          )}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-(--shell-panel)">
            <ContextPanelHeader tool={visibleTool} actionRef={setActionTarget} />
            <ContextPanelContent>
              <PanelActionTarget.Provider value={actionTarget}>
                {visibleTool.render({ closeOverlay: overlay ? () => setOpen(false) : undefined })}
              </PanelActionTarget.Provider>
            </ContextPanelContent>
          </div>
        </div>
      ) : null}
    </aside>
  );
}
