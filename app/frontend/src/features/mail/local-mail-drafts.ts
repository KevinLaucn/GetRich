import type { LiveMailComposerSpec } from './LiveMailComposer';
import type { MailThread } from '@/services/http-client';
import { clearEmergencyDrafts, type EmergencyDraftIdentity } from '@/lib/mail-draft-emergency';
import { getActiveCacheScopeKey } from '@/lib/query-client';
import { getActiveDesktopServer, isDesktopRuntime } from '@/lib/platform';
import { discardMailDraftAttachments, isMailStagingUnavailable, revokeMailDraftAttachmentKey } from '@/services/integrations/mail';

const storeName = 'drafts';
const indexName = 'draft-index';
const sendIndexName = 'pending-intent';
const directoryName = 'mailbox-directory';
const attachmentCleanupName = 'attachment-cleanup';
const databaseName = 'getrich-mail-drafts';
const previewLimit = 600;

export type MailDraftKind = 'compose' | 'reply' | 'replyAll' | 'forward';

export interface StoredMailDraft {
  id: string;
  updatedAt: number;
  composer: LiveMailComposerSpec;
  temporary?: boolean;
  draftKind?: MailDraftKind;
  remote?: { id: string; revision: string };
  remoteEditorId?: string;
  syncedAt?: number;
  syncWarning?: boolean;
}

export interface ThreadDraftSummary {
  count: number;
  latestSnippet: string;
  latestUpdatedAt: number;
}

export interface MailDraftIndexRow {
  id: string;
  updatedAt: number;
  accountId?: string;
  thread?: string;
  sourceMessageId?: string;
  kind: LiveMailComposerSpec['kind'];
  temporary?: boolean;
  subject: string;
  to: string;
  recipientNames?: Record<string, string>;
  bodyPreview: string;
  bodyHasMore: boolean;
  attachmentCount: number;
  sendIntent?: string;
  scheduledAt?: string;
}

function indexDraft(row: StoredMailDraft, scope: readonly string[]): MailDraftIndexRow & { intentLookup?: string[] } {
  const { composer } = row;
  const draft = composer.draft;
  const body = draft?.body ?? '';
  return {
    id: row.id, updatedAt: row.updatedAt,
    accountId: composer.accountId, thread: composer.thread, kind: composer.kind,
    sourceMessageId: composer.original?.id ?? composer.sourceMessageId,
    temporary: row.temporary && !composer.retryPayload ? true : undefined, subject: draft?.name ?? '', to: draft?.to ?? '',
    recipientNames: draft?.recipientNames,
    bodyPreview: body.slice(0, previewLimit), bodyHasMore: body.length > previewLimit,
    attachmentCount: (draft?.files?.length ?? 0) + (draft?.localAttachments?.length ?? 0),
    sendIntent: composer.retryPayload?.requestKey,
    ...(composer.retryPayload?.scheduledAt ? { scheduledAt: composer.retryPayload.scheduledAt } : {}),
    ...(composer.retryPayload?.requestKey ? { intentLookup: [...scope, row.id] } : {}),
  };
}

export function previewMailDraftIndex(row: StoredMailDraft): MailDraftIndexRow {
  const { intentLookup: _intentLookup, ...preview } = indexDraft(row, []);
  return preview;
}

export function resolveDraftKind(composer: Pick<LiveMailComposerSpec, 'kind' | 'replyMode' | 'draftKind'>): MailDraftKind {
  if (composer.draftKind) return composer.draftKind;
  if (composer.kind === 'forward') return 'forward';
  if (composer.kind === 'reply') return composer.replyMode === 'replyAll' ? 'replyAll' : 'reply';
  return 'compose';
}

export function isFormalMailDraft(row: MailDraftIndexRow): boolean {
  // Existing IndexedDB v2 indexes can contain a temporary row from an
  // earlier interrupted new-send. A durable intent is always recoverable.
  return !row.temporary || Boolean(row.sendIntent);
}

export function filterFormalMailDrafts(rows: readonly MailDraftIndexRow[]): MailDraftIndexRow[] {
  return rows.filter(isFormalMailDraft);
}

export function draftPreviewSnippet(row: MailDraftIndexRow): string {
  const body = row.bodyPreview.replace(/\s+/g, ' ').trim();
  if (body) return body;
  const subject = row.subject.trim();
  return subject || '';
}

export function draftIndexMatches(row: MailDraftIndexRow, normalizedQuery: string): boolean {
  return [row.subject, row.to, row.bodyPreview].some((text) => text.toLowerCase().includes(normalizedQuery));
}

