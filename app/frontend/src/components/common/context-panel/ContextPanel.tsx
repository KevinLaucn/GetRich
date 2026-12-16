import type { ReactNode } from 'react';
import { cn } from 'cn';
import { ContextPanelHeader } from './ContextPanelHeader';
import { useContextPanel } from './ContextPanelProvider';
import { ContextPanelResizeHandle } from './ContextPanelResizeHandle';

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

  if (tools.length === 0) return null;

  return (
    <aside
      data-slot="context-panel"
      aria-label={activeTool?.label ?? '上下文面板'}
      aria-hidden={!open}
      style={{ width: open ? `${width}px` : '0px' }}
      className={cn(
        'flex min-h-0 shrink-0 pt-11',
        !dragging && 'transition-[width,opacity] duration-180 ease-out motion-reduce:transition-none',
        open ? 'max-w-[calc(100vw-4.75rem)] opacity-100' : 'pointer-events-none overflow-hidden opacity-0',
      )}
    >
      {open && activeTool ? (
        <div className="flex min-h-0 w-full min-w-0 flex-1 items-stretch pr-2">
          <ContextPanelResizeHandle
            width={width}
            onWidthChange={setWidth}
            onDraggingChange={setDragging}
          />
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[calc(var(--radius)+12px)] border border-(--shell-line) bg-(--shell-panel) p-1 shadow-(--assistant-panel-shadow)">
            <ContextPanelHeader tool={activeTool} />
            <ContextPanelContent>{activeTool.render()}</ContextPanelContent>
          </div>
        </div>
      ) : null}
    </aside>
  );
}
