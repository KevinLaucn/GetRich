import type { LiveMailComposerSpec } from './LiveMailComposer';

const storeName = 'drafts';

export interface StoredMailDraft {
  id: string;
  updatedAt: number;
  composer: LiveMailComposerSpec;
  remote?: { id: string; revision: string };
  remoteEditorId?: string;
  syncedAt?: number;
  syncWarning?: boolean;
}

// Scope keys by both the signed-in workspace account and the connected mailbox.
export function localMailDraftStore(owner: string, mailbox: string) {
  const scope = [owner.trim().toLowerCase(), mailbox];
  const key = (id: string) => [...scope, id];

  async function transaction<T>(
    mode: IDBTransactionMode,
    work: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    if (!scope.every(Boolean)) throw new Error('Missing local draft scope');
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('getrich-mail-drafts', 1);
      request.onupgradeneeded = () => request.result.createObjectStore(storeName);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Local draft storage is blocked'));
    });
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const request = work(tx.objectStore(storeName));
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(tx.error);
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }

  return {
    async list(): Promise<StoredMailDraft[]> {
      const range = IDBKeyRange.bound(scope, [...scope, '\uffff']);
      const rows = await transaction<StoredMailDraft[]>('readonly', (store) => store.getAll(range));
      return rows.sort((a, b) => b.updatedAt - a.updatedAt);
    },
    async put(draft: StoredMailDraft): Promise<void> {
      await transaction('readwrite', (store) => store.put(draft, key(draft.id)));
    },
    async get(id: string): Promise<StoredMailDraft | undefined> {
      return transaction('readonly', (store) => store.get(key(id)));
    },
    async update(id: string, apply: (previous?: StoredMailDraft) => StoredMailDraft | undefined): Promise<void> {
      await transaction('readwrite', (store) => {
        const request = store.get(key(id)) as IDBRequest<StoredMailDraft | undefined>;
        request.onsuccess = () => {
          const next = apply(request.result);
          if (next) store.put(next, key(id));
        };
        return request;
      });
    },
    async remove(id: string): Promise<void> {
      await transaction('readwrite', (store) => store.delete(key(id)));
    },
    async removeIf(id: string, matches: (previous: StoredMailDraft) => boolean): Promise<boolean> {
      let removed = false;
      await transaction('readwrite', (store) => {
        const request = store.get(key(id)) as IDBRequest<StoredMailDraft | undefined>;
        request.onsuccess = () => {
          if (request.result && matches(request.result)) {
            removed = true;
            store.delete(key(id));
          }
        };
        return request;
      });
      return removed;
    },
  };
}
