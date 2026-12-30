import { useEffect, useRef, useSyncExternalStore } from 'react';
import { skipToken, useQuery } from '@tanstack/react-query';
import { appQueryClient, getMemoryCacheScope, queryKeys, subscribeCacheScope } from '@/lib/query-client';
import { readMailTracking } from '@/services/integrations/mail';

type ReceiptKey = ReturnType<typeof queryKeys.mail.receipt>;
type Watch = { ref: string; key: ReceiptKey; poll: boolean };
type Receipt = { opened: false } | { opened: true; at: string | null };
const batches = new Map<string, ReturnType<typeof createBatch>>();
const batchKey = (scope: string, account: string) => JSON.stringify([scope, account]);

// Notifications are hints only. Neither notification time nor device delivery
// proves that a particular message was opened.
export function refreshMailTracking(scope: string, account: string) {
  batches.get(batchKey(scope, account))?.wake();
}

function validTime(at?: string | null): at is string {
  return !!at && at.includes('T') && Number.isFinite(Date.parse(at));
}

function latest(left?: string | null, right?: string | null) {
  if (!validTime(right)) return validTime(left) ? left : null;
  return validTime(left) && Date.parse(left) >= Date.parse(right) ? left : right;
}

function remember(key: ReceiptKey, opened: boolean, at?: string | null) {
  appQueryClient.setQueryData<Receipt>(key, old => {
    if (!opened) return old ?? { opened: false };
    return { opened: true, at: latest(old?.opened ? old.at : null, at) };
  });
}

function createBatch(scope: string, account: string) {
  const visible = new Set<Watch>();
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let requested = false;
  let includeOpened = false;
  let delay = 10_000;
  const active = () => !signal.aborted && scope === getMemoryCacheScope() &&
    document.visibilityState === 'visible' && navigator.onLine;

  function wake() {
    includeOpened = true;
    schedule();
  }

  function schedule() {
    clearTimeout(timer);
    if (!active()) return;
    requested = true;
    delay = 10_000;
    if (!busy) timer = setTimeout(check, 100);
  }

  async function check() {
    if (!active() || busy) return;
    const targets = Array.from(visible).filter(w => includeOpened || w.poll);
    const refs = [...new Set(targets.map(w => w.ref))];
    includeOpened = false;
    requested = false;
    if (!refs.length) return;
    busy = true;
    try {
      for (let i = 0; i < refs.length && active(); i += 50) {
        const chunk = refs.slice(i, i + 50);
        const { opened, pending } = await readMailTracking(account, chunk, signal);
        if (signal.aborted || scope !== getMemoryCacheScope()) return;
        for (const watch of targets) {
          if (!visible.has(watch) || !chunk.includes(watch.ref)) continue;
          const at = opened[watch.ref];
          if (validTime(at)) remember(watch.key, true, at);
          else if (pending.includes(watch.ref)) remember(watch.key, false);
          // SQLite can identify a sent message without knowing whether it
          // was tracked. Untracked candidates require no periodic requests.
          watch.poll = pending.includes(watch.ref) && !appQueryClient.getQueryData<Receipt>(watch.key)?.opened;
        }
      }
    } catch {
      // An offline/older server cannot revoke an already observed receipt.
    } finally {
      busy = false;
      if (active() && requested) schedule();
      else if (active() && Array.from(visible).some(w => w.poll)) {
        timer = setTimeout(check, delay);
        delay = Math.min(60_000, delay * 2);
      }
    }
  }
  window.addEventListener('focus', wake, { signal });
  window.addEventListener('online', wake, { signal });
  document.addEventListener('visibilitychange', wake, { signal });
  return {
    wake,
    add(watch: Watch) {
      visible.add(watch);
      if (watch.poll) schedule();
      return () => {
        visible.delete(watch);
        if (visible.size) return;
        controller.abort();
        clearTimeout(timer);
        batches.delete(batchKey(scope, account));
      };
    },
  };
}

export function useMailTracking(account: string, ref: string, tracking?: string | null, at?: string | null) {
  const element = useRef<HTMLSpanElement>(null);
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const { data } = useQuery<Receipt>({
    queryKey: queryKeys.mail.receipt(scope, account, ref),
    queryFn: skipToken,
  });
  const opened = tracking === 'opened' || data?.opened === true;
  const pending = !opened && (tracking === 'pending' || data?.opened === false);
  const known = opened || pending;
  useEffect(() => {
    if (!element.current || !account || !/^676574726963682d6172636869766501[a-f0-9]{32}$/.test(ref)) return;
    const key = queryKeys.mail.receipt(scope, account, ref);
    if (tracking === 'opened' || tracking === 'pending') remember(key, tracking === 'opened', at);
    let disposed = false;
    let remove: (() => void) | undefined;
    const observer = new IntersectionObserver(entries => {
      if (disposed || scope !== getMemoryCacheScope()) return;
      if (entries.at(-1)?.isIntersecting) {
        if (remove) return;
        const id = batchKey(scope, account);
        const batch = batches.get(id) ?? createBatch(scope, account);
        batches.set(id, batch);
        remove = batch.add({ key, ref, poll: !appQueryClient.getQueryData<Receipt>(key)?.opened });
      } else {
        remove?.();
        remove = undefined;
      }
    });
    observer.observe(element.current);
    return () => { disposed = true; observer.disconnect(); remove?.(); };
  }, [account, scope, ref, tracking, at, known]);
  return { element, opened, pending, at: latest(data?.opened ? data.at : null, tracking === 'opened' ? at : null) };
}
