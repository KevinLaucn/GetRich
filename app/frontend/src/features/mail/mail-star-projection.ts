import type { BaseThread, MailThread } from '@/services/http-client';

export interface MailStarChange {
  thread: BaseThread;
  row?: MailThread;
  starred: boolean;
}

// Keep transient stars out of the server and disk snapshots. The same
// membership projection is used while pending and once a mutation commits.
export function projectMailStarRows(
  rows: MailThread[],
  favorites: boolean,
  changes: ReadonlyMap<string, MailStarChange>,
  missingRows = true,
): MailThread[] {
  if (!changes.size) return rows;
  let changed = false;
  const updated = rows.flatMap((row) => {
    const desired = changes.get(row.id);
    if (!desired) return [row];
    if (favorites && !desired.starred) {
      changed = true;
      return [];
    }
    if (desired.starred === row.starred) return [row];
    changed = true;
    return [{ ...row, starred: desired.starred }];
  });
  if (favorites && missingRows) {
    const ids = new Set(rows.map((row) => row.id));
    for (const { row, starred } of changes.values()) {
      if (starred && row && !ids.has(row.id)) {
        changed = true;
        ids.add(row.id);
        updated.unshift({ ...row, starred: true });
      }
    }
  }
  return changed ? updated : rows;
}
