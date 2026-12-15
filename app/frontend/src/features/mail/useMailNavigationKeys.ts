import { useEffect, useRef } from 'react';
import { mailDetailBindings, mailNavigationBindings } from '@/lib/shortcuts/bindings';
import { listenForShortcuts, matchShortcut } from '@/lib/shortcuts/events';
import { hasOpenKeyboardLayer } from '@/lib/focus/modalTabEntry';

const navigation = {
  next: mailNavigationBindings.next,
  previous: mailNavigationBindings.previous,
};
const detailBindings = { back: mailNavigationBindings.back, ...mailDetailBindings };

export function useMailNavigationKeys(threadId: string | null | undefined, close: () => void) {
  const list = useRef<HTMLDivElement | null>(null);
  const detail = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    return listenForShortcuts(document, (event: KeyboardEvent) => {
      const target = event.target;
      const scope = threadId ? detail.current : list.current;
      if (
        !scope ||
        !(target instanceof Element) ||
        (target !== document.body && target !== document.documentElement && !scope.contains(target)) ||
        hasOpenKeyboardLayer()
      ) {
        return;
      }
      if (!threadId) {
        const action = matchShortcut(event, navigation, { ignoreRepeat: false });
        const rows = action
          ? Array.from(scope.querySelectorAll<HTMLElement>('[data-mail-row-key]'))
          : [];
        if (!rows.length) return;
        const currentRow = target.closest<HTMLElement>('[data-mail-row-key]');
        const index = currentRow ? rows.indexOf(currentRow) : -1;
        const next =
          index === -1
            ? action === 'next'
              ? 0
              : rows.length - 1
            : Math.max(0, Math.min(rows.length - 1, index + (action === 'next' ? 1 : -1)));
        event.preventDefault();
        rows[next].focus();
        return;
      }
      // A modal intentionally leaves no focus behind on dismissal. Let the
      // open thread keep its shortcuts even when the event comes from <body>.
      const action = matchShortcut(event, detailBindings);
      if (action === 'back') {
        event.preventDefault();
        close();
        return;
      }
      const button = action
        ? scope.querySelector<HTMLButtonElement>(`[data-mail-action="${action}"]`)
        : null;
      if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return;
      event.preventDefault();
      button.click();
    });
  }, [threadId, close]);

  return { list, detail };
}
