import { useCallback, type KeyboardEvent } from 'react';

export interface UseListKeyboardOptions {
  orderedKeys: readonly string[];
  focusedKey: string | null;
  onFocusChange: (key: string | null) => void;
  onOpen?: (key: string) => void;
  onScrollToKey?: (key: string) => void;
  enabled?: boolean;
}

export function useListKeyboard({
  orderedKeys,
  focusedKey,
  onFocusChange,
  onOpen,
  onScrollToKey,
  enabled = true,
}: UseListKeyboardOptions) {
  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      if (!enabled || !orderedKeys.length) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }
      const currentIndex = focusedKey ? orderedKeys.indexOf(focusedKey) : -1;
      if (event.key === 'ArrowDown' || event.key === 'j') {
        event.preventDefault();
        const nextIndex = Math.min(orderedKeys.length - 1, currentIndex + 1);
        const nextKey = orderedKeys[nextIndex];
        onFocusChange(nextKey);
        onScrollToKey?.(nextKey);
      } else if (event.key === 'ArrowUp' || event.key === 'k') {
        event.preventDefault();
        const prevIndex = currentIndex < 0 ? 0 : Math.max(0, currentIndex - 1);
        const prevKey = orderedKeys[prevIndex];
        onFocusChange(prevKey);
        onScrollToKey?.(prevKey);
      } else if (event.key === 'Enter' && focusedKey && onOpen) {
        event.preventDefault();
        onOpen(focusedKey);
      } else if (event.key === 'Escape' && focusedKey) {
        event.preventDefault();
        onFocusChange(null);
      }
    },
    [enabled, focusedKey, onFocusChange, onOpen, onScrollToKey, orderedKeys],
  );

  return { onKeyDown };
}
