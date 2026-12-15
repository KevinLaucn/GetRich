import { useEffect, useRef, useState } from 'react';
import type { ResolvedBlockSender } from './mail-block-sender';

/** Revalidate on each menu opening, not for every row on the inbox page. */
export function useMailBlockSender(
  loadBlockSender?: ((signal: AbortSignal) => Promise<ResolvedBlockSender | null>) | null,
  fallback: ResolvedBlockSender | null = null,
) {
  const [sender, setSender] = useState<ResolvedBlockSender | null>(null);
  const pending = useRef<{ source: string; controller: AbortController } | null>(null);
  useEffect(() => () => pending.current?.controller.abort(), []);

  function onOpenChange(open: boolean, source: string = 'detail'): void {
    if (!loadBlockSender) return;
    if (!open) {
      if (pending.current?.source === source) {
        pending.current.controller.abort();
        pending.current = null;
      }
      return;
    }

    pending.current?.controller.abort();
    const controller = new AbortController();
    pending.current = { source, controller };
    setSender(null);
    void loadBlockSender(controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) setSender(result);
      },
      () => {},
    );
  }

  return { sender: loadBlockSender ? sender : fallback, onOpenChange };
}