export function projectThreadDrafts(
  rows: readonly MailDraftIndexRow[],
  threadIds: ReadonlySet<string>,
  activeDraftId?: string | null,
): MailDraftIndexRow[] {
  return rows.filter(
    (row) =>
      isFormalMailDraft(row) &&
      row.thread !== undefined && threadIds.has(row.thread) &&
      row.kind !== 'new' &&
      row.id !== activeDraftId,
  );
}

export function projectThreadDraftSummaries(
  rows: readonly MailDraftIndexRow[],
  threads: readonly Pick<MailThread, 'id' | 'originalThreadIds'>[],
): Map<string, ThreadDraftSummary> {
  const summaries = new Map<string, ThreadDraftSummary>();
  if (!rows.length) return summaries;
  // Only project membership. The persisted draft and its reply target must
  // still belong to the original thread after an unlink or split.
  const logicalIds = new Map<string, string>();
  for (const thread of threads) {
    for (const original of thread.originalThreadIds ?? []) logicalIds.set(original, thread.id);
  }
  // A restored standalone row takes precedence over a stale page of members.
  for (const thread of threads) logicalIds.set(thread.id, thread.id);
  for (const row of rows) {
    if (!row.thread || row.kind === 'new' || !isFormalMailDraft(row)) continue;
    const id = logicalIds.get(row.thread);
    if (!id) continue;
    const summary = summaries.get(id);
    if (!summary || summary.latestUpdatedAt < row.updatedAt) {
      summaries.set(id, {
        count: (summary?.count ?? 0) + 1,
        latestSnippet: draftPreviewSnippet(row),
        latestUpdatedAt: row.updatedAt,
      });
    } else {
      summary.count += 1;
    }
  }
  return summaries;
}

async function draftTransaction<T>(
  mode: IDBTransactionMode,
  stores: string | string[],
  work: (tx: IDBTransaction) => () => T,
): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName, 4);
    let blocked = false;
    request.onupgradeneeded = ({ oldVersion }) => {
      const database = request.result;
      const tx = request.transaction as IDBTransaction;
      if (oldVersion < 4) database.createObjectStore(attachmentCleanupName);
      if (oldVersion < 3) database.createObjectStore(directoryName);
      if (oldVersion >= 2) return;
      const index = database.createObjectStore(indexName);
      index.createIndex(sendIndexName, 'intentLookup');
      if (oldVersion === 0) {
        database.createObjectStore(storeName);
        return;
      }
      // Rebuild the lightweight index once from pre-existing authoritative
      // drafts. An upgrade failure aborts the whole transaction, not data.
      const cursorRequest = tx.objectStore(storeName).openCursor();
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) return;
        index.put(indexDraft(cursor.value as StoredMailDraft, (cursor.primaryKey as string[]).slice(0, 2)), cursor.primaryKey);
        cursor.continue();
      };
    };
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      blocked = true;
      reject(new Error('Local draft storage is blocked'));
    };
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      const result = work(tx);
      tx.oncomplete = () => resolve(result());
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

interface VerifiedMailboxDirectory {
  checkedAt: number;
  connected?: string[];
  disconnected?: Record<string, number>;
}

function directoryKey(owner: string): string[] | undefined {
  const normalizedOwner = owner.trim().toLowerCase();
  const server = isDesktopRuntime() ? getActiveDesktopServer() : globalThis.location?.origin;
  return normalizedOwner && server ? [server, normalizedOwner] : undefined;
}

interface AttachmentCleanupIntent {
  key: string[];
  account: string;
  draft: string;
  uploadKey?: string;
}

function recordAttachmentCleanup(
  tx: IDBTransaction,
  identity: string[],
  account: string,
  draft: string,
  uploadKey?: string,
): void {
  const key = [...identity, account, draft, uploadKey ?? '*'];
  const cleanup: AttachmentCleanupIntent = { key, account, draft, uploadKey };
  tx.objectStore(attachmentCleanupName).put(cleanup, key);
}

const cleanupRunning = new Set<string>();
// Rotate across the scoped outbox so a permanently failing first mailbox or
// first 20 intents cannot indefinitely starve another draft's cleanup.
const cleanupCursor = new Map<string, string[]>();

/** Durable discard/removal outbox. Payloads contain only scoped opaque IDs;
 * leave an intent pending on a failed request, logout or uncertain result. */
