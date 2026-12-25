import type { BaseThread, MailThread } from '@/services/http-client';

export type MailMutationAction =
  | 'trash' | 'restore' | 'archive' | 'restoreArchive' | 'spam'
  | 'read' | 'unread' | 'star' | 'unstar';

export interface MailMutationChange {
  scope: string;
  account: string;
  thread: BaseThread;
  row?: MailThread;
  action: MailMutationAction;
  sourceView: string;
  memberViews: ReadonlySet<string>;
  knownMessageIds?: ReadonlySet<string>;
}

export function mutationUnread(action: MailMutationAction): boolean | undefined {
  return action === 'read' ? false : action === 'unread' ? true : undefined;
}

export function mutationStarred(action: MailMutationAction): boolean | undefined {
  return action === 'star' ? true : action === 'unstar' ? false : undefined;
}

/** Only infer membership that follows from the actual operation. Don't infer
 * IMPORTANT, SENT or another provider-specific label from a list summary. */
export function mutationMembership(change: MailMutationChange, view: string): boolean | undefined {
  const { action, sourceView, memberViews, thread } = change;
  const inbox = view === 'inbox' || view === 'important' || view === 'other' || view === 'unread';
  switch (action) {
    case 'trash':
      return view === 'trash';
    case 'restore':
      if (view === 'trash' || view === 'junk' || view === 'archive') return false;
      if (view === 'inbox' || view === 'all') return true;
      if (view === 'starred') return thread.starred;
      if (view === 'unread' && thread.unread) return true;
      return undefined;
    case 'spam':
      if (view === 'junk') return true;
      if (inbox || view === 'all' || view === 'archive' || view === 'sent' || view === 'starred' || view === 'trash') return false;
      return undefined;
    case 'archive':
      if (inbox) return false;
      if (view === 'archive') return true;
      return undefined;
    case 'restoreArchive':
      if (view === 'archive') return false;
      if (view === 'inbox' || (view === 'unread' && thread.unread)) return true;
      return undefined;
    case 'star':
      if (view === 'starred' && sourceView !== 'junk' && sourceView !== 'trash') return true;
      return undefined;
    case 'unstar':
      if (view === 'starred') return false;
      return undefined;
    case 'read':
      if (view === 'unread') return false;
      return undefined;
    case 'unread':
      if (view === 'unread' && (sourceView === 'inbox' || memberViews.has('inbox'))) return true;
      return undefined;
  }
}

export function projectMutationThread<T extends BaseThread>(thread: T, change: MailMutationChange | undefined): T {
  if (!change) return thread;
  const unread = mutationUnread(change.action) ?? thread.unread;
  const starred = mutationStarred(change.action) ?? thread.starred;
  return unread === thread.unread && starred === thread.starred ? thread : { ...thread, unread, starred };
}

/** Pure view projection: server snapshots, IndexedDB and SQLite never hold
 * optimistic state. It can be reapplied to every incoming page while pending. */
export function projectMailMutationRows(
  rows: MailThread[], view: string, changes: ReadonlyMap<string, MailMutationChange>,
  addMissing = true,
): MailThread[] {
  if (!changes.size) return rows;
  let changed = false;
  const projected = rows.flatMap((row) => {
    const change = changes.get(row.id);
    if (!change) return [row];
    // A newer member can arrive in the same conversation after the operation
    // was staged. It is not evidence for the old action's targets; preserve
    // it until the authoritative read-back determines its actual membership.
    const baseline = change.row;
    const newer = baseline && ((row.timestamp ?? 0) > (baseline.timestamp ?? 0) ||
      (row.count ?? 0) > (baseline.count ?? 0));
    if (newer && ['inbox', 'unread', 'important', 'other', 'all', 'sent', 'starred'].includes(view) &&
        ['archive', 'trash', 'spam', 'read', 'unread'].includes(change.action)) return [row];
    if (mutationMembership(change, view) === false) {
      changed = true;
      return [];
    }
    const next = projectMutationThread(row, change);
    changed ||= next !== row;
    return [next];
  });
  if (addMissing) {
    const ids = new Set(projected.map(({ id }) => id));
    for (const change of changes.values()) {
      if (change.row && mutationMembership(change, view) === true && !ids.has(change.thread.id)) {
        projected.unshift(projectMutationThread(change.row, change));
        ids.add(change.thread.id);
        changed = true;
      }
    }
  }
  return changed ? projected : rows;
}

export type MailMutationCountKey = 'inbox' | 'junk' | 'trash';
export type MailMutationCounts = Record<MailMutationCountKey, number | null>;
export type MailMutationDeltas = Partial<Record<MailMutationCountKey, number>>;
export function mutationCountDeltas(change: MailMutationChange): MailMutationDeltas {
  const { thread, memberViews, sourceView } = change;
  const nextUnread = mutationUnread(change.action) ?? thread.unread;
  const result: MailMutationDeltas = {};
  for (const view of ['inbox', 'junk', 'trash'] as const) {
    // Membership of a cached row is positive evidence. An absent row in a
    // bounded list is not proof; only infer absence for disjoint source views.
    const present = memberViews.has(view) || sourceView === view;
    const absent = sourceView === 'trash' || sourceView === 'junk' ||
      (view === 'trash' && ['all', 'archive', 'inbox', 'sent', 'starred'].includes(sourceView)) ||
      (sourceView === 'inbox' && view !== 'inbox') ||
      (sourceView === 'archive' && view !== 'junk' && view !== 'trash');
    if (!present && !absent) continue;
    const nextPresent = mutationMembership(change, view) ?? present;
    const delta = Number(nextPresent && nextUnread) - Number(present && thread.unread);
    if (delta) result[view] = delta;
  }
  return result;
}
