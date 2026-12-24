import type { LiveMailComposerSpec } from './LiveMailComposer';
import { isDesktopRuntime } from '@/lib/platform';

const storeName = 'drafts';
const indexName = 'draft-index';
const sendIndexName = 'pending-intent';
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
  kind: LiveMailComposerSpec['kind'];
  temporary?: boolean;
  subject: string;
  to: string;
  recipientNames?: Record<string, string>;
  bodyPreview: string;
  bodyHasMore: boolean;
  attachmentCount: number;
  sendIntent?: string;
}

function indexDraft(row: StoredMailDraft, scope: readonly string[]): MailDraftIndexRow & { intentLookup?: string[] } {
  const { composer } = row;
  const draft = composer.draft;
  const body = draft?.body ?? '';
  return {
    id: row.id, updatedAt: row.updatedAt,
    accountId: composer.accountId, thread: composer.thread, kind: composer.kind,
    temporary: row.temporary && !composer.retryPayload ? true : undefined, subject: draft?.name ?? '', to: draft?.to ?? '',
    recipientNames: draft?.recipientNames,
    bodyPreview: body.slice(0, previewLimit), bodyHasMore: body.length > previewLimit,
    attachmentCount: (draft?.files?.length ?? 0) + (draft?.localAttachments?.length ?? 0),
    sendIntent: composer.retryPayload?.requestKey,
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
  threadId: string,
  activeDraftId?: string | null,
): MailDraftIndexRow[] {
  return rows.filter(
    (row) =>
      isFormalMailDraft(row) &&
      row.thread === threadId &&
      row.kind !== 'new' &&
      row.id !== activeDraftId,
  );
}

export function projectThreadDraftSummaries(rows: readonly MailDraftIndexRow[]): Map<string, ThreadDraftSummary> {
  const summaries = new Map<string, ThreadDraftSummary>();
  for (const row of rows) {
    if (!row.thread || row.kind === 'new' || !isFormalMailDraft(row)) continue;
    const summary = summaries.get(row.thread);
    if (!summary || summary.latestUpdatedAt < row.updatedAt) {
      summaries.set(row.thread, {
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
    const request = indexedDB.open(databaseName, 2);
    let blocked = false;
    request.onupgradeneeded = ({ oldVersion }) => {
      const database = request.result;
      const tx = request.transaction as IDBTransaction;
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

export interface UnboundMailDraft {
  mailbox: string;
  id: string;
  updatedAt: number;
  subject: string;
  pending: boolean;
}

/**
 * Recovery only: neither the previous opaque mailbox ID nor its address proves
 * that a newly-authorized Google identity owns the previous mailbox. Inspect
 * the signed-in owner's local index; never enumerate another owner's records
 * or return orphan rows to the normal composer/send reconciliation paths.
 */
export function canRecoverUnboundMailDrafts(): boolean {
  // Web IndexedDB is isolated by a real server origin. Tauri uses one WebView
  // origin across server profiles and the legacy keys contain no server ID.
  // Never enumerate or export orphan data from this ambiguous namespace.
  return !isDesktopRuntime() && ['http:', 'https:'].includes(globalThis.location?.protocol ?? '');
}

export async function listUnboundMailDrafts(
  owner: string,
  connectedMailboxes: readonly string[],
): Promise<UnboundMailDraft[]> {
  if (!canRecoverUnboundMailDrafts()) throw new Error('旧本机草稿缺少可验证的服务器归属。');
  const normalizedOwner = owner.trim().toLowerCase();
  if (!normalizedOwner) throw new Error('Missing local draft owner');
  const connected = new Set(connectedMailboxes);
  return draftTransaction('readonly', indexName, (tx) => {
    const rows: UnboundMailDraft[] = [];
    // IndexedDB orders strings before array keys, so this range contains all
    // [owner, mailbox, draft] keys for exactly this owner, including Unicode.
    const range = IDBKeyRange.bound([normalizedOwner], [normalizedOwner, []]);
    const cursorRequest = tx.objectStore(indexName).openCursor(range);
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) return;
      const key = cursor.primaryKey;
      if (Array.isArray(key) && key.length === 3 &&
          key[0] === normalizedOwner && typeof key[1] === 'string' &&
          typeof key[2] === 'string' && !connected.has(key[1])) {
        const row = cursor.value as MailDraftIndexRow;
        rows.push({
          mailbox: key[1], id: key[2], updatedAt: row.updatedAt,
          subject: row.subject, pending: Boolean(row.sendIntent),
        });
      }
      cursor.continue();
    };
    return () => rows.sort((a, b) => b.updatedAt - a.updatedAt);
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
    async update(id: string, apply: (previous?: StoredMailDraft) => StoredMailDraft | undefined): Promise<MailDraftIndexRow | undefined> {
      return transaction('readwrite', [storeName, indexName], (tx) => {
        const store = tx.objectStore(storeName);
        const request = store.get(key(id)) as IDBRequest<StoredMailDraft | undefined>;
        let projection: MailDraftIndexRow | undefined;
        request.onsuccess = () => {
          const next = apply(request.result);
          if (next) {
            projection = indexDraft(next, scope);
            store.put(next, key(id));
            tx.objectStore(indexName).put(projection, key(id));
          }
        };
        return () => projection;
      });
    },
    async removeIf(id: string, matches: (previous: MailDraftIndexRow) => boolean): Promise<boolean> {
      let removed = false;
      return transaction('readwrite', [storeName, indexName], (tx) => {
        const store = tx.objectStore(storeName);
        const index = tx.objectStore(indexName);
        const request = index.get(key(id)) as IDBRequest<MailDraftIndexRow | undefined>;
        request.onsuccess = () => {
          if (request.result && matches(request.result)) {
            removed = true;
            store.delete(key(id));
            index.delete(key(id));
          }
        };
        return () => removed;
      });
    },
  };
}