export async function drainDraftAttachmentCleanup(
  owner: string,
  mailboxes: readonly string[],
  isCurrent: () => boolean,
  signal?: AbortSignal,
): Promise<void> {
  const identity = directoryKey(owner);
  if (!identity || !isCurrent() || signal?.aborted) return;
  const scope = JSON.stringify(identity);
  if (cleanupRunning.has(scope)) return;
  cleanupRunning.add(scope);
  try {
    const connected = new Set(mailboxes);
    const cursor = cleanupCursor.get(scope);
    const range = IDBKeyRange.bound(cursor ?? identity, [...identity, []], Boolean(cursor));
    const pending = await draftTransaction('readonly', attachmentCleanupName, (tx) => {
      const read = tx.objectStore(attachmentCleanupName).getAll(range, 20) as IDBRequest<AttachmentCleanupIntent[]>;
      return () => read.result;
    });
    if (!pending.length) {
      cleanupCursor.delete(scope);
      return;
    }
    for (const intent of pending) {
      if (!isCurrent() || signal?.aborted) return;
      cleanupCursor.set(scope, intent.key);
      if (!connected.has(intent.account)) continue;
      let complete = false;
      try {
        complete = intent.uploadKey
          ? await revokeMailDraftAttachmentKey(intent.account, intent.draft, intent.uploadKey, signal)
          : await discardMailDraftAttachments(intent.account, intent.draft, signal);
      } catch (error) {
        // Old servers have no staging endpoint and hence no staged originals.
        complete = isMailStagingUnavailable(error);
      }
      if (!isCurrent() || signal?.aborted) return;
      if (complete) {
        await draftTransaction('readwrite', attachmentCleanupName, (tx) => {
          tx.objectStore(attachmentCleanupName).delete(intent.key);
          return () => undefined;
        });
      }
    }
    if (pending.length < 20) cleanupCursor.delete(scope);
  } finally {
    cleanupRunning.delete(scope);
  }
}

function deleteMailboxDrafts(
  tx: IDBTransaction,
  range: IDBKeyRange,
  shouldRemove: (mailbox: string) => boolean,
  before: number,
  isCurrent: () => boolean,
): void {
  const cursorRequest = tx.objectStore(indexName).openCursor(range);
  cursorRequest.onsuccess = () => {
    if (!isCurrent()) { tx.abort(); return; }
    const cursor = cursorRequest.result;
    if (!cursor) return;
    const key = cursor.primaryKey;
    const row = cursor.value as MailDraftIndexRow;
    if (Array.isArray(key) && key.length === 3 &&
      typeof key[1] === 'string' && typeof key[2] === 'string' &&
      shouldRemove(key[1]) && row.updatedAt <= before) {
      tx.objectStore(storeName).delete(key);
      cursor.delete();
    }
    cursor.continue();
  };
}

/** Reconcile only actual successful directory reads. A durable freshness
 * record in the same transaction prevents old responses and late writes
 * (including writes from another tab) from recreating removed mailboxes.
 * Desktop's old draft keys lack a server ID, so only web can sweep absent
 * identities; desktop records the verified server directory but never sweeps
 * another server's legacy rows. No provider requests or body reads. */
function clearEmergencyMailDrafts(predicate: (identity: EmergencyDraftIdentity) => boolean): void {
  if (typeof sessionStorage === 'undefined') return;
  try { clearEmergencyDrafts(sessionStorage, predicate); } catch { /* Storage unavailable. */ }
}

export async function removeUnboundMailDrafts(
  owner: string,
  connectedMailboxes: readonly string[],
  directoryStartedAt: number,
  isCurrent: () => boolean,
): Promise<void> {
  const key = directoryKey(owner);
  if (!key || !isCurrent()) return;
  const connected = new Set(connectedMailboxes);
  await draftTransaction('readwrite', [storeName, indexName, directoryName], (tx) => {
    const directory = tx.objectStore(directoryName);
    const read = directory.get(key) as IDBRequest<VerifiedMailboxDirectory | undefined>;
    read.onsuccess = () => {
      if (!isCurrent()) { tx.abort(); return; }
      const previous = read.result;
      if (previous && previous.checkedAt >= directoryStartedAt) return;
      const disconnected = Object.fromEntries(Object.entries(previous?.disconnected ?? {})
        .filter(([, removedAt]) => removedAt >= directoryStartedAt));
      directory.put({ checkedAt: directoryStartedAt, connected: [...connected], disconnected }, key);
      if (!isDesktopRuntime() && ['http:', 'https:'].includes(globalThis.location?.protocol ?? '')) {
        const normalizedOwner = owner.trim().toLowerCase();
        const range = IDBKeyRange.bound([normalizedOwner], [normalizedOwner, []]);
        deleteMailboxDrafts(tx, range, (mailbox) => !connected.has(mailbox), directoryStartedAt, isCurrent);
        clearEmergencyMailDrafts(({ scope, mailbox }) =>
          scope === getActiveCacheScopeKey() && !connected.has(mailbox));
      }
    };
    return () => undefined;
  });
}

