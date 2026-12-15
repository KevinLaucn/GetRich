import { decodeRawMime, maxRawMimeEnvelopeBytes } from './raw-mime.mjs';

const origins = new Map([
  ['us', 'https://api.us.nylas.com'],
  ['eu', 'https://api.eu.nylas.com'],
]);
const webhookStates = new Map([
  ['active', 'active'], ['failing', 'failing'], ['failed', 'failed'], ['pause', 'inactive'],
]);
const mailWebhookEvents = ['message.created', 'message.updated', 'message.deleted'];

export class NylasError extends Error {
  constructor(code, retryAfter) {
    super(code);
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export function createNylasClient(fetcher = fetch) {
  async function request({ region, apiKey }, path, payload, { method, key, binaryLimit, jsonLimit, syncCursor, revokeGrant, messageLookup } = {}) {
    const origin = origins.get(region);
    if (!origin) throw new NylasError('invalid_input');
    let res;
    try {
      res = await fetcher(origin + path, {
        method: method ?? (payload ? 'POST' : 'GET'),
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
        headers: {
          Accept: binaryLimit ? 'application/octet-stream' : 'application/json',
          Authorization: 'Bearer ' + apiKey,
          ...(payload ? { 'Content-Type': 'application/json' } : {}),
          ...(key ? { 'Idempotency-Key': key } : {}),
        },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
      });
    } catch {
      throw new NylasError('provider_unavailable');
    }
    if (!res.ok) {
      if (revokeGrant && res.status === 404) {
        const response = await res.json().catch(() => null);
        if (response?.error?.type === 'grant.not_found') return;
        throw new NylasError('provider_rejected');
      }
      if (messageLookup && res.status === 404) {
        const response = await res.json().catch(() => null);
        // Losing the grant is not evidence that the message was deleted.
        if (response?.error?.type === 'grant.not_found') throw new NylasError('provider_auth');
      }
      throw new NylasError(
        [401, 403].includes(res.status)
          ? 'provider_auth'
          : res.status === 429
            ? 'provider_limit'
            : res.status === 404
              ? 'provider_not_found'
              : res.status === 400 && syncCursor
                ? 'mail_cursor_expired'
                : 'provider_rejected',
        res.status === 429 ? res.headers.get('retry-after') : undefined,
      );
    }
    if (revokeGrant) {
      if (res.status === 204) return;
      // The documented success response is a JSON object containing a request ID.
      const response = await res.json().catch(() => null);
      if (res.status === 200 && typeof response?.request_id === 'string' && response.request_id) return;
      throw new NylasError('invalid_response');
    }
    if (binaryLimit || jsonLimit) {
      const limit = binaryLimit || jsonLimit;
      const chunks = [];
      let size = 0;
      if (!res.body) throw new NylasError('invalid_response');
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > limit) throw new NylasError('mail_size_limit');
        chunks.push(chunk);
      }
      const data = Buffer.concat(chunks);
      if (binaryLimit) return data;
      try { return JSON.parse(data.toString('utf8')); }
      catch { throw new NylasError('invalid_response'); }
    }
    try {
      return await res.json();
    } catch {
      throw new NylasError('invalid_response');
    }
  }

  async function grantDetails(settings, id) {
    const { data } = await request(settings, '/v3/grants/' + encodeURIComponent(id));
    if (data?.id !== id) throw new NylasError('invalid_response');
    const scopes = Array.isArray(data.scope)
      ? [...new Set(data.scope.filter((scope) =>
        typeof scope === 'string' && /^[A-Za-z0-9][A-Za-z0-9:/._-]{0,255}$/.test(scope),
      ))].slice(0, 100)
      : null;
    const timestamp = (value) => Number.isSafeInteger(value) && value > 0 && value < 253402300800
      ? new Date(value * 1000).toISOString() : null;
    return {
      state: data.grant_status === 'valid' ? 'connected' : data.grant_status === 'invalid' ? 'reauthorize' : 'unknown',
      scopes,
      createdAt: timestamp(data.created_at),
      updatedAt: timestamp(data.updated_at),
    };
  }

