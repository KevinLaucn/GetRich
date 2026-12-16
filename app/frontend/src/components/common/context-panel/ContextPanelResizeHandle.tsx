import type { PointerEvent as ReactPointerEvent } from 'react';
import { clampContextPanelWidth } from './ContextPanelProvider';

export interface ContextPanelResizeHandleProps {
  width: number;
  onWidthChange: (width: number) => void;
  onDraggingChange: (dragging: boolean) => void;
}

export function ContextPanelResizeHandle({
  width,
  onWidthChange,
  onDraggingChange,
}: ContextPanelResizeHandleProps) {
  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = width;
    onDraggingChange(true);

    const onMove = (moveEvent: PointerEvent) => {
      const delta = startX - moveEvent.clientX;
      onWidthChange(clampContextPanelWidth(startWidth + delta));
    };

    const onUp = () => {
      onDraggingChange(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="调整上下文面板宽度"
      tabIndex={0}
      onPointerDown={handlePointerDown}
      onKeyDown={(event) => {
        if (event.key === 'ArrowLeft') {
          event.preventDefault();
          onWidthChange(clampContextPanelWidth(width + 16));
        } else if (event.key === 'ArrowRight') {
          event.preventDefault();
          onWidthChange(clampContextPanelWidth(width - 16));
        }
      }}
      className="group relative -ml-2 flex w-3 shrink-0 cursor-col-resize items-center justify-center select-none"
    >
      <span
        aria-hidden="true"
        className="h-10 w-0.5 rounded-full bg-transparent transition-colors group-hover:bg-(--shell-line) group-focus-visible:bg-(--shell-ink-soft)"
      />
    </div>
  );
}
