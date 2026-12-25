import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';
import { clampContextPanelWidth } from './ContextPanelProvider';
import { MIN_CONTEXT_PANEL_WIDTH } from './types';

export interface ContextPanelResizeHandleProps {
  width: number;
  maxWidth: number;
  onWidthChange: (width: number, options?: { persist?: boolean }) => void;
  onDraggingChange: (dragging: boolean) => void;
}

export function ContextPanelResizeHandle({
  width,
  maxWidth,
  onWidthChange,
  onDraggingChange,
}: ContextPanelResizeHandleProps) {
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    cleanupRef.current?.();
  }, []);

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    event.preventDefault();
    cleanupRef.current?.();
    const startX = event.clientX;
    const startWidth = width;
    let latestWidth = startWidth;
    let frameId = 0;
    onDraggingChange(true);

    const flushWidth = (persist: boolean) => {
      if (frameId) {
        cancelAnimationFrame(frameId);
        frameId = 0;
      }
      onWidthChange(latestWidth, { persist });
    };

    const onMove = (moveEvent: PointerEvent) => {
      const delta = startX - moveEvent.clientX;
      latestWidth = Math.min(maxWidth, clampContextPanelWidth(startWidth + delta));
      if (!frameId) {
        frameId = requestAnimationFrame(() => {
          frameId = 0;
          onWidthChange(latestWidth, { persist: false });
        });
      }
    };

    const finish = () => {
      cleanupRef.current = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', finish);
      flushWidth(true);
      onDraggingChange(false);
    };

    cleanupRef.current = finish;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('blur', finish);
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="调整上下文面板宽度"
      aria-valuemin={MIN_CONTEXT_PANEL_WIDTH}
      aria-valuemax={maxWidth}
      aria-valuenow={width}
      tabIndex={0}
      onPointerDown={handlePointerDown}
      onKeyDown={(event) => {
        if (event.key === 'ArrowLeft') {
          event.preventDefault();
          onWidthChange(Math.min(maxWidth, clampContextPanelWidth(width + 16)), { persist: true });
        } else if (event.key === 'ArrowRight') {
          event.preventDefault();
          onWidthChange(clampContextPanelWidth(width - 16), { persist: true });
        }
      }}
      className="group relative flex w-px shrink-0 cursor-col-resize items-center justify-center select-none bg-(--color-workspace-outline) after:absolute after:inset-y-0 after:-inset-x-1.5"
    >
      <span
        aria-hidden="true"
        className="h-10 w-0.5 rounded-full bg-transparent transition-colors group-hover:bg-(--shell-line) group-focus-visible:bg-(--shell-ink-soft)"
      />
    </div>
  );
}
