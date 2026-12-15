import { findRoute, parseQuery } from '../../../../../contracts/http/routes.mjs';
import { projectArchiveSyncStatus, usesFolderArchiveEnumeration } from './nylas-mail-sync.mjs';
import { createHmac, randomBytes } from 'node:crypto';
import { NylasError } from '../../integrations/nylas/client.mjs';
import { sendScopedMail } from './nylas-mail-send.mjs';
import { newestMailNotification } from '../../../../../contracts/mail/notification-content.mjs';
import { isMailThreadId } from '../../../../../contracts/navigation/page-paths.mjs';

export const mailReadPaths = new Set([
  '/mail/accounts',
  '/mail/contact-picture',
  '/mail/inbox',
  '/mail/notification-preview',
  '/mail/thread',
  '/mail/thread-route',
  '/mail/message',
  '/mail/inline-image',
  '/mail/attachment',
  '/mail/raw-message',
  '/mail/unread-count',
  '/mail/total-count',
  '/mail/sync-status',
  '/mail/connection-check',
  '/mail/connection-details',
  '/mail/connection-test',
  '/mail/webhook-status',
  '/mail/aliases',
]);
export const mailWritePaths = new Set([
  '/mail/unread', '/mail/archive', '/mail/spam', '/mail/trash', '/mail/send', '/mail/sender-name', '/mail/signature', '/mail/sender-defaults', '/mail/disconnect',
]);
const views = new Map([
  ['inbox', ['inbox']],
  ['unread', ['inbox', { unread: 'true' }]],
  ['starred', [null, { starred: 'true' }]],
  ['sent', ['sent']],
  ['all', [null]],
  ['archive', ['archive']],
  ['junk', ['junk']],
  ['trash', ['trash']],
]);
const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
const timestamp = (value) =>
  Number.isSafeInteger(value) && value > 0 && value < 253402300800 ? value : null;
const addresses = (values, max = 50) =>
  Array.isArray(values)
    ? values
        .slice(0, max)
        .map((item) => ({ name: text(item?.name, 400), email: text(item?.email, 320) }))
        .filter(({ name, email }) => name || email)
    : [];
function rows(page) {
  if (!Array.isArray(page?.data)) throw new NylasError('invalid_response');
  return page.data;
}
function cursor(page) {
  const value = page?.next_cursor;
  if (value == null || value === '') return '';
  if (typeof value !== 'string' || value.length > 8192) throw new NylasError('invalid_response');
  return value;
}
const inlineMime = new Set(['image/png', 'image/gif', 'image/jpeg', 'image/webp']);
const cleanCid = (value) => typeof value === 'string' ? value.replace(/^<|>$/g, '') : '';
function validImageBytes(mime, bytes) {
  if (mime === 'image/png') return bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
  if (mime === 'image/jpeg') return bytes.subarray(0, 3).toString('hex') === 'ffd8ff';
  if (mime === 'image/gif') return /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('ascii'));
  if (mime === 'image/webp') return bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP';
  return false;
}

function contactImageUrl(data) {
  const encoded = typeof data?.picture === 'string' &&
    data.picture.replace(/^data:image\/(?:png|jpeg|gif|webp);base64,/, '');
  if (!encoded || encoded.length > 512 * 1024 || !/^[A-Za-z0-9+/=]+$/.test(encoded)) return null;
  const bytes = Buffer.from(encoded, 'base64');
  const mime = [...inlineMime].find((type) => validImageBytes(type, bytes));
  return mime ? 'data:' + mime + ';base64,' + bytes.toString('base64') : null;
}

