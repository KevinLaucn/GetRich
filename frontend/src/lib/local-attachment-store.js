const storeName = 'attachments';

export function createLocalAttachmentStore(databaseName) {
  async function transaction(mode, work) {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(storeName);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Local attachment storage is blocked'));
    });
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const request = work(tx.objectStore(storeName));
        tx.oncomplete = () => resolve(request?.result);
        tx.onabort = () => reject(tx.error);
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }

  function storeLocalAttachments(entries) {
    if (!entries.length) return Promise.resolve();
    return transaction('readwrite', (store) => {
      for (const { id, file } of entries) store.put(file, id);
    });
  }

  function removeLocalAttachments(entries) {
    if (!entries.length) return Promise.resolve();
    return transaction('readwrite', (store) => {
      for (const { id } of entries) store.delete(id);
    });
  }

  async function readLocalAttachment(entry) {
    const blob = await transaction('readonly', (store) => store.get(entry.id));
    if (!blob) throw new Error('Attachment not found');
    return blob;
  }

  async function downloadLocalAttachment(entry) {
    const blob = await readLocalAttachment(entry);
    downloadAttachmentBlob(blob, entry.name);
  }
  return { storeLocalAttachments, removeLocalAttachments, readLocalAttachment, downloadLocalAttachment };
}

export function downloadAttachmentBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
