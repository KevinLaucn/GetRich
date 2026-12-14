import { useEffect, useRef } from 'react';
import { mailDetailBindings, mailNavigationBindings } from '@/lib/shortcuts/bindings';
import { listenForShortcuts, matchShortcut } from '@/lib/shortcuts/events';
import { hasOpenKeyboardLayer } from '@/lib/focus/modalTabEntry';

const navigation = {
  next: mailNavigationBindings.next,
  previous: mailNavigationBindings.previous,
};
const detailBindings = { back: mailNavigationBindings.back, ...mailDetailBindings };

export function useMailNavigationKeys(threadId, close) {
  const list = useRef(null);
  const detail = useRef(null);
  useEffect(() => {
    return listenForShortcuts(document, (event) => {
      const target = event.target;
      const scope = threadId ? detail.current : list.current;
      if (
        !scope ||
        !(target instanceof Element) ||
        (target !== document.body && target !== document.documentElement && !scope.contains(target)) ||
        hasOpenKeyboardLayer()
      ) return;
      if (!threadId) {
        const action = matchShortcut(event, navigation, { ignoreRepeat: false });
        const rows = action ? Array.from(scope.querySelectorAll('[data-mail-row-key]')) : [];
        if (!rows.length) return;
        const index = rows.indexOf(target.closest('[data-mail-row-key]'));
        const next = index === -1
          ? action === 'next' ? 0 : rows.length - 1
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
      const button = action && scope.querySelector(`[data-mail-action="${action}"]`);
      if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return;
      event.preventDefault();
      button.click();
    });
  }, [threadId, close]);

  return { list, detail };
}