export function createNylasMailApi({ store, client, now, writeEnabled, tracking, sync, archive = sync?.archive, avatars, webhookDestinationId, accountKey, configurePushSource }) {
  const pictures = new Map();
  async function ownPicture(settings, account, scope) {
    if (account.provider !== 'google' || !client.ownContactPicture) return null;
    const key = 'own:' + scope;
    const cached = pictures.get(key);
    if (cached && cached.expires > now()) return cached.pending;
    const pending = (async () => {
      const { data } = await client.ownContactPicture(settings, account);
      const url = contactImageUrl(data);
      return url;
    })().catch(() => {
      pictures.delete(key);
      return null;
    });
    if (pictures.size >= 128) pictures.delete(pictures.keys().next().value);
    pictures.set(key, { pending, expires: now() + 5 * 60_000 });
    return pending;
  }
  async function contactPicture(settings, account, scope, email) {
    const key = scope + ':' + email;
    const cached = pictures.get(key);
    if (cached && cached.expires > now()) return cached.pending;
    const pending = (async () => {
      let sourceError;
      let readable = false;
      for (const source of ['address_book', 'inbox']) {
        let next;
        for (let index = 0; index < 3; index++) {
          let page;
          try {
            page = await client.contacts(settings, account.id, email, source, next);
            readable = true;
          } catch (error) {
            if (!['provider_auth', 'provider_not_found', 'provider_rejected'].includes(error.code)) throw error;
            sourceError = error;
            break;
          }
          // Nylas email filtering can return substring matches. Never use another person's photo.
          for (const contact of rows(page)) {
            if (typeof contact?.id !== 'string' || !contact.emails?.some((item) =>
              typeof item?.email === 'string' && item.email.toLowerCase() === email)) continue;
            let data;
            try {
              ({ data } = await client.contactPicture(settings, account.id, contact.id));
            } catch (error) {
              if (error.code === 'provider_not_found') continue;
              throw error;
            }
            const url = contactImageUrl(data);
            if (url) return { url };
          }
          const following = cursor(page);
          if (!following || following === next) break;
          next = following;
        }
      }
      if (!readable && sourceError) throw sourceError;
      return { url: null };
    })().catch((error) => {
      pictures.delete(key);
      throw error;
    });
    if (pictures.size >= 128) pictures.delete(pictures.keys().next().value);
    pictures.set(key, { pending, expires: now() + 5 * 60_000 });
    return pending;
  }
  const secret = randomBytes(32);
  const opaque = (...parts) =>
    createHmac('sha256', secret).update(JSON.stringify(parts)).digest('hex');
  // Short-lived handles keep provider IDs and cursors server-side. No message data goes in this map.
  const handles = new Map();
  const keep = (id, value) => {
    handles.delete(id);
    handles.set(id, { ...value, expires: now() + 15 * 60_000 });
    if (handles.size > 1000) handles.delete(handles.keys().next().value);
    return id;
  };
  const take = (id, kind, scope, thread) => {
    const value = handles.get(id);
    if (
      !value ||
      value.expires < now() ||
      value.kind !== kind ||
      value.scope !== scope ||
      value.thread !== thread
    )
      throw new NylasError('mail_cursor_expired');
    return value;
  };
  const pageHandle = (kind, scope, value, who) =>
    value ? keep(randomBytes(32).toString('hex'), { kind, scope, pageToken: value, ...who }) : null;
  const threadRefreshes = new Map();
  const refreshingAccounts = new Set();
  const recheckAfter = 60_000;
  const archivePageCursor = (kind, scope, items, who) => items.length > 15
    ? keep(randomBytes(32).toString('hex'), {
      kind, scope, ...who, before: { sortAt: items[14].sortAt, localId: items[14].localId },
    }) : null;

  function refreshStaleThread(settings, account, scope, providerId, syncedAt, force = false) {
    const key = JSON.stringify([scope, providerId]);
    const previous = threadRefreshes.get(key);
    if (previous?.pending) return previous.pending;
    if (!force && (Date.parse(syncedAt) > now() - recheckAfter || previous?.until > now())) return null;
    if (refreshingAccounts.has(scope) || refreshingAccounts.size >= 4 || !archive?.write) return null;
    while (threadRefreshes.size >= 256) {
      const inactive = [...threadRefreshes].find(([, entry]) => !entry.pending);
      if (!inactive) return null;
      threadRefreshes.delete(inactive[0]);
    }
    const observed = new Date(now()).toISOString();
    const state = { until: now() + recheckAfter, pending: null };
    refreshingAccounts.add(scope);
    const pending = Promise.resolve().then(async () => {
      const page = await client.threadMessages(settings, account.id, providerId, undefined, { metadataOnly: true });
      const latest = rows(page).slice(0, 15).filter((row) => row?.thread_id === providerId && typeof row.id === 'string');
      // Metadata only. The body stays untouched unless it is fetched on demand or by the worker.
      // A bounded first page cannot prove that older messages were deleted.
      for (const row of latest) await archive.write(settings, account, row, observed);
    }).catch((error) => {
      const raw = Number(error?.retryAfter);
      if (Number.isFinite(raw) && raw > 0) state.until = Math.max(state.until, now() + Math.min(raw, 1800) * 1000);
    }).finally(() => {
      state.pending = null;
      refreshingAccounts.delete(scope);
    });
    state.pending = pending;
    threadRefreshes.set(key, state);
    return pending;
  }
  async function findFolder(settings, grant, attributeName) {
    let next = '';
    for (let index = 0; index < 5; index++) {
      const page = await client.folders(settings, grant, next);
      const folder = rows(page).find(
        (item) =>
          item?.id &&
          Array.isArray(item.attributes) &&
          item.attributes.some(
            (attribute) =>
              typeof attribute === 'string' && attribute.toLowerCase() === '\\' + attributeName,
          ),
      );
      if (folder && typeof folder.id === 'string') {
        await archive?.saveFolderRoles?.(settings, { id: grant }, [folder]).catch(() => {});
        return folder;
      }
      const following = cursor(page);
      if (!following || following === next) break;
      next = following;
    }
    throw new NylasError(
      attributeName === 'inbox' ? 'mail_inbox_unavailable' : 'mail_folder_unavailable',
    );
  }

  // Share concurrent Inbox metadata requests with the first thread page,
  // but don't persist or cache unread mail counts between refreshes.
  const pendingInboxes = new Map();
  function readInboxFolder(settings, account, scope) {
    let pending = pendingInboxes.get(scope);
    if (!pending) {
      pending = findFolder(settings, account.id, 'inbox').finally(() =>
        pendingInboxes.delete(scope),
      );
      pendingInboxes.set(scope, pending);
    }
    return pending;
  }

  // Gmail labels overlap, so adding folder totals can count one message twice.
  // Keep only the final count in memory, never provider IDs or message contents.
  const mailboxTotals = new Map();
  const totalTtl = 30 * 60_000;
  async function scanMailbox(settings, account) {
    const identities = new Set();
    const seen = new Set();
    const deadline = now() + 25_000;
    let next;
    // Count with ID-only pages; do not prefetch messages, threads or bodies
    // for the interactive list. Publish the count only at a real end cursor.
    for (let index = 0; index < 50 && now() < deadline; index++) {
      const page = await client.messageIds(settings, account.id, next);
      for (const row of rows(page)) {
        if (typeof row?.id !== 'string' || !row.id) throw new NylasError('invalid_response');
        identities.add(row.id);
      }
      next = cursor(page);
      if (!next) return { totalCount: identities.size };
      if (seen.has(next)) break;
      seen.add(next);
    }
    return { totalCount: null };
  }

  function readMailboxTotal(settings, account, scope) {
    const cached = mailboxTotals.get(scope);
    if (cached?.pending) return cached.pending;
    if (cached && now() < cached.expires) return cached.value;
    const pending = scanMailbox(settings, account).then(
      (value) => {
        mailboxTotals.set(scope, { value, expires: now() + (value.totalCount === null ? 60_000 : totalTtl) });
        return value;
      },
      (error) => {
        mailboxTotals.delete(scope);
        throw error;
      },
    );
    if (mailboxTotals.size >= 64) {
      const evictable = [...mailboxTotals].find(([, entry]) => !entry.pending);
      if (evictable) mailboxTotals.delete(evictable[0]);
    }
    mailboxTotals.set(scope, { pending });
    return pending;
  }

  function peekArchiveTotal(settings, account, scope, status) {
    if (status.state === 'complete' && status.lastCompletedAt) return status.syncedCount;
    // Folder-by-folder IMAP coverage is not the same as the account-wide list.
    if (status.lastCompletedAt || usesFolderArchiveEnumeration(account.provider) ||
        typeof client.messageIds !== 'function') return null;
    const cached = mailboxTotals.get(scope);
    if (cached && now() < cached.expires) {
      const total = cached.value?.totalCount;
      return Number.isSafeInteger(total) && total >= status.syncedCount ? total : null;
    }
    if (!cached?.pending && status.state !== 'failed') {
      // Reuse the same ID-only, deduplicated scan as All Mail. Do not make
      // polling wait for mailbox pagination, or launch a scan for each poll.
      void Promise.resolve(readMailboxTotal(settings, account, scope)).catch(() => {
        if (!mailboxTotals.has(scope))
          mailboxTotals.set(scope, { value: { totalCount: null }, expires: now() + 60_000 });
      });
    }
    return null;
  }

  async function readAccounts() {
    const settings = await store.read();
    return {
      settings,
      accounts: (settings?.accounts ?? []).map((account) => ({
        ...account,
        localId: accountKey?.(settings.applicationId, account.id) ?? opaque('account', settings.applicationId, account.id),
      })),
    };
  }

  if (configurePushSource) {
    const inboxes = new Map();
    configurePushSource({
      list: readAccounts,
      async latest(scope) {
        const { accounts } = await readAccounts();
        const selected = accounts.filter(({localId}) => !scope || scope === 'all' || scope === localId);
        return newestMailNotification(await Promise.allSettled(selected.map(async ({localId}) => {
          const { messages } = await handleMailRequest('/mail/notification-preview',new URLSearchParams({account:localId}));
          return {messages,accountId:localId};
        })));
      },
      async inbox(settings, account) {
        const key = JSON.stringify([settings.revision, account.localId]);
        const cached = inboxes.get(key);
        if (cached?.until > now()) return cached.id;
        const { id } = await readInboxFolder(settings, account, key);
        if (inboxes.size >= 128) inboxes.delete(inboxes.keys().next().value);
        inboxes.set(key, { id, until: now() + 5 * 60_000 });
        return id;
      },
    });
  }

  async function handleMailRequest(path, query, input) {
    const route = findRoute(
      mailWritePaths.has(path) || ['/mail/sync-retry', '/mail/resync'].includes(path) ? 'POST' : 'GET',
      '/api/integrations/nylas' + path,
    );
    if (!route || !parseQuery(route, query).success) throw new NylasError('invalid_input');
    const { settings, accounts } = await readAccounts();
    if (path === '/mail/accounts') {
      return {
        accounts: accounts.map(({
          localId, email, provider, senderName, signatureHtml,
          replyTo, aliases, defaultNewSignature, defaultReplySignature,
        }) => ({
          id: localId,
          email: text(email, 320),
          provider: text(provider, 30),
          ...(writeEnabled ? { canWrite: true } : {}),
          ...(writeEnabled && store.disconnectAccount && client.revokeGrant ? { canDisconnect: true } : {}),
          ...(writeEnabled && store.setSenderName ? { canSetSenderName: true } : {}),
          ...(typeof senderName === 'string' ? { senderName: text(senderName, 200) } : {}),
          ...(writeEnabled && typeof signatureHtml === 'string' ? {
            signatureHtml,
            ...(store.setMailboxSignature ? { canSetSignature: true } : {}),
          } : {}),
          ...(writeEnabled && store.setMailboxSenderDefaults && typeof replyTo === 'string' ? {
            replyTo: text(replyTo, 320),
            aliases: Array.isArray(aliases) ? aliases.filter((a) => typeof a === 'string') : [],
            defaultNewSignature: defaultNewSignature !== false,
            defaultReplySignature: defaultReplySignature !== false,
            canSetSenderDefaults: true,
          } : {}),
          ...(tracking ? { canTrack: true } : {}),
        })),
      };
    }
    if (!settings || !accounts.length) throw new NylasError('mail_not_connected');
    if (path === '/mail/thread-route') {
      const id = query.get('thread');
      if (!isMailThreadId(id)) throw new NylasError('invalid_input');
      const entry = await store.resolveThread?.(id);
      const owner = entry && accounts.find((item) => item.id === entry.grant_ref);
      if (!owner) throw new NylasError('provider_not_found');
      const local = await archive?.threadPage?.(settings, owner, entry.external_id).catch(() => null);
      if (local?.messages?.length) return {
        account: owner.localId,
        thread: {
          id, subject: text(local.messages[0].subject, 2048),
          unread: local.messages.some((row) => row.unread === true),
          starred: local.messages.some((row) => row.starred === true),
        },
      };
      const { data } = await client.thread(settings, owner.id, entry.external_id);
      if (data?.id !== entry.external_id) throw new NylasError('provider_not_found');
      return {
        account: owner.localId,
        thread: { id, subject: text(data.subject, 2048), unread: data.unread === true, starred: data.starred === true },
      };
    }
    const account = accounts.find(({ localId }) => localId === query.get('account'));
    if (!account) throw new NylasError('mail_cursor_expired');
    if (path === '/mail/webhook-status') {
      if (!webhookDestinationId) return { state: 'not_configured', messageEvents: [] };
      try {
        // The status is project-wide, not evidence of successful delivery for this mailbox.
        // Only read the deployment's explicit destination; do not fall back to a list.
        return await client.webhookDestinationStatus(settings, webhookDestinationId);
      } catch (error) {
        if (!(error instanceof NylasError)) throw error;
        return { state: 'unavailable', messageEvents: [] };
      }
    }
    if (path === '/mail/disconnect') {
      if (!writeEnabled || !store.disconnectAccount || !client.revokeGrant)
        throw new NylasError('mail_write_disabled');
      const confirmedEmail = typeof input?.confirmEmail === 'string' && input.confirmEmail.trim();
      if (Object.keys(input ?? {}).length !== 1 || !confirmedEmail ||
          confirmedEmail.length > 254 || confirmedEmail.toLowerCase() !== account.email?.toLowerCase())
        throw new NylasError('mail_confirmation_mismatch');
      if (!await store.disconnectAccount(account.id, account.email, () => client.revokeGrant(settings, account.id)))
        throw new NylasError('mail_not_connected');
      return { disconnected: true };
    }
    if (path === '/mail/aliases') {
      if (!client.grantAliases) return { aliases: [], providerSenderName: null };
      try {
        const [{ aliases }, providerSenderName] = await Promise.all([
          client.grantAliases(settings, account.id),
          client.providerSenderName
            ? client.providerSenderName(settings, account).catch(() => null)
            : Promise.resolve(null),
        ]);
        return { aliases, providerSenderName };
      } catch (error) {
        if (error?.code !== 'provider_not_found') throw error;
        return { aliases: [], providerSenderName: null };
      }
    }
    if (path === '/mail/connection-details' || path === '/mail/connection-test') {
      let details;
      try {
        details = await client.grantDetails(settings, account.id);
      } catch (error) {
        if (error?.code !== 'provider_not_found') throw error;
        details = { state: 'reauthorize', scopes: null, createdAt: null, updatedAt: null };
      }
      if (path === '/mail/connection-details') {
        return { ...details, checkedAt: new Date(now()).toISOString() };
      }
      const readable = details.state !== 'reauthorize';
      if (readable) await client.probeMailboxRead(settings, account.id);
      return { state: details.state, readable, checkedAt: new Date(now()).toISOString() };
    }
    if (path === '/mail/connection-check') {
      try {
        return { state: await client.grantHealth(settings, account.id), checkedAt: new Date(now()).toISOString() };
      } catch (error) {
        // A 404 belongs to this grant. Application-level 401/403, network or
        // quota errors do not prove that the user's mailbox authorization expired.
        if (error?.code !== 'provider_not_found') throw error;
        return { state: 'reauthorize', checkedAt: new Date(now()).toISOString() };
      }
    }
    const scope = opaque('scope', settings.revision, account.localId);
    if (path === '/mail/sync-status' || path === '/mail/sync-retry' || path === '/mail/resync') {
      if (!sync && path === '/mail/resync') throw new NylasError('mail_sync_unavailable');
      if (!sync) {
        // Production may run reconciliation in a separate process. Its
        // PostgreSQL checkpoint still invalidates the open lists and threads.
        const checkpoint = path === '/mail/sync-status' && await archive?.status?.(settings, account).catch(() => null);
        if (checkpoint?.state) return projectArchiveSyncStatus(checkpoint);
        return { enabled:false, state:'idle', syncedCount:0, totalCount:null, lastCompletedAt:null };
      }
      const status = await (path === '/mail/resync' ? sync.resync(settings, account)
        : path === '/mail/sync-retry' ? sync.retry(settings, account) : sync.status(settings, account));
      return { ...status, totalCount: peekArchiveTotal(settings, account, scope, status) };
    }
    if (path === '/mail/sender-name') {
      if (!store.setSenderName) throw new NylasError('mail_write_disabled');
      const name = typeof input?.name === 'string' ? input.name.trim() : null;
      if (name === null || Array.from(name).length > 100 || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(input.name))
        throw new NylasError('invalid_sender_name');
      const senderName = await store.setSenderName(account.id, name);
      if (senderName === null) throw new NylasError('mail_not_connected');
      return { senderName };
    }
    if (path === '/mail/signature') {
      if (!writeEnabled || !store.setMailboxSignature || typeof account.signatureHtml !== 'string')
        throw new NylasError('mail_write_disabled');
      const markup = input?.signatureHtml;
      // Treat signature markup as inert private data; the rich-text sanitizer
      // allowlists it at both HTML display and outbound composition.
      if (typeof markup !== 'string' || Buffer.byteLength(markup, 'utf8') > 4096 ||
          /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(markup))
        throw new NylasError('invalid_mail_signature');
      const signatureHtml = await store.setMailboxSignature(account.id, markup.trim());
      if (signatureHtml === null) throw new NylasError('mail_not_connected');
      return { signatureHtml };
    }
    if (path === '/mail/sender-defaults') {
      if (!writeEnabled || !store.setMailboxSenderDefaults)
        throw new NylasError('mail_write_disabled');
      const validEmail = (value) =>
        typeof value === 'string' &&
        value.length <= 320 &&
        !/[\x00-\x1f\x7f]/.test(value) &&
        /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;.]+$/.test(value);
      const replyTo = typeof input?.replyTo === 'string' ? input.replyTo.trim() : '';
      if (replyTo && !validEmail(replyTo)) throw new NylasError('invalid_input');
      const rawAliases = Array.isArray(input?.aliases)
        ? input.aliases
        : Array.isArray(account.aliases)
          ? account.aliases
          : [];
      if (rawAliases.length > 10) throw new NylasError('invalid_input');
      const aliases = [];
      const seen = new Set();
      for (const entry of rawAliases) {
        const clean = typeof entry === 'string' ? entry.trim().toLowerCase() : '';
        if (!clean) continue;
        if (!validEmail(clean)) throw new NylasError('invalid_input');
        if (clean === account.email?.toLowerCase() || seen.has(clean)) continue;
        seen.add(clean);
        aliases.push(clean);
      }
      const defaultNewSignature = input?.defaultNewSignature !== false;
      const defaultReplySignature = input?.defaultReplySignature !== false;
      const saved = await store.setMailboxSenderDefaults(account.id, {
        replyTo,
        aliases,
        defaultNewSignature,
        defaultReplySignature,
      });
      if (!saved) throw new NylasError('mail_not_connected');
      return saved;
    }
    if (path === '/mail/contact-picture') {
      const email = query.get('email')?.toLowerCase();
      if (!email) throw new NylasError('invalid_input');
      const own = email === account.email?.toLowerCase();
      if (own) {
        const liveUrl = await ownPicture(settings, account, scope);
        if (liveUrl) return { url: liveUrl, source: 'provider_profile' };
        const url = await avatars?.profile(settings, account);
        if (url) return { url, source: 'profile' };
      }
      // Google can return an automatically generated initial as a contact photo.
      // Use published brand art before that contact fallback, but never for the mailbox owner.
      if (!own) {
        const url = await avatars?.brand(email);
        if (url) return { url, source: 'brand' };
      }
      let contact;
      try { contact = await contactPicture(settings, account, scope, email); }
      catch (error) {
        if (!avatars) throw error;
      }
      if (contact?.url) return contact;
      return { url: null };
    }
    const resolveThread = async (id) => {
      if (isMailThreadId(id) && store.resolveThread) {
        const entry = await store.resolveThread(id);
        if (!entry || entry.grant_ref !== account.id) throw new NylasError('provider_not_found');
        return { providerId: entry.external_id };
      }
      return take(id, 'thread', scope);
    };
    const resolveMessage = (id, thread) => take(id, 'message', scope, thread);
    const receipts = async (items, byThread) => tracking
      ? tracking.list(settings, account, items.map((item) => item?.id).filter((id) => typeof id === 'string'), byThread)
        .catch(() => new Map())
      : new Map();
    if (path === '/mail/unread') {
      if (typeof input.unread !== 'boolean') throw new NylasError('invalid_mail_input');
      const { providerId } = await resolveThread(input.thread);
      await client.updateUnread(settings, account.id, providerId, input.unread);
      await archive?.patchThread?.(settings, account, providerId, new Date(now()).toISOString(),
        { unread: input.unread }).catch(() => {});
      return { unread: input.unread };
    }
    if (path === '/mail/archive') {
      const { providerId } = await resolveThread(input.thread);
      const { id: inboxFolderId } = await readInboxFolder(settings, account, scope).catch(() => ({ id: 'INBOX' }));
      await client.archiveThread?.(settings, account.id, providerId, inboxFolderId);
      await archive?.patchThread?.(settings, account, providerId, new Date(now()).toISOString(),
        { removeFolder: inboxFolderId }).catch(() => {});
      mailboxTotals.delete(scope);
      return { archived: true };
    }
    if (path === '/mail/spam' || path === '/mail/trash') {
      const { providerId } = await resolveThread(input.thread);
      const restoring = path === '/mail/trash' && input.restore === true;
      const role = path === '/mail/spam' ? 'junk' : restoring ? 'inbox' : 'trash';
      const targetFolder = await findFolder(settings, account.id, role);
      await client.moveThreadToFolder?.(settings, account.id, providerId, targetFolder.id);
      if (restoring) {
        refreshStaleThread(settings, account, scope, providerId, null, true);
      } else {
        const { id: inboxFolderId } = await readInboxFolder(settings, account, scope).catch(() => ({ id: 'INBOX' }));
        await archive?.patchThread?.(settings, account, providerId, new Date(now()).toISOString(),
          { removeFolder: inboxFolderId }).catch(() => {});
      }
      mailboxTotals.delete(scope);
      return path === '/mail/spam' ? { spammed: true } : restoring ? { restored: true } : { trashed: true };
    }
    if (path === '/mail/send') {
      const observed = new Date(now()).toISOString();
      const result = await sendScopedMail({ client, settings, account, input, resolveMessage, now, tracking,
        onSent: archive?.write ? async (row) => {
          if (typeof row?.thread_id !== 'string' || !row.thread_id) return;
          await archive.write(settings, account, row, observed).catch(() => {});
          if (!row.folders?.length) refreshStaleThread(settings, account, scope, row.thread_id, null, true);
        } : undefined });
      mailboxTotals.delete(scope);
      return result;
    }
    const projectMessage = (row, thread, providerThread, status) => ({
      id: keep(opaque('message', scope, row.id), { kind: 'message', scope, thread,
        providerId: row.id, providerThread }),
      from: addresses(row.from),
      to: addresses(row.to),
      cc: addresses(row.cc),
      replyTo: addresses(row.reply_to),
      subject: text(row.subject, 2048),
      timestamp: timestamp(row.date),
      snippet: text(row.snippet, 512),
      // 阅读页保留邮件 HTML；以后 AI 摘要/检索走单独的后端 Clean Messages 路径，
      // 按已授权的邮箱和消息 ID 按需调用，不覆盖正文、不在同步或打开邮件时自动调用。
      // 问题涉及历史报价、引用或签名时，按需补读相关原文，不把清理结果当成完整上下文。
      body: text(row.body, 524288),
      bodyMissing: typeof row.body !== 'string',
      truncated: typeof row.body === 'string' && row.body.length > 524288,
      ...(status ? { tracking: status } : {}),
      attachments: Array.isArray(row.attachments)
        ? row.attachments.slice(0, 50).filter((entry) =>
          typeof entry?.id === 'string' && entry.id && entry.id.length <= 1024 &&
          entry.is_inline !== true && !entry.content_id
        ).map((entry) => ({
          id: opaque('attachment', scope, row.id, entry.id),
          filename: text(entry.filename, 512) || 'attachment',
          contentType: text(entry.content_type, 160) || 'application/octet-stream',
          byteSize: Number.isSafeInteger(entry.size) && entry.size >= 0 ? entry.size : null,
        })) : [],
      files: Array.isArray(row.attachments)
        ? row.attachments.slice(0, 50)
          .filter((entry) => entry?.is_inline !== true && !entry?.content_id)
          .map((entry) => text(entry?.filename, 512)).filter(Boolean)
        : [],
      inlineIds: Array.isArray(row.attachments)
        ? row.attachments.slice(0, 50).map((entry) => cleanCid(entry?.content_id))
          .filter((cid) => /^[\w.@+-]{1,256}$/.test(cid))
        : [],
    });
    if (path === '/mail/unread-count') {
      const { unread_count } = await readInboxFolder(settings, account, scope);
      return {
        unreadCount: Number.isSafeInteger(unread_count) && unread_count >= 0 ? unread_count : null,
      };
    }
    if (path === '/mail/notification-preview') {
      const { id: folder } = await readInboxFolder(settings, account, scope);
      const page = await client.archiveMessages(settings, account.id, { folder, queryImap: false });
      const previews = rows(page).slice(0, 10).flatMap((message) => {
        const date = timestamp(message?.date);
        const id = text(message?.id, 1024);
        if (!id || !date) return [];
        const [from] = addresses(message.from, 1);
        if (from?.email.toLowerCase() === account.email?.toLowerCase()) return [];
        const providerThread = typeof message.thread_id === 'string' && message.thread_id.length <= 1024
          ? message.thread_id
          : '';
        return [{
          providerThread,
          preview: {
            id: opaque('notification-message', account.localId, id),
            timestamp: date,
            sender: from?.name || from?.email || '',
            senderEmail: from?.email || '',
            subject: text(message.subject, 180),
            snippet: text(message.snippet, 240),
          },
        }];
      });
      // Use the same mailbox-scoped local UUIDs as the inbox, even before the
      // user has opened the mail page. Never send the provider thread ID.
      const externalIds = [...new Set(previews.map(({ providerThread }) => providerThread).filter(Boolean))];
      const threadIds = await store.indexThreads?.(account.id, externalIds);
      return {
        messages: previews.map(({ providerThread, preview }) => {
          const threadId = threadIds?.get(providerThread);
          return isMailThreadId(threadId) ? { ...preview, threadId } : preview;
        }),
      };
    }
    if (path === '/mail/total-count') return readMailboxTotal(settings, account, scope);
    const next = query.get('cursor');
    if (path === '/mail/inbox') {
      const view = query.get('view') ?? 'inbox';
      const [attribute, filters] = views.get(view);
      const pageKind = 'folder:' + view;
      const previous = next && take(next, pageKind, scope);
      if (!next || previous?.before) {
        const list = await archive?.listThreads?.(settings, account, view, previous?.before).catch(() => null);
        if (Array.isArray(list)) {
          const items = list.slice(0, 15);
          const statuses = await receipts(items.map((item) => ({ id: item.providerId })), true);
          const threads = items.map((item) => ({
            id: item.localId, subject: text(item.subject, 2048), snippet: text(item.snippet, 512),
            participants: [...new Map(addresses(item.participantLists.flatMap((group) => group ?? []))
              .map((person) => [person.email.toLowerCase() || person.name, person])).values()].slice(0, 8),
            unread: item.unread === true, starred: item.starred === true,
            hasAttachments: item.hasAttachments === true, timestamp: timestamp(item.date), count: item.count,
            ...(statuses.has(item.providerId) ? { tracking: statuses.get(item.providerId) } : {}),
          }));
          return { threads, nextCursor: archivePageCursor(pageKind, scope, list), source: 'archive' };
        }
        if (previous?.before) throw new NylasError('mail_cursor_expired');
      }
      const folder = attribute
        ? (previous?.folder ??
          (
            await (attribute === 'inbox'
              ? readInboxFolder(settings, account, scope)
              : findFolder(settings, account.id, attribute))
          ).id)
        : null;
      const page = await client.inboxThreads(
        settings,
        account.id,
        folder,
        previous?.pageToken,
        filters,
      );
      const items = rows(page).slice(0, 15);
      if (items.some((thread) => typeof thread?.id !== 'string' || !thread.id || thread.id.length > 1024))
        throw new NylasError('invalid_response');
      const durable = await store.indexThreads?.(account.id, items.map(({ id }) => id));
      const statuses = await receipts(items, true);
      const threads = items
        .map((thread) => {
          if (durable && !durable.has(thread.id)) throw new NylasError('invalid_response');
          return {
            id: durable?.get(thread.id) ?? keep(opaque('thread', scope, thread.id), {
              kind: 'thread',
              scope,
              providerId: thread.id,
            }),
            subject: text(thread.subject, 2048),
            snippet: text(thread.snippet, 512),
            participants: addresses(thread.participants, 8),
            unread: thread.unread === true,
            starred: thread.starred === true,
            hasAttachments: thread.has_attachments === true,
            timestamp:
              timestamp(thread.latest_message_received_date) ??
              timestamp(thread.latest_message_sent_date),
            count: Array.isArray(thread.message_ids) ? thread.message_ids.length : null,
            ...(statuses.has(thread.id) ? { tracking: statuses.get(thread.id) } : {}),
          };
        });
      return { threads, nextCursor: pageHandle(pageKind, scope, cursor(page), { folder }) };
    }

    const thread = query.get('thread');
    async function loadScopedMessage(providerId, providerThread) {
      const cached = await archive?.read(settings, account, providerThread, providerId).catch(() => null);
      if (typeof cached?.body === 'string') return cached;
      const observed = new Date(now()).toISOString();
      const { data } = await client.message(settings, account.id, providerId);
      if (data?.id !== providerId || data.thread_id !== providerThread)
        throw new NylasError('provider_not_found');
      if (archive && typeof data.body === 'string') {
        // Store the original request result before the UI projection truncates it.
        await archive.write(settings, account, data, observed).catch(() => {});
      }
      return data;
    }
    if (path === '/mail/raw-message') {
      // The opaque message handle was issued only for a verified account/thread pair.
      const { providerId } = resolveMessage(query.get('message'), thread);
      if (!client.rawMessage) throw new NylasError('raw_mime_unavailable');
      return client.rawMessage(settings, account.id, providerId);
    }
    if (path === '/mail/attachment') {
      const { providerId, providerThread } = resolveMessage(query.get('message'), thread);
      const data = await loadScopedMessage(providerId, providerThread);
      const ref = query.get('attachment');
      const file = Array.isArray(data.attachments) && data.attachments.find((entry) =>
        typeof entry?.id === 'string' && entry.id && entry.id.length <= 1024 &&
        entry.is_inline !== true && !entry.content_id && opaque('attachment', scope, providerId, entry.id) === ref);
      if (!file) throw new NylasError('provider_not_found');
      const limit = 32 * 1024 * 1024;
      if (file.size > limit) throw new NylasError('mail_size_limit');
      return {
        bytes: await client.downloadAttachment(settings, account.id, providerId, file.id, limit),
        filename: text(file.filename, 255) || 'attachment',
      };
    }
    if (path === '/mail/inline-image') {
      const { providerId, providerThread } = resolveMessage(query.get('message'), thread);
      const data = await loadScopedMessage(providerId, providerThread);
      const attachment = Array.isArray(data.attachments) && data.attachments.find((entry) =>
        cleanCid(entry?.content_id) === query.get('cid'));
      const mime = attachment?.content_type?.toLowerCase();
      if (!inlineMime.has(mime) || typeof attachment?.id !== 'string')
        throw new NylasError('provider_not_found');
      const limit = 768 * 1024;
      if (attachment.size > limit) throw new NylasError('mail_size_limit');
      const bytes = await client.downloadAttachment(settings, account.id, providerId, attachment.id, limit);
      if (!validImageBytes(mime, bytes)) throw new NylasError('invalid_response');
      return { url: 'data:' + mime + ';base64,' + bytes.toString('base64') };
    }
    if (path === '/mail/message') {
      const { providerId, providerThread } = resolveMessage(query.get('message'), thread);
      const data = await loadScopedMessage(providerId, providerThread);
      const statuses = await receipts([data], false);
      return { message: projectMessage(data, thread, providerThread, statuses.get(data.id)) };
    }
    const { providerId } = await resolveThread(thread);
    const previous = next && take(next, 'detail', scope, thread);
    if (!next || previous?.before) {
      const local = await archive?.threadPage?.(settings, account, providerId, previous?.before).catch(() => null);
      if (local && (local.messages.length || previous?.before)) {
        const items = local.messages.slice(0, 15);
        const statuses = await receipts(items, false);
        const pending = !next && refreshStaleThread(settings, account, scope, providerId, local.syncedAt);
        return {
          messages: items.map((row) => projectMessage(row, thread, providerId, statuses.get(row.id))),
          nextCursor: archivePageCursor('detail', scope, local.messages, { thread }),
          source: 'archive', ...(pending ? { refreshing: true } : {}),
        };
      }
      if (previous?.before) throw new NylasError('mail_cursor_expired');
    }
    const observed = new Date(now()).toISOString();
    const page = await client.threadMessages(settings, account.id, providerId, previous?.pageToken, {
      metadataOnly: Boolean(archive),
    });
    const items = rows(page)
      .filter((row) => row?.thread_id === providerId && typeof row.id === 'string')
      .slice(0, 15);
    if (archive?.threadPage && archive?.write && !next && items.length) {
      // Do not block the cache miss response on writing metadata. Body requests
      // already fall back per message and can race safely with this observation.
      void (async () => {
        for (const row of items) await archive.write(settings, account, row, observed);
      })().catch(() => {});
    }
    const statuses = await receipts(items, false);
    const messages = items.map((row) => projectMessage(row, thread, providerId, statuses.get(row.id)));
    return { messages, nextCursor: pageHandle('detail', scope, cursor(page), { thread }) };
  }
  return handleMailRequest;
}
