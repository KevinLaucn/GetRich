import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { getCacheSessionGeneration } from '@/lib/query-client';
import { dateGroup } from './mail-time';
import { dateFields } from './live-mail-workspace-shared';
import { draftIndexMatches, filterFormalMailDrafts, localMailDraftStore, type MailDraftIndexRow } from './local-mail-drafts';

/** Owns the scoped local draft index, optimistic previews and bounded body
 * search, separately from submission/confirmation and authoring controls. */
export function useMailDraftProjections({ accountEmail, mailboxId, inDrafts, query, scheduled }: {
  accountEmail: string;
  mailboxId: string;
  inDrafts: boolean;
  query: string;
  scheduled: ReadonlySet<string>;
}) {
  const [draftList, setDraftList] = useState<{
    mailbox: string; owner: string; rows?: MailDraftIndexRow[]; error?: boolean;
  } | null>(null);
  const [draftRevision, setDraftRevision] = useState(0);
  const deletedDraftIds = useRef(new Set<string>());
  const draftTombstone = useCallback(
    (mailbox: string, id: string) => JSON.stringify([accountEmail, mailbox, id]),
    [accountEmail],
  );
  const [draftProjections, setDraftProjections] = useState<Record<string, {
    owner: string; mailbox: string; id: string; token: symbol; generation: number; row: MailDraftIndexRow | null;
  }>>({});
  const stageDraftPreview = useCallback((mailbox: string, id: string, row: MailDraftIndexRow | null) => {
    const key = draftTombstone(mailbox, id);
    const token = Symbol();
    const generation = getCacheSessionGeneration();
    setDraftProjections((current) => ({
      ...current, [key]: { owner: accountEmail, mailbox, id, token, generation, row },
    }));
    return () => setDraftProjections((current) => {
      if (current[key]?.token !== token) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }, [accountEmail, draftTombstone]);
  useEffect(() => {
    if (!mailboxId) return;
    let active = true;
    const generation = getCacheSessionGeneration();
    const current = () => active && generation === getCacheSessionGeneration();
    localMailDraftStore(accountEmail, mailboxId).listIndex().then(
      (rows) => { if (current()) setDraftList({ mailbox: mailboxId, owner: accountEmail, rows }); },
      () => { if (current()) setDraftList({ mailbox: mailboxId, owner: accountEmail, error: true }); },
    );
    return () => { active = false; };
  }, [accountEmail, mailboxId, draftRevision, scheduled]);

  const updateDraftIndex = useCallback((mailbox: string, id: string, row?: MailDraftIndexRow) => {
    setDraftList((current) => {
      if (current?.owner !== accountEmail || current.mailbox !== mailbox || !current.rows) return current;
      const existing = current.rows.find((entry) => entry.id === id);
      if (row && existing && existing.updatedAt >= row.updatedAt) return current;
      if (!row && !existing) return current;
      const rows = current.rows.filter((entry) => entry.id !== id);
      if (row) {
        const i = rows.findIndex((entry) => entry.updatedAt < row.updatedAt);
        rows.splice(i === -1 ? rows.length : i, 0, row);
      }
      return { ...current, rows };
    });
  }, [accountEmail]);

  const currentDrafts = draftList?.mailbox === mailboxId && draftList?.owner === accountEmail ? draftList : null;
  const formalDraftList = useMemo(() => {
    const rows = new Map(filterFormalMailDrafts(currentDrafts?.rows ?? []).filter(({ id }) =>
      !mailboxId || !deletedDraftIds.current.has(draftTombstone(mailboxId, id)),
    ).map((row) => [row.id, row]));
    for (const item of Object.values(draftProjections)) {
      if (item.owner !== accountEmail || item.mailbox !== mailboxId || item.generation !== getCacheSessionGeneration()) continue;
      if (item.row) rows.set(item.id, item.row);
      else rows.delete(item.id);
    }
    return [...rows.values()].filter(row => !row.sendIntent || !scheduled.has(row.sendIntent))
      .sort((first, second) => second.updatedAt - first.updatedAt);
  }, [currentDrafts?.rows, draftProjections, accountEmail, mailboxId, draftTombstone, scheduled]);
  const draftRows = formalDraftList;
  const deferredDraftQuery = useDeferredValue(query);
  const draftQuery = deferredDraftQuery.trim().toLowerCase();
  const [extendedDraftMatches, setExtendedDraftMatches] = useState<{
    owner: string; mailbox: string; query: string; rows: MailDraftIndexRow[]; ids: Set<string>;
  }>();
  const visibleDrafts = useMemo(() => {
    if (!inDrafts || !draftQuery) return draftRows;
    const extended = extendedDraftMatches?.owner === accountEmail && extendedDraftMatches.mailbox === mailboxId &&
      extendedDraftMatches.query === draftQuery && extendedDraftMatches.rows === draftRows
      ? extendedDraftMatches.ids : undefined;
    return draftRows.filter((row) => draftIndexMatches(row, draftQuery) || extended?.has(row.id));
  }, [accountEmail, draftQuery, draftRows, extendedDraftMatches, inDrafts, mailboxId]);
  const draftSelectionScope = JSON.stringify([accountEmail, mailboxId, draftQuery]);
  const [draftSelection, setDraftSelection] = useState<{ scope: string; ids: ReadonlySet<string> }>();
  const selectableDrafts = useMemo(() => visibleDrafts.filter((row) =>
    !row.sendIntent && !draftProjections[draftTombstone(mailboxId, row.id)],
  ), [visibleDrafts, draftProjections, draftTombstone, mailboxId]);
  const selectedDrafts = draftSelection?.scope === draftSelectionScope
    ? selectableDrafts.filter(({ id }) => draftSelection.ids.has(id))
    : [];
  const selectingDrafts = selectedDrafts.length > 0;
  function toggleDraftSelection(id: string) {
    setDraftSelection((current) => {
      const ids = new Set(current?.scope === draftSelectionScope ? current.ids : []);
      if (!ids.delete(id)) ids.add(id);
      return { scope: draftSelectionScope, ids };
    });
  }
  useEffect(() => {
    setDraftSelection(undefined);
  }, [inDrafts, draftSelectionScope]);
  const stillSearchingDraftBodies = Boolean(inDrafts && draftQuery && mailboxId &&
    draftRows.some((row) => row.bodyHasMore && !draftIndexMatches(row, draftQuery)) &&
    (extendedDraftMatches?.owner !== accountEmail || extendedDraftMatches.mailbox !== mailboxId ||
      extendedDraftMatches.query !== draftQuery || extendedDraftMatches.rows !== draftRows));
  useEffect(() => {
    if (!inDrafts || !mailboxId || !draftQuery) return;
    const candidates = draftRows.filter((row) => row.bodyHasMore && !draftIndexMatches(row, draftQuery));
    if (!candidates.length) return;
    const generation = getCacheSessionGeneration();
    let active = true;
    const isCurrent = () => active && generation === getCacheSessionGeneration();
    const store = localMailDraftStore(accountEmail, mailboxId);
    // Ordinary listing only reads the projection. Explicit searches can check
    // the complete text when a long body did not match its preview.
    void (async () => {
      const ids = new Set<string>();
      for (const row of candidates) {
        if (!isCurrent()) return;
        const item = await store.get(row.id).catch(() => undefined);
        if (item?.updatedAt === row.updatedAt && item.composer.draft?.body.toLowerCase().includes(draftQuery)) {
          ids.add(row.id);
        }
      }
      if (isCurrent()) setExtendedDraftMatches({ owner: accountEmail, mailbox: mailboxId, query: draftQuery, rows: draftRows, ids });
    })();
    return () => { active = false; };
  }, [accountEmail, draftQuery, draftRows, inDrafts, mailboxId]);
  const draftGroupLabel = useMemo(() => dateGroup(), []);
  const groupedDrafts = useMemo(() => !inDrafts ? [] : Array.from(
    Map.groupBy(visibleDrafts, (row) =>
      draftGroupLabel(dateFields(Math.floor(row.updatedAt / 1000)).date),
    ),
  ), [draftGroupLabel, inDrafts, visibleDrafts]);

  return {
    setDraftRevision, deletedDraftIds, draftTombstone, draftProjections, stageDraftPreview,
    updateDraftIndex, currentDrafts, formalDraftList, draftRows, visibleDrafts,
    draftSelection, draftSelectionScope, selectedDrafts, selectingDrafts, setDraftSelection,
    toggleDraftSelection, stillSearchingDraftBodies, groupedDrafts,
  };
}
