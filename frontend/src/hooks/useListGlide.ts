import { useEffect, useState, type PointerEvent as ReactPointerEvent } from 'react';

export interface GlideRowGeometry {
  y: number;
  height: number;
  x: number | undefined;
  width: number | undefined;
}

export interface GlideHoverState extends GlideRowGeometry {
  id: string | undefined;
  visible: boolean;
  gliding: boolean;
}

export interface UseListGlideOptions {
  trackWidth?: boolean;
  isRowEligible?: (row: HTMLElement) => boolean;
  rowSelector?: string;
}

export interface ListGlideBindings {
  onPointerOver: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerLeave: () => void;
  onScroll: () => void;
}

export interface UseListGlideResult {
  hover: GlideHoverState | null;
  clearHover: () => void;
  isHovered: (id: string | number) => boolean;
  bindings: ListGlideBindings;
}

// Coordinates are relative to the track's padding edge, even on bordered rails.
export function measureGlideRow(
  row: Element,
  track: Element,
  trackWidth?: boolean,
): GlideRowGeometry {
  const bounds = row.getBoundingClientRect();
  const container = track.getBoundingClientRect();
  return {
    y: bounds.top - container.top + track.scrollTop - track.clientTop,
    height: bounds.height,
    x: trackWidth ? bounds.left - container.left + track.scrollLeft - track.clientLeft : undefined,
    width: trackWidth ? bounds.width : undefined,
  };
}

// Mail, website conversations and records share exact row geometry, including
// inset/scroll offsets, instead of maintaining page-specific hover widths.
export function useMessageListGlide(resetKey?: unknown): UseListGlideResult {
  return useListGlide(resetKey, { trackWidth: true });
}

// One moving surface per list; first entry fades in, subsequent rows glide.
export function useListGlide(
  resetKey?: unknown,
  { trackWidth = false, isRowEligible, rowSelector = '[data-glide-row]' }: UseListGlideOptions = {},
): UseListGlideResult {
  const [hover, setHover] = useState<GlideHoverState | null>(null);
  useEffect(() => setHover(null), [resetKey]);
  const clearHover = (): void => setHover(null);
  const glide = (event: ReactPointerEvent<HTMLElement>): void => {
    if (event.pointerType === 'touch') return;
    if (!(event.target instanceof Element)) return;
    const row = event.target.closest(rowSelector);
    if (!(row instanceof HTMLElement) || row.closest('.glide-list') !== event.currentTarget) return;
    if (
      row.matches(':disabled,[data-disabled],[aria-disabled="true"]') ||
      isRowEligible?.(row) === false
    ) {
      setHover((prev) => (prev?.visible ? { ...prev, visible: false } : prev));
      return;
    }
    const { y, height, x, width } = measureGlideRow(row, event.currentTarget, trackWidth);
    const id = row.dataset.glideRow ?? row.dataset.rowId;
    setHover((prev) =>
      prev?.visible &&
      prev.id === id &&
      prev.y === y &&
      prev.height === height &&
      prev.x === x &&
      prev.width === width
        ? prev
        : { id, y, height, x, width, visible: true, gliding: !!prev?.visible },
    );
  };
  return {
    hover,
    clearHover,
    isHovered: (id: string | number): boolean => !!hover?.visible && hover.id === String(id),
    bindings: {
      onPointerOver: glide,
      onPointerMove: glide,
      onPointerLeave: (): void =>
        setHover((prev) => (prev ? { ...prev, visible: false } : prev)),
      onScroll: (): void => setHover(null),
    },
  };
}
