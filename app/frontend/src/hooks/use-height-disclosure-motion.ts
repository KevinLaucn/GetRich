import { useCallback, useLayoutEffect, useRef } from 'react';

function length(value: string) {
  return Number.parseFloat(value) || 0;
}

const frame = (height: number) => ({
  height: `${height}px`,
  overflow: 'clip',
  boxSizing: 'border-box',
});

/** Animate intrinsic disclosure in flow, on explicit transitions only. */
export function useHeightDisclosureMotion(open: boolean, layoutKey?: boolean | number | string) {
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const openLayoutRef = useRef<HTMLDivElement | null>(null);
  const closedLayoutRef = useRef<HTMLDivElement | null>(null);
  const fromRef = useRef<number | null>(null);
  const activeRef = useRef<(() => void) | null>(null);

  const captureHeight = useCallback(() => {
    const surface = surfaceRef.current;
    if (surface?.animate && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      // For a reversal, start at the current painted height, not a stale target.
      fromRef.current = surface.getBoundingClientRect().height;
    }
  }, []);

  useLayoutEffect(() => {
    const from = fromRef.current;
    fromRef.current = null;
    if (from === null) return;
    activeRef.current?.();
    const surface = surfaceRef.current;
    const layout = open ? openLayoutRef.current : closedLayoutRef.current;
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (!surface?.animate || !layout || preference.matches) return;

    const style = getComputedStyle(surface);
    const chrome = length(style.paddingBlockStart) + length(style.paddingBlockEnd)
      + length(style.borderBlockStartWidth) + length(style.borderBlockEndWidth);
    let target = layout.getBoundingClientRect().height + chrome;
    const timing = style.getPropertyValue('--motion-disclosure-duration').trim();
    const duration = Number.parseFloat(timing) * (timing.endsWith('ms') ? 1 : 1000);
    if (Math.abs(target - from) < 1 || !Number.isFinite(duration) || duration <= 0) return;

    const easing = style.getPropertyValue('--motion-glide-ease').trim() || 'ease-out';
    const motion = surface.animate([frame(from), frame(target)], { duration, easing, fill: 'both' });
    const end = performance.now() + duration;
    let observer: ResizeObserver | undefined;
    let pendingFrame = 0;
    const finish = () => {
      if (pendingFrame) cancelAnimationFrame(pendingFrame);
      observer?.disconnect();
      preference.removeEventListener?.('change', finish);
      motion.onfinish = null;
      motion.cancel();
      if (activeRef.current === finish) activeRef.current = null;
    };
    activeRef.current = finish;
    motion.onfinish = finish;
    preference.addEventListener?.('change', finish);
    // Watch only the intrinsic inner box, never the animated outer box. A
    // resize in flight updates the existing animation for its remaining time.
    if (open && typeof ResizeObserver === 'function' && typeof KeyframeEffect === 'function' && motion.effect instanceof KeyframeEffect) {
      const effect = motion.effect;
      observer = new ResizeObserver(() => {
        if (pendingFrame) return;
        pendingFrame = requestAnimationFrame(() => {
          pendingFrame = 0;
          const next = layout.getBoundingClientRect().height + chrome;
          if (Math.abs(next - target) < 1) return;
          const remaining = end - performance.now();
          if (remaining <= 0) return;
          const current = surface.getBoundingClientRect().height;
          target = next;
          effect.setKeyframes([frame(current), frame(target)]);
          effect.updateTiming({ duration: remaining, easing });
          motion.currentTime = 0;
        });
      });
      observer.observe(layout);
    }
  }, [open, layoutKey]);

  useLayoutEffect(() => () => activeRef.current?.(), []);

  return { surfaceRef, openLayoutRef, closedLayoutRef, captureHeight };
}
