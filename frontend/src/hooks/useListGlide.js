import { useEffect, useState } from 'react';

// Coordinates are relative to the track's padding edge, even on bordered rails.
export function measureGlideRow(row, track, trackWidth) {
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
export function useMessageListGlide(resetKey) {
  return useListGlide(resetKey, { trackWidth: true });
}

// One moving surface per list; first entry fades in, subsequent rows glide.
export function useListGlide(
  resetKey,
  { trackWidth = false, isRowEligible, rowSelector = '[data-glide-row]' } = {},
) {
  const [hover, setHover] = useState(null);
  useEffect(() => setHover(null), [resetKey]);
  const clearHover = () => setHover(null);
  const glide = (event) => {
    if (event.pointerType === 'touch') return;
    const row = event.target.closest(rowSelector);
    if (!row || row.closest('.glide-list') !== event.currentTarget) return;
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
    isHovered: (id) => !!hover?.visible && hover.id === String(id),
    bindings: {
      onPointerOver: glide,
      onPointerMove: glide,
      onPointerLeave: () => setHover((prev) => (prev ? { ...prev, visible: false } : prev)),
      onScroll: () => setHover(null),
    },
  };
}
