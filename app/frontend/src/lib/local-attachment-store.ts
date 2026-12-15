const storeName = 'attachments';

export interface LocalAttachmentUploadEntry {
  id: string;
  file: Blob;
}

export interface LocalAttachmentRef {
  id: string;
  name: string;
}

export interface LocalAttachmentStore {
  storeLocalAttachments: (entries: LocalAttachmentUploadEntry[]) => Promise<void>;
  removeLocalAttachments: (entries: Array<Pick<LocalAttachmentRef, 'id'>>) => Promise<void>;
  readLocalAttachment: (entry: Pick<LocalAttachmentRef, 'id'>) => Promise<Blob>;
  downloadLocalAttachment: (entry: LocalAttachmentRef) => Promise<void>;
}

export function createLocalAttachmentStore(databaseName: string): LocalAttachmentStore {
  async function transaction<T = void>(
    mode: IDBTransactionMode,
    work: (store: IDBObjectStore) => IDBRequest<T> | void,
  ): Promise<T> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(storeName);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Local attachment storage is blocked'));
    });
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const request = work(tx.objectStore(storeName));
        tx.oncomplete = () => resolve((request ? request.result : undefined) as T);
        tx.onabort = () => reject(tx.error);
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }

  function storeLocalAttachments(entries: LocalAttachmentUploadEntry[]): Promise<void> {
    if (!entries.length) return Promise.resolve();
    return transaction('readwrite', (store) => {
      for (const { id, file } of entries) store.put(file, id);
    });
  }

  function removeLocalAttachments(entries: Array<Pick<LocalAttachmentRef, 'id'>>): Promise<void> {
    if (!entries.length) return Promise.resolve();
    return transaction('readwrite', (store) => {
      for (const { id } of entries) store.delete(id);
    });
  }

  async function readLocalAttachment(entry: Pick<LocalAttachmentRef, 'id'>): Promise<Blob> {
    const blob = await transaction<Blob | undefined>('readonly', (store) => store.get(entry.id));
    if (!blob) throw new Error('Attachment not found');
    return blob;
  }

  async function downloadLocalAttachment(entry: LocalAttachmentRef): Promise<void> {
    const blob = await readLocalAttachment(entry);
    downloadAttachmentBlob(blob, entry.name);
  }
  return { storeLocalAttachments, removeLocalAttachments, readLocalAttachment, downloadLocalAttachment };
}

export function downloadAttachmentBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
