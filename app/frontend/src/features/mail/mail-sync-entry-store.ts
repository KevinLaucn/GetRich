import type { NormalizedMailSyncStatus } from './mail-sync-status';

export interface MailSyncEntryState {
  status?: NormalizedMailSyncStatus;
  unavailable?: string;
  pending?: boolean;
  retryError?: string;
}

/**
 * Mailbox status is volatile presentation state, not a durable mailbox cache.
 * Subscribers receive only their own mailbox changes; stale generations
 * cannot read or write the entries, even during a provider scope transition.
 */
export function createMailSyncEntryStore(initialScope: string) {
  let scope = initialScope;
  const entries = new Map<string, MailSyncEntryState>();
  const listeners = new Map<string, Set<() => void>>();
  function publish(id: string) {
    for (const listener of listeners.get(id) ?? []) listener();
  }
  return {
    snapshot(expectedScope: string, id: string): MailSyncEntryState | undefined {
      return expectedScope === scope ? entries.get(id) : undefined;
    },
    subscribe(id: string, listener: () => void): () => void {
      let group = listeners.get(id);
      if (!group) {
        group = new Set();
        listeners.set(id, group);
      }
      group.add(listener);
      return () => {
        group.delete(listener);
        if (!group.size && listeners.get(id) === group) listeners.delete(id);
      };
    },
    update(expectedScope: string, id: string, project: (entry: MailSyncEntryState | undefined) => MailSyncEntryState): void {
      if (scope !== expectedScope) return;
      const previous = entries.get(id);
      const next = project(previous);
      if (Object.is(previous, next)) return;
      entries.set(id, next);
      publish(id);
    },
    reset(nextScope: string): void {
      const ids = [...entries.keys()];
      scope = nextScope;
      entries.clear();
      for (const id of ids) publish(id);
    },
  };
}
