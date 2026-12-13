const origins = new Map([
  ['us', 'https://api.us.nylas.com'],
  ['eu', 'https://api.eu.nylas.com'],
]);

export class NylasError extends Error {
  constructor(code, retryAfter) {
    super(code);
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export function createNylasClient(fetcher = fetch) {
  async function request({ region, apiKey }, path, payload) {
    const origin = origins.get(region);
    if (!origin) throw new NylasError('invalid_input');
    let res;
    try {
      res = await fetcher(origin + path, {
        method: payload ? 'POST' : 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
        headers: {
          Accept: 'application/json',
          Authorization: 'Bearer ' + apiKey,
          ...(payload ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
      });
    } catch {
      throw new NylasError('provider_unavailable');
    }
    if (!res.ok) {
      throw new NylasError(
        [401, 403].includes(res.status)
          ? 'provider_auth'
          : res.status === 429
            ? 'provider_limit'
            : res.status === 404
              ? 'provider_not_found'
              : 'provider_rejected',
        res.status === 429 ? res.headers.get('retry-after') : undefined,
      );
    }
    try {
      return await res.json();
    } catch {
      throw new NylasError('invalid_response');
    }
  }

  const mailboxPath = (grant, resource, params) =>
    '/v3/grants/' + encodeURIComponent(grant) + '/' + resource + '?' + new URLSearchParams(params);

  return {
    folders(settings, grant, pageToken) {
      return request(
        settings,
        mailboxPath(grant, 'folders', {
          select: 'id,attributes,name',
          limit: '50',
          ...(pageToken ? { page_token: pageToken } : {}),
        }),
      );
    },
    inboxThreads(settings, grant, folder, pageToken, filters = {}) {
      return request(
        settings,
        mailboxPath(grant, 'threads', {
          ...(folder ? { in: folder } : {}),
          ...filters,
          limit: '20',
          select:
            'id,subject,snippet,unread,starred,has_attachments,latest_message_received_date,latest_message_sent_date,participants,message_ids',
          ...(pageToken ? { page_token: pageToken } : {}),
        }),
      );
    },
    threadMessages(settings, grant, threadId, pageToken) {
      return request(
        settings,
        mailboxPath(grant, 'messages', {
          thread_id: threadId,
          limit: '20',
          select: 'id,thread_id,from,to,cc,subject,date,body,snippet,attachments',
          ...(pageToken ? { page_token: pageToken } : {}),
        }),
      );
    },
    async application(settings) {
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
    },
    async callbackRegistered(settings, callback) {
      const data = (await request(settings, '/v3/applications/redirect-uris')).data;
      if (!Array.isArray(data)) throw new NylasError('invalid_response');
      return data.some((entry) => entry?.url === callback);
    },
    authorizationUrl(settings, callback, state, provider) {
      const url = new URL('/v3/connect/auth', origins.get(settings.region));
      url.search = new URLSearchParams({
        client_id: settings.applicationId,
        redirect_uri: callback,
        response_type: 'code',
        state,
        ...(provider ? { provider } : {}),
      });
      return url.href;
    },
    async exchange(settings, callback, code) {
      const data = await request(settings, '/v3/connect/token', {
        client_id: settings.applicationId,
        client_secret: settings.apiKey,
        redirect_uri: callback,
        grant_type: 'authorization_code',
        code,
      });
      if (typeof data.grant_id !== 'string' || !data.grant_id)
        throw new NylasError('invalid_response');
      return data.grant_id;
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
