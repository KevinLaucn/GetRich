import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { cn } from 'cn';
import { ContextPanelHeader } from './ContextPanelHeader';
import { useContextPanel } from './ContextPanelProvider';
import { ContextPanelResizeHandle } from './ContextPanelResizeHandle';
import { MAX_CONTEXT_PANEL_WIDTH, MIN_CONTEXT_PANEL_WIDTH } from './types';

const MIN_WORKSPACE_MAIN_BUDGET = 360;
const RIGHT_TOOLBAR_RESERVE = 64;
const PANEL_TRANSITION_FALLBACK_MS = 320;

export function ContextPanelContent({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-3 text-(--shell-ink)">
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
  const { tools, open, width, activeTool, dragging, setWidth, setDragging } =
    useContextPanel();
  const asideRef = useRef<HTMLElement | null>(null);
  const [maxAllowedWidth, setMaxAllowedWidth] = useState(MAX_CONTEXT_PANEL_WIDTH);
  const [retainedTool, setRetainedTool] = useState(activeTool);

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
      const available = parent.getBoundingClientRect().width - MIN_WORKSPACE_MAIN_BUDGET - RIGHT_TOOLBAR_RESERVE;
      const nextMax = Math.max(
        MIN_CONTEXT_PANEL_WIDTH,
        Math.min(MAX_CONTEXT_PANEL_WIDTH, Math.floor(available)),
      );
      setMaxAllowedWidth((prev) => (prev === nextMax ? prev : nextMax));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [open, tools.length]);

  if (tools.length === 0) return null;

  const effectiveWidth = Math.min(width, maxAllowedWidth);
  const visibleTool = open ? activeTool : retainedTool;

  return (
    <aside
      ref={asideRef}
      data-slot="context-panel"
      aria-label={visibleTool?.label ?? '上下文面板'}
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
        'flex min-h-0 shrink-0 overflow-hidden pt-11 motion-reduce:transition-none!',
        open ? 'max-w-[calc(100vw-4.75rem)] opacity-100' : 'pointer-events-none opacity-0',
      )}
    >
      {visibleTool ? (
        <div
          style={{ width: `${effectiveWidth}px` }}
          className="flex min-h-0 shrink-0 flex-1 items-stretch pr-2"
        >
          <ContextPanelResizeHandle
            width={effectiveWidth}
            onWidthChange={setWidth}
            onDraggingChange={setDragging}
          />
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[calc(var(--radius)+12px)] border border-(--shell-line) bg-(--shell-panel) p-1 shadow-(--assistant-panel-shadow)">
            <ContextPanelHeader tool={visibleTool} />
            <ContextPanelContent>{visibleTool.render()}</ContextPanelContent>
          </div>
        </div>
      ) : null}
    </aside>
  );
}
