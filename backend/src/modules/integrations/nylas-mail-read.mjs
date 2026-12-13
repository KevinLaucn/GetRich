import { createHmac, randomBytes } from 'node:crypto';
import { NylasError } from '../../integrations/nylas/client.mjs';

export const mailReadPaths = new Set(['/mail/accounts', '/mail/inbox', '/mail/thread']);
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

export function createNylasMailReader({ store, client, now }) {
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
      if (folder && typeof folder.id === 'string') return folder.id;
      const following = cursor(page);
      if (!following || following === next) break;
      next = following;
    }
    throw new NylasError(
      attributeName === 'inbox' ? 'mail_inbox_unavailable' : 'mail_folder_unavailable',
    );
  }

  return async (path, query) => {
    const allowed =
      path === '/mail/accounts'
        ? []
        : path === '/mail/thread'
          ? ['account', 'thread', 'cursor']
          : ['account', 'cursor', 'view'];
    if (
      [...query].some(
        ([key, value]) =>
          !allowed.includes(key) ||
          !(key === 'view' ? views.has(value) : /^[a-f0-9]{64}$/.test(value)) ||
          query.getAll(key).length !== 1,
      )
    )
      throw new NylasError('invalid_input');
    const settings = await store.read();
    const accounts = (settings?.accounts ?? []).map((account) => ({
      ...account,
      localId: opaque('account', settings.applicationId, account.id),
    }));
    if (path === '/mail/accounts') {
      return {
        accounts: accounts.map(({ localId, email, provider }) => ({
          id: localId,
          email: text(email, 320),
          provider: text(provider, 30),
        })),
      };
    }
    if (!settings || !accounts.length) throw new NylasError('mail_not_connected');
    const account = accounts.find(({ localId }) => localId === query.get('account'));
    if (!account) throw new NylasError('mail_cursor_expired');
    const scope = opaque('scope', settings.revision, account.localId);
    const next = query.get('cursor');
    if (path === '/mail/inbox') {
      const view = query.get('view') ?? 'inbox';
      const [attribute, filters] = views.get(view);
      const pageKind = 'folder:' + view;
      const previous = next && take(next, pageKind, scope);
      const folder = attribute
        ? (previous?.folder ?? (await findFolder(settings, account.id, attribute)))
        : null;
      const page = await client.inboxThreads(
        settings,
        account.id,
        folder,
        previous?.pageToken,
        filters,
      );
      const threads = rows(page)
        .slice(0, 20)
        .map((thread) => {
          if (typeof thread?.id !== 'string' || !thread.id)
            throw new NylasError('invalid_response');
          return {
            id: keep(opaque('thread', scope, thread.id), {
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
          };
        });
      return { threads, nextCursor: pageHandle(pageKind, scope, cursor(page), { folder }) };
    }

    const thread = query.get('thread');
    const { providerId } = take(thread, 'thread', scope);
    const previous = next && take(next, 'detail', scope, thread);
    const page = await client.threadMessages(settings, account.id, providerId, previous?.pageToken);
    const messages = rows(page)
      .filter((row) => row?.thread_id === providerId && typeof row.id === 'string')
      .slice(0, 20)
      .map((row) => ({
        id: opaque('message', scope, row.id),
        from: addresses(row.from),
        to: addresses(row.to),
        cc: addresses(row.cc),
        subject: text(row.subject, 2048),
        timestamp: timestamp(row.date),
        snippet: text(row.snippet, 512),
        body: text(row.body, 524288),
        truncated: typeof row.body === 'string' && row.body.length > 524288,
        files: Array.isArray(row.attachments)
          ? row.attachments
              .slice(0, 50)
              .filter((entry) => entry?.is_inline !== true && !entry?.content_id)
              .map((entry) => text(entry?.filename, 512))
              .filter(Boolean)
          : [],
      }));
    return { messages, nextCursor: pageHandle('detail', scope, cursor(page), { thread }) };
  };
}