/** Exact identity returned by a successful disconnect. The local copy,
 * including pending-send metadata, is removed; the server's durable send
 * ledger and Gmail objects are untouched. */
export async function removeDisconnectedMailboxDrafts(
  owner: string,
  mailbox: string,
  isCurrent: () => boolean,
): Promise<void> {
  const key = directoryKey(owner);
  if (!key || !mailbox || !isCurrent()) return;
  const scope = [owner.trim().toLowerCase(), mailbox];
  const confirmedAt = Date.now();
  await draftTransaction('readwrite', [storeName, indexName, directoryName], (tx) => {
    const directory = tx.objectStore(directoryName);
    const read = directory.get(key) as IDBRequest<VerifiedMailboxDirectory | undefined>;
    read.onsuccess = () => {
      if (!isCurrent()) { tx.abort(); return; }
      const previous = read.result;
      // A newer verified reconnect must not be undone by a late cleanup.
      if (previous && previous.checkedAt > confirmedAt && previous.connected?.includes(mailbox)) return;
      directory.put({
        ...previous,
        checkedAt: previous?.checkedAt ?? 0,
        disconnected: { ...previous?.disconnected, [mailbox]: confirmedAt },
      }, key);
      const range = IDBKeyRange.bound(scope, [...scope, []]);
      deleteMailboxDrafts(tx, range, (id) => id === mailbox, confirmedAt, isCurrent);
      clearEmergencyMailDrafts((i) => i.scope === getActiveCacheScopeKey() && i.mailbox === mailbox);
    };
    return () => undefined;
  });
}

