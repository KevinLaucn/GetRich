import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';
import {
  computeAnchorScrollOffset,
  globalListScrollStore,
  type ScrollAnchor,
} from '@/lib/list';

export interface UseListScrollRestorationOptions {
  scopeKey: string;
  scrollElementRef: RefObject<HTMLElement | null>;
  ready: boolean;
  getAnchorItemTop?: (anchorKey: string) => number | null;
  findVisibleAnchor?: (scrollTop: number) => { key: string; offsetPx: number } | null;
  focusedKey?: string | null;
  onRestoreFocus?: (focusedKey: string | null) => void;
}

export function useListScrollRestoration({
  scopeKey,
  scrollElementRef,
  ready,
  getAnchorItemTop = () => null,
  findVisibleAnchor,
  focusedKey = null,
  onRestoreFocus,
}: UseListScrollRestorationOptions) {
  const restoredScope = useRef<string>('');
  const restoredElement = useRef<HTMLElement | null>(null);
  const latestFocus = useRef(focusedKey);
  latestFocus.current = focusedKey;

  const save = useCallback(() => {
    const el = scrollElementRef.current;
    if (!el || !scopeKey) return;
    const scrollOffset = el.scrollTop;
    const anchor = findVisibleAnchor?.(scrollOffset);
    const next: ScrollAnchor = {
      scrollOffset,
      anchorKey: anchor?.key ?? null,
      anchorOffsetPx: anchor?.offsetPx ?? 0,
      focusedKey: latestFocus.current,
    };
    globalListScrollStore.set(scopeKey, next);
  }, [findVisibleAnchor, scopeKey, scrollElementRef]);

  useLayoutEffect(() => {
    if (!ready || !scopeKey) return;
    const el = scrollElementRef.current;
    if (!el) return;
    if (restoredScope.current === scopeKey && restoredElement.current === el) return;
    restoredScope.current = scopeKey;
    restoredElement.current = el;
    const saved = globalListScrollStore.get(scopeKey);
    const targetOffset = computeAnchorScrollOffset({
      anchor: saved,
      getAnchorItemTop,
    });
    if (Math.abs(el.scrollTop - targetOffset) > 1) {
      el.scrollTop = targetOffset;
    }
    if (saved && onRestoreFocus) {
      onRestoreFocus(saved.focusedKey);
    }
  }, [getAnchorItemTop, onRestoreFocus, ready, scopeKey, scrollElementRef]);

  return { save };
}
