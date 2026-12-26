const mailThread = /^\/app\/mail\?thread=[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const chatConversation = /^\/app\/chat\?conversation=[A-Za-z0-9_.:-]+$/;
function safeConnectionConversation(path) {
  const prefix = '/app/chat?conversation=';
  if (!path.startsWith(prefix) || path.length > 1800 || /[&#\s]/.test(path)) return false;
  // Strictly one local query parameter; decode the thread as an opaque value.
  // A UUID connection ID cannot be mistaken for a legacy provider account ID.
  const value = path.slice(prefix.length);
  if (!/^[A-Za-z0-9_.~!$'()*+,:;%\-]+$/.test(value)) return false;
  try {
    const decoded = decodeURIComponent(value.replace(/\+/g, ' '));
    return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}:[^\u0000-\u001f\u007f]{1,512}$/i.test(decoded);
  } catch { return false; }
}
const taskDetail = /^\/app\/tasks(?:\?task=[A-Za-z0-9-]+)?$/;
const chatInbox = '/app/chat';
const tasksRoot = '/app/tasks';
const mailSettings = '/app/settings/mail';
const mailSent = '/app/mail?tab=sent';
const defaultPath = '/app/mail';
function safePath(path, kind) {
  if (typeof path === 'string') {
    if (
      mailThread.test(path) ||
      chatConversation.test(path) ||
      safeConnectionConversation(path) ||
      taskDetail.test(path) ||
      path === chatInbox ||
      path === mailSettings ||
      path === mailSent
    ) {
      return path;
    }
  }
  if (kind === 'chat') return chatInbox;
  if (kind === 'task') return tasksRoot;
  return defaultPath;
}

const notificationId = /^[a-f0-9]{32}$/;
const receiptLifetime = 40 * 60_000;
const reservationLifetime = 1250;
let ledger;
function receiptLedger() {
  ledger ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('getrich-mail-alerts', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('receipts', {keyPath:'id'}).createIndex('expires','expires');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch((error) => { ledger = undefined; throw error; });
  return ledger;
}

async function reserveAlert(id, mode = 'push') {
  const database = await receiptLedger();
  return new Promise((resolve, reject) => {
    const tx = database.transaction('receipts','readwrite');
    const entries = tx.objectStore('receipts');
    let won = true;
    {
      const when = Date.now();
      const get = entries.get(id);
      get.onsuccess = () => {
        const previous = get.result;
        if (mode === 'release' || mode === 'clear') {
          if (mode === 'clear' || previous?.pending) entries.delete(id);
        } else if (mode === 'commit') {
          if (previous?.pending) entries.put({id,expires:when+receiptLifetime});
        } else if (mode === 'push' && previous?.pending && previous.expires > when) {
          won = 'pending';
        } else {
          won = !previous || previous.expires <= when;
          if (won) entries.put({id,expires:when+(mode==='claim' ? reservationLifetime : receiptLifetime),
            pending:mode==='claim'});
        }
      };
      const expired = entries.index('expires').openKeyCursor(IDBKeyRange.upperBound(when));
      expired.onsuccess = () => {
        const cursor = expired.result;
        if (cursor) { if (cursor.primaryKey !== id) entries.delete(cursor.primaryKey); cursor.continue(); }
      };
    }
    tx.oncomplete = () => resolve(won);
    tx.onabort = () => reject(tx.error);
  });
}

self.addEventListener('message', (event) => {
  const { type, id } = event.data ?? {};
  if (!['mail-alert-claim','mail-alert-release','mail-alert-commit'].includes(type) || typeof id !== 'string' ||
      !notificationId.test(id) || !event.source?.url || !event.ports[0]) return;
  const url = new URL(event.source.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith('/app/')) return;
  event.waitUntil(reserveAlert(id,type.slice('mail-alert-'.length)).then(
    (claimed) => event.ports[0].postMessage(claimed),
    () => event.ports[0].postMessage(null),
  ));
});

self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));

self.addEventListener('push', (event) => {
  let message = {};
  try { message = event.data?.json() ?? {}; } catch { /* generic notification */ }
  const testId = typeof message.testId === 'string' &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(message.testId) ? message.testId : null;
  event.waitUntil((async () => {
    const id = !testId && typeof message.notificationId === 'string' && notificationId.test(message.notificationId)
      ? message.notificationId : null;
    if (id) {
      let claimed = await reserveAlert(id).catch(() => true);
      if (claimed === 'pending') {
        await new Promise((resolve) => setTimeout(resolve,reservationLifetime));
        claimed = await reserveAlert(id).catch(() => true);
      }
      if (claimed !== true) return;
    }
    const kind = message.kind === 'chat' ? 'chat' : 'mail';
    const fallbackTitle = kind === 'chat' ? '收到新私信' : '收到新邮件';
    const fallbackBody = kind === 'chat' ? '您有一条新私信。' : '您有一封新邮件。';
    let outcome = 'displayed';
    try {
      await self.registration.showNotification(
        typeof message.title === 'string' && message.title ? message.title : fallbackTitle,
        {
          body: typeof message.body === 'string' && message.body ? message.body : fallbackBody,
          tag: testId ? 'mail-push-test' : typeof message.tag === 'string' ? message.tag : 'getrich-' + kind,
          ...(testId ? { renotify: true } : {}),
          data: { path: safePath(message.path, kind), kind },
        },
      );
    } catch {
      outcome = 'display_failed';
      if (id) await reserveAlert(id,'clear').catch(() => {});
    }
    if (!testId) return;
    const tabs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const tab of tabs) {
      const url = new URL(tab.url);
      if (url.origin === self.location.origin && url.pathname.startsWith('/app/')) {
        tab.postMessage({ type: 'mail-push-test-result', testId, outcome });
      }
    }
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(safePath(event.notification.data?.path, event.notification.data?.kind), self.location.origin).href;
  event.waitUntil((async () => {
    const tabs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = tabs.find(({ url }) => url === target);
    // Preserve an open draft or other working tab.
    if (existing) await existing.focus();
    else await self.clients.openWindow(target);
  })());
});