  async function grantAliases(settings, id) {
    const { data } = await request(
      settings,
      '/v3/grants/' + encodeURIComponent(id) + '?expose_aliases=true',
    );
    if (data?.id !== id) throw new NylasError('invalid_response');
    const primary = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
    const raw = Array.isArray(data.email_aliases) ? data.email_aliases : [];
    const seen = new Set();
    const aliases = [];
    for (const entry of raw) {
      const email = typeof entry === 'string' ? entry.trim().toLowerCase() : '';
      if (!email || email.length > 320 || /[\x00-\x1f\x7f]/.test(email)) continue;
      if (!/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;.]+$/.test(email)) continue;
      if (email === primary || seen.has(email)) continue;
      seen.add(email);
      aliases.push(email);
      if (aliases.length >= 50) break;
    }
    return { aliases };
  }

  const mailboxPath = (grant, resource, params) =>
    '/v3/grants/' + encodeURIComponent(grant) + '/' + resource + '?' + new URLSearchParams(params);

  async function application(settings) {
    const app = (await request(settings, '/v3/applications')).data;
    if (
      typeof app?.application_id !== 'string' ||
      !app.application_id ||
      app.region?.toLowerCase() !== settings.region
    )
      throw new NylasError('invalid_response');
    return {
      applicationId: app.application_id,
      region: settings.region,
      environment: ['sandbox', 'staging', 'production'].includes(app.environment)
        ? app.environment
        : null,
    };
  }
  return {
    application,
    async webhookDestinationStatus(settings, id) {
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id))
        throw new NylasError('invalid_input');
      const result = await request(settings, '/v3/webhooks/' + encodeURIComponent(id));
      const data = result?.data;
      if (data?.id !== id || data.type !== 'webhook' || !Array.isArray(data.trigger_types))
        throw new NylasError('invalid_response');
      return {
        state: webhookStates.get(data.status) ?? 'unknown',
        messageEvents: mailWebhookEvents.filter((event) => data.trigger_types.includes(event)),
      };
    },
    async providerSenderName(settings, account) {
      const target = typeof account?.email === 'string' ? account.email.trim().toLowerCase() : '';
      if (!target || !account?.id) return null;
      const { data } = await request(settings, mailboxPath(account.id, 'messages', {
        in: 'SENT',
        limit: '5',
        select: 'from',
      }));
      if (!Array.isArray(data)) return null;
      for (const message of data) {
        if (!Array.isArray(message?.from)) continue;
        for (const sender of message.from) {
          if (sender?.email?.trim().toLowerCase() !== target) continue;
          const name = typeof sender.name === 'string' ? sender.name.trim() : '';
          if (name && name.length <= 200 && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(name)) {
            return name;
          }
        }
      }
      return null;
    },
    async revokeGrant(settings, id) {
      if (typeof id !== 'string' || !id || id === '.' || id === '..')
        throw new NylasError('invalid_input');
      // A different app can legitimately report grant.not_found for a real grant.
      if ((await application(settings)).applicationId !== settings.applicationId)
        throw new NylasError('application_mismatch');
      await request(settings, '/v3/grants/' + encodeURIComponent(id), undefined, {
        method: 'DELETE', revokeGrant: true,
      });
    },
    contacts(settings, grant, email, source, pageToken) {
      return request(settings, mailboxPath(grant, 'contacts', {
        email, source, limit: '50',
        ...(pageToken ? { page_token: pageToken } : {}),
      }));
    },
    contactPicture(settings, grant, contactId) {
      return request(settings, mailboxPath(grant, 'contacts/' + encodeURIComponent(contactId), {
        profile_picture: 'true',
      }));
    },
    async ownContactPicture(settings, account) {
      const { data } = await request(settings, '/v3/grants/' + encodeURIComponent(account.id));
      if (data?.provider !== 'google' || data.email?.toLowerCase() !== account.email?.toLowerCase() ||
        typeof data.provider_user_id !== 'string' || !/^\d{1,64}$/.test(data.provider_user_id))
        return { data: null };
      // Google's own profile is addressable by its provider user ID even when it is
      // absent from both saved contacts and other contacts. No contacts/me alias.
      return request(settings, mailboxPath(account.id, 'contacts/' + encodeURIComponent(data.provider_user_id), {
        profile_picture: 'true',
      }));
    },
    message(settings, grant, messageId) {
      return request(settings, mailboxPath(grant, 'messages/' + encodeURIComponent(messageId), {
        fields: 'include_basic_headers',
      }), undefined, { messageLookup: true });
    },
    async rawMessage(settings, grant, messageId) {
      const { data } = (await request(settings, mailboxPath(grant, 'messages/' + encodeURIComponent(messageId), {
        fields: 'raw_mime',
      }), undefined, { messageLookup: true, jsonLimit: maxRawMimeEnvelopeBytes })) ?? {};
      if (data?.id !== messageId || data.grant_id !== grant || data.object !== 'message')
        throw new NylasError('invalid_response');
      if (typeof data.raw_mime !== 'string' || !data.raw_mime)
        throw new NylasError('raw_mime_unavailable');
      const decoded = decodeRawMime(data.raw_mime);
      if (decoded.error) throw new NylasError(decoded.error);
      return decoded;
    },
    archiveMessages(settings, grant, { cursor, folder, receivedAfter, queryImap = true } = {}) {
      return request(settings, mailboxPath(grant, 'messages', {
        limit: '10',
        select: 'id,thread_id,from,to,cc,bcc,reply_to,subject,date,snippet,attachments,folders,unread,starred',
        ...(folder ? { in: folder, ...(queryImap ? { query_imap: 'true' } : {}) } : {}),
        ...(receivedAfter ? { received_after: String(receivedAfter) } : {}),
        ...(cursor ? { page_token: cursor } : {}),
      }), undefined, { syncCursor: Boolean(cursor) });
    },
    archiveMessageIds(settings, grant, { cursor, folder } = {}) {
      return request(settings, mailboxPath(grant, 'messages', {
        limit: '200',
        select: 'id',
        ...(folder ? { in: folder, query_imap: 'true' } : {}),
        ...(cursor ? { page_token: cursor } : {}),
      }), undefined, { syncCursor: Boolean(cursor) });
    },
    updateUnread(settings, grant, threadId, unread) {
      return request(settings, mailboxPath(grant, 'threads/' + encodeURIComponent(threadId), {}),
        { unread }, { method: 'PUT' });
    },
    async archiveThread(settings, grant, threadId, inboxFolderId) {
      const { data } = await request(settings, mailboxPath(grant, 'threads/' + encodeURIComponent(threadId), {}));
      const existing = Array.isArray(data?.folders) ? data.folders : [];
      const folders = existing.filter(
        (folder) => folder !== inboxFolderId && folder?.toUpperCase?.() !== 'INBOX',
      );
      return request(settings, mailboxPath(grant, 'threads/' + encodeURIComponent(threadId), {}),
        { folders }, { method: 'PUT' });
    },
    moveThreadToFolder(settings, grant, threadId, folderId) {
      return request(settings, mailboxPath(grant, 'threads/' + encodeURIComponent(threadId), {}),
        { folders: [folderId] }, { method: 'PUT' });
    },
    sendMessage(settings, grant, body, key) {
      return request(settings, mailboxPath(grant, 'messages/send', {}), body, { key });
    },
    downloadAttachment(settings, grant, messageId, attachmentId, binaryLimit) {
      return request(settings, mailboxPath(grant,
        'attachments/' + encodeURIComponent(attachmentId) + '/download', { message_id: messageId }),
        undefined, { binaryLimit });
    },
    folders(settings, grant, pageToken) {
      return request(
        settings,
        mailboxPath(grant, 'folders', {
          select: 'id,attributes,unread_count',
          limit: '15',
          ...(pageToken ? { page_token: pageToken } : {}),
        }),
      );
    },
    thread(settings, grant, id) {
      return request(settings, mailboxPath(grant, 'threads/' + encodeURIComponent(id), {
        select: 'id,subject,unread,starred',
      }));
    },
    inboxThreads(settings, grant, folder, pageToken, filters = {}) {
      return request(
        settings,
        mailboxPath(grant, 'threads', {
          ...(folder ? { in: folder } : {}),
          ...filters,
          limit: '15',
          select:
            'id,subject,snippet,unread,starred,has_attachments,latest_message_received_date,latest_message_sent_date,participants,message_ids',
          ...(pageToken ? { page_token: pageToken } : {}),
        }),
      );
    },
    messageIds(settings, grant, pageToken) {
      return request(
        settings,
        mailboxPath(grant, 'messages', {
          select: 'id',
          // Count metadata only; the interactive message/threads pages stay at 15.
          limit: '200',
          ...(pageToken ? { page_token: pageToken } : {}),
        }),
      );
    },
    threadMessages(settings, grant, threadId, pageToken, { metadataOnly = false } = {}) {
      return request(
        settings,
        mailboxPath(grant, 'messages', {
          thread_id: threadId,
          limit: '15',
          select: 'id,thread_id,from,to,cc,reply_to,subject,date,snippet,attachments,unread,starred,folders' + (metadataOnly ? '' : ',body'),
          ...(pageToken ? { page_token: pageToken } : {}),
        }),
      );
    },
    async callbackRegistered(settings, callback) {
      const data = (await request(settings, '/v3/applications/redirect-uris')).data;
      if (!Array.isArray(data)) throw new NylasError('invalid_response');
      return data.some((entry) => entry?.url === callback);
    },
    authorizationUrl(settings, callback, state, provider, loginHint) {
      const url = new URL('/v3/connect/auth', origins.get(settings.region));
      url.search = new URLSearchParams({
        client_id: settings.applicationId,
        redirect_uri: callback,
        response_type: 'code',
        state,
        ...(provider ? { provider } : {}),
        ...(loginHint ? { login_hint: loginHint } : {}),
        ...(provider === 'imap' ? { options: 'smtp_required' } : {}),
      });
      return url.href;
    },
    async exchange(settings, callback, code, onProfile) {
      const data = await request(settings, '/v3/connect/token', {
        client_id: settings.applicationId,
        client_secret: settings.apiKey,
        redirect_uri: callback,
        grant_type: 'authorization_code',
        code,
      });
      if (typeof data.grant_id !== 'string' || !data.grant_id)
        throw new NylasError('invalid_response');
      if (onProfile) {
        // This token comes only from our authenticated HTTPS code exchange, never a browser
        // input. It supplies optional photo metadata, not authentication or authorization.
        // The callback separately checks its subject/email against GET /grants/{id}.
        let profile = { sub: data.grant_id, email: data.email, captureStatus: 'missing_id_token' };
        try {
          if (typeof data.id_token === 'string' && data.id_token.length < 16384) {
            const claims = JSON.parse(Buffer.from(data.id_token.split('.')[1], 'base64url').toString('utf8'));
            profile = { sub: claims.sub, email: claims.email, picture: claims.picture,
              captureStatus: claims.picture ? 'received' : 'missing_picture' };
          }
        } catch { profile.captureStatus = 'invalid_id_token'; }
        onProfile(profile);
      }
      return data.grant_id;
    },
    grantDetails,
    grantAliases,
    async grantHealth(settings, id) {
      return (await grantDetails(settings, id)).state;
    },
    async probeMailboxRead(settings, id) {
      // Request one identifier only. No message content, sending or read-state change.
      const { data } = await request(settings, mailboxPath(id, 'messages', { limit: '1', select: 'id' }));
      if (!Array.isArray(data)) throw new NylasError('invalid_response');
    },
    async grant(settings, id) {
      const data = (await request(settings, '/v3/grants/' + encodeURIComponent(id))).data;
      return {
        id,
        email: typeof data?.email === 'string' ? data.email : null,
        provider: typeof data?.provider === 'string' ? data.provider : null,
      };
    },
  };
}