// Scope keys by both the signed-in workspace account and the connected mailbox.
export function localMailDraftStore(owner: string, mailbox: string) {
  const scope = [owner.trim().toLowerCase(), mailbox];
  const key = (id: string) => [...scope, id];
  function transaction<T>(
    mode: IDBTransactionMode,
    stores: string | string[],
    work: (tx: IDBTransaction) => () => T,
  ): Promise<T> {
    if (!scope.every(Boolean)) return Promise.reject(new Error('Missing local draft scope'));
    return draftTransaction(mode, stores, work);
  }

  const range = () => IDBKeyRange.bound(scope, [...scope, '\uffff']);
  return {
    async listIndex(): Promise<MailDraftIndexRow[]> {
      const rows = await transaction<MailDraftIndexRow[]>('readonly', indexName, (tx) => {
        const request = tx.objectStore(indexName).getAll(range()) as IDBRequest<MailDraftIndexRow[]>;
        return () => request.result;
      });
      return rows.sort((a, b) => b.updatedAt - a.updatedAt);
    },
    async listPending(): Promise<MailDraftIndexRow[]> {
      return transaction('readonly', indexName, (tx) => {
        const request = tx.objectStore(indexName).index(sendIndexName).getAll(range()) as IDBRequest<MailDraftIndexRow[]>;
        return () => request.result;
      });
    },
    async getIndex(id: string): Promise<MailDraftIndexRow | undefined> {
      return transaction('readonly', indexName, (tx) => {
        const request = tx.objectStore(indexName).get(key(id)) as IDBRequest<MailDraftIndexRow | undefined>;
        return () => request.result;
      });
    },
    async get(id: string): Promise<StoredMailDraft | undefined> {
      return transaction('readonly', storeName, (tx) => {
        const request = tx.objectStore(storeName).get(key(id)) as IDBRequest<StoredMailDraft | undefined>;
        return () => request.result;
      });
    },
    async findReply(thread: string, message: string, isReserved?: (key: string) => boolean) {
      // Inspect one mailbox snapshot, including drafts saved by another window.
      // Older indexes lack a source id. Verify candidates against the saved original.
      return transaction('readonly', [indexName, storeName], (tx) => {
        let match: StoredMailDraft | 'multiple' | undefined;
        let pending = false;
        let needsReservationCheck = false;
        const rows = tx.objectStore(indexName).getAll(range()) as IDBRequest<MailDraftIndexRow[]>;
        rows.onsuccess = () => {
          for (const row of rows.result) {
            if (row.kind !== 'reply' || row.thread !== thread || row.temporary ||
                (row.accountId && row.accountId !== mailbox) ||
                (row.sourceMessageId && row.sourceMessageId !== message)) continue;
            const read = tx.objectStore(storeName).get(key(row.id)) as IDBRequest<StoredMailDraft | undefined>;
            read.onsuccess = () => {
              const saved = read.result;
              if (!saved || saved.id !== row.id || saved.updatedAt !== row.updatedAt) {
                tx.abort();
                return;
              }
              const spec = saved.composer;
              if (saved.temporary || spec.temporary || spec.kind !== 'reply' ||
                  spec.accountId !== mailbox || spec.thread !== thread ||
                  (spec.localDraftMailbox && spec.localDraftMailbox !== mailbox) ||
                  (spec.localDraftId && spec.localDraftId !== row.id) ||
                  spec.original?.id !== message || (spec.sourceMessageId && spec.sourceMessageId !== message)) return;
              // An admitted future reservation has left Drafts. Unknown,
              // in-flight or elapsed intents must still protect the reply.
              if (row.scheduledAt && row.sendIntent && spec.retryPayload?.scheduledAt &&
                  spec.retryPayload.requestKey === row.sendIntent) {
                if (!isReserved) {
                  needsReservationCheck = true;
                  return;
                }
                if (isReserved(row.sendIntent)) return;
              }
              if (row.sendIntent || spec.retryPayload) pending = true;
              else if (spec.draft) match = match ? 'multiple' : saved;
            };
          }
        };
        return (): StoredMailDraft | 'multiple' | 'pending' | 'check-reservation' | undefined =>
          match ?? (pending ? 'pending' : needsReservationCheck ? 'check-reservation' : undefined);
      });
    },
    async update(id: string, apply: (previous?: StoredMailDraft) => StoredMailDraft | undefined): Promise<(MailDraftIndexRow & { cleanupPending?: boolean }) | undefined> {
      const directoryScope = directoryKey(owner);
      return transaction('readwrite', [storeName, indexName, directoryName, attachmentCleanupName], (tx) => {
        const store = tx.objectStore(storeName);
        let projection: (MailDraftIndexRow & { cleanupPending?: boolean }) | undefined;
        const write = () => {
          const request = store.get(key(id)) as IDBRequest<StoredMailDraft | undefined>;
          request.onsuccess = () => {
            const next = apply(request.result);
            if (next) {
              const index = indexDraft(next, scope);
              projection = index;
              // Record selected-file removals and sender changes in the same
              // transaction as the saved edit. A crash cannot erase the only
              // copy of a server cleanup intent.
              const before = request.result?.composer;
              const oldAccount = before?.accountId;
              if (directoryScope && oldAccount && !before?.retryPayload) {
                const nextKeys = new Set(next.composer.accountId === oldAccount
                  ? (next.composer.draft?.localAttachments ?? []).map(({ id }) => id)
                  : []);
                for (const item of before?.draft?.localAttachments ?? []) {
                  if (!nextKeys.has(item.id)) {
                    recordAttachmentCleanup(tx, directoryScope, oldAccount, id, item.id);
                    projection = { ...index, cleanupPending: true };
                  }
                }
              }
              store.put(next, key(id));
              tx.objectStore(indexName).put(index, key(id));
            }
          };
        };
        if (!directoryScope) write();
        else {
          const read = tx.objectStore(directoryName).get(directoryScope) as IDBRequest<VerifiedMailboxDirectory | undefined>;
          read.onsuccess = () => {
            const current = read.result;
            if (current?.disconnected?.[mailbox] ||
                (current?.connected && !current.connected.includes(mailbox))) return;
            write();
          };
        }
        return () => projection;
      });
    },
    async removeIf(id: string, matches: (previous: MailDraftIndexRow) => boolean, discardAttachments = false): Promise<boolean> {
      let removed = false;
      const identity = directoryKey(owner);
      return transaction('readwrite', [storeName, indexName, attachmentCleanupName], (tx) => {
        const store = tx.objectStore(storeName);
        const index = tx.objectStore(indexName);
        const request = index.get(key(id)) as IDBRequest<MailDraftIndexRow | undefined>;
        request.onsuccess = () => {
          if (request.result && matches(request.result)) {
            removed = true;
            const account = request.result.accountId ?? mailbox;
            if (discardAttachments && identity && account && !request.result.sendIntent) {
              recordAttachmentCleanup(tx, identity, account, id);
            }
            store.delete(key(id));
            index.delete(key(id));
          }
        };
        return () => removed;
      });
    },
  };
}
