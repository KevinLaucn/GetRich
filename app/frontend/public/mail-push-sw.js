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
  if (kind === 'chat') {
    return typeof path === 'string' && (chatConversation.test(path) || safeConnectionConversation(path))
      ? path : chatInbox;
  }
  if (kind === 'task') return typeof path === 'string' && taskDetail.test(path) ? path : tasksRoot;
  return typeof path === 'string' && (mailThread.test(path) || path === mailSettings || path === mailSent)
    ? path : defaultPath;
}

const notificationId = /^[a-f0-9]{32}$/;
const validBinding = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const receiptKey = (id, binding) => validBinding(binding) ? binding + ':' + id : id;

function mailboxMatches(owner, kind, scope) {
  if (owner.state !== 'current' || kind !== 'mail' || scope === 'system') return true;
  const filter = [...owner.flags].find(flag => flag.startsWith('mail-scope:'));
  return !filter || (validBinding(scope) && filter === 'mail-scope:' + scope);
}

// Preview can be disabled after a push was queued. Keep the event category
// without reusing a sender, subject or account name from the old payload.
function redactedCopy(kind, message) {
  if (kind === 'task') return ['任务提醒', '您有一条新的任务提醒。'];
  if (kind === 'chat') return ['收到新私信', '您有一条新私信。'];
  switch (message?.mailNotice) {
    case 'send_failed': return ['邮件未发送', '请在邮件的发送记录中查看。'];
    case 'mutation_failed': return ['邮件操作未全部完成', '请刷新邮件并核对实际状态。'];
    case 'disconnected': return ['邮箱授权已断开', '请到邮箱设置重新授权。'];
    case 'sync_failed': return ['邮件同步失败', '请到邮箱设置查看同步状态。'];
    case 'send_unconfirmed': return ['发件核对尚未完成', '请先核对发送记录，避免重复发送。'];
    case 'health': return ['邮件服务需要处理', '请到邮箱设置查看。'];
    case 'recovered': {
      const count = Number(/^已同步 ([1-9][0-9]{0,3}) 封离线期间的新邮件。$/u.exec(message.body)?.[1]);
      return ['邮件同步恢复', count >= 4 && count <= 1000
        ? `已同步 ${count} 封离线期间的新邮件。` : '请前往收件箱查看新邮件。'];
    }
    default: return ['收到新邮件', '您有一封新邮件。'];
  }
}

// A push can arrive after logout or device reassignment. No page session or
// credentials are copied into the worker. Only a matching header permits
// preview content or a detail link, including when the notification is clicked.
async function checkBinding(binding) {
  const unknown = { state: 'unknown' };
  if (!validBinding(binding)) return unknown;
  try {
    const response = await fetch('/api/account/mail-push', {
      method: 'HEAD', mode: 'same-origin', credentials: 'same-origin',
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    const current = response.headers.get('X-GetRich-Push-Binding');
    if (!response.ok || !validBinding(current)) return unknown;
    if (current !== binding) return { state: 'different' };
    const policy = response.headers.get('X-GetRich-Push-Policy');
    if (!policy) return unknown;
    return { state: 'current', flags: new Set(policy.split(' ')) };
  } catch { return unknown; }
}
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

// When storage is blocked, suppress retries for this worker's lifetime only.
// Foreground claims still require a durable receipt before the page takes over.
const transientReceipts = new Map();
async function reservePush(id) {
  if (transientReceipts.get(id) > Date.now()) return false;
  try {
    return await reserveAlert(id);
  } catch {
    if (transientReceipts.get(id) > Date.now()) return false;
    if (transientReceipts.size >= 512) transientReceipts.delete(transientReceipts.keys().next().value);
    transientReceipts.set(id, Date.now() + receiptLifetime);
    return true;
  }
}

self.addEventListener('message', (event) => {
  const { type, id } = event.data ?? {};
  if (!['mail-alert-claim','mail-alert-release','mail-alert-commit'].includes(type) || typeof id !== 'string' ||
      !notificationId.test(id) || !event.source?.url || !event.ports[0]) return;
  const url = new URL(event.source.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith('/app/')) return;
  event.waitUntil(reserveAlert(receiptKey(id,event.data.binding),type.slice('mail-alert-'.length)).then(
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
    const kind = ['chat', 'task'].includes(message.kind) ? message.kind : 'mail';
    const mailScope = kind !== 'mail' ? undefined : testId || message.mailScope === 'system'
      ? 'system' : validBinding(message.mailScope) ? message.mailScope : undefined;
    const suppressed = owner => owner.state === 'different' || (owner.state === 'current' &&
      (!owner.flags.has('enabled') || (!testId && !owner.flags.has(kind)) || !mailboxMatches(owner, kind, mailScope)));
    let owner = await checkBinding(message.binding);
    if (suppressed(owner)) return;
    const id = !testId && typeof message.notificationId === 'string' && notificationId.test(message.notificationId)
      ? receiptKey(message.notificationId, message.binding) : null;
    if (id) {
      let claimed = await reservePush(id);
      if (claimed === 'pending') {
        await new Promise((resolve) => setTimeout(resolve,reservationLifetime));
        // The foreground page can sign out while we wait for its receipt.
        owner = await checkBinding(message.binding);
        if (suppressed(owner)) return;
        claimed = await reservePush(id);
      }
      if (claimed !== true) return;
    }
    const verified = owner.state === 'current';
    const preview = verified && (testId || owner.flags.has('preview'));
    const [fallbackTitle, fallbackBody] = redactedCopy(kind, verified ? message : undefined);
    let outcome = 'displayed';
    try {
      await self.registration.showNotification(
        preview && typeof message.title === 'string' && message.title ? message.title : fallbackTitle,
        {
          body: preview && typeof message.body === 'string' && message.body ? message.body : fallbackBody,
          silent: !verified || !owner.flags.has('sound'),
          tag: testId ? 'mail-push-test' : verified && typeof message.tag === 'string' ? message.tag : 'getrich-' + kind,
          ...(testId ? { renotify: true } : {}),
          data: { path: safePath(verified ? message.path : undefined, kind), kind,
            ...(verified ? { binding: message.binding } : {}), ...(verified && mailScope ? { mailScope } : {}) },
        },
      );
    } catch {
      outcome = 'display_failed';
      transientReceipts.delete(id);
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
  event.waitUntil((async () => {
    const { path, kind, binding, mailScope } = event.notification.data ?? {};
    const owner = await checkBinding(binding);
    if (owner.state === 'different' || !mailboxMatches(owner, kind, mailScope)) return;
    const target = new URL(safePath(owner.state === 'current' ? path : undefined, kind), self.location.origin).href;
    const tabs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = tabs.find(({ url }) => url === target);
    // Preserve an open draft or other working tab.
    if (existing) {
      try { await existing.focus(); return; } catch { /* Closed after enumeration. */ }
    }
    await self.clients.openWindow(target);
  })());
});
