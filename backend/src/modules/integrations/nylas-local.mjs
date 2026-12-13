import { randomBytes } from 'node:crypto';
import { createNylasClient, NylasError } from '../../integrations/nylas/client.mjs';
import { createNylasMailReader, mailReadPaths } from './nylas-mail-read.mjs';

const base = '/api/integrations/nylas';
const maxBody = 8192;
const ttl = 5 * 60_000;
const cookie = 'fcj_nylas_state';
const statuses = {
  invalid_input: 400,
  provider_auth: 401,
  provider_limit: 429,
  provider_unavailable: 502,
  provider_rejected: 502,
  provider_not_found: 404,
  mail_cursor_expired: 409,
  mail_not_connected: 409,
  mail_inbox_unavailable: 409,
  mail_folder_unavailable: 409,
  invalid_response: 502,
  stale_test: 409,
  application_mismatch: 409,
  callback_unavailable: 409,
  missing_configuration: 409,
  forbidden: 403,
  missing_route: 404,
};

function reply(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(JSON.stringify(data));
}
function redirect(res, disposition, clear = true) {
  res
    .writeHead(303, {
      Location: '/settings/connections?category=mail&nylas=' + disposition,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      ...(clear
        ? {
            'Set-Cookie':
              cookie + '=; Max-Age=0; HttpOnly; SameSite=Lax; Path=' + base + '/callback',
          }
        : {}),
    })
    .end();
}
async function readBody(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json')
    throw new NylasError('invalid_input');
  if (
    !/^\d+$/.test(req.headers['content-length'] ?? '') ||
    Number(req.headers['content-length']) > maxBody
  )
    throw new NylasError('invalid_input');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBody) throw new NylasError('invalid_input');
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {
    /* return sanitized error */
  }
  throw new NylasError('invalid_input');
}

function candidate(input) {
  if (
    !['us', 'eu'].includes(input.region) ||
    typeof input.name !== 'string' ||
    !input.name.trim() ||
    input.name.length > 120 ||
    typeof input.apiKey !== 'string' ||
    !/^[\x21-\x7e]{1,4096}$/.test(input.apiKey.trim())
  )
    throw new NylasError('invalid_input');
  return { name: input.name.trim(), region: input.region, apiKey: input.apiKey.trim() };
}

export function createNylasLocalHandler({
  origin,
  store,
  client = createNylasClient(),
  now = Date.now,
  managed = false,
  acceptPeer = (peer) => peer === '127.0.0.1',
}) {
  const callback = origin + base + '/callback';
  const readMail = createNylasMailReader({ store, client, now });
  let draft = null;
  let authorization = null;
  let running = false;
  const token = () => randomBytes(32).toString('hex');
  const publicConfig = (row) =>
    row
      ? {
          name: row.name,
          applicationId: row.applicationId,
          environment: row.environment,
          region: row.region,
          callback: row.callback,
          accounts: (row.accounts ?? []).map(({ email, provider }) => ({ email, provider })),
        }
      : null;

  return async (req, res) => {
    const url = new URL(req.url, origin);
    // Never trust forwarded host/IP data. All routes belong to localhost only.
    if (!acceptPeer(req.socket.remoteAddress) || req.headers.host !== new URL(origin).host) {
      return reply(res, 403, { error: 'forbidden' });
    }
    if (url.pathname === base + '/callback' && req.method === 'GET') {
      const state = url.searchParams.get('state');
      const cookieState = req.headers.cookie
        ?.split(/;\s*/)
        .find((v) => v.startsWith(cookie + '='))
        ?.slice(cookie.length + 1);
      if (
        !state ||
        !authorization ||
        state !== authorization.state ||
        state !== cookieState ||
        authorization.expires < now() ||
        running
      ) {
        return redirect(res, 'expired', false);
      }
      const attempt = authorization;
      authorization = null;
      if (url.searchParams.has('error')) return redirect(res, 'cancelled');
      const code = url.searchParams.get('code');
      if (!code || code.length > 4096) return redirect(res, 'failed');
      running = true;
      try {
        const current = await store.read();
        if (!current || current.revision !== attempt.revision) return redirect(res, 'expired');
        const id = await client.exchange(current, callback, code);
        // Display data is optional; preserve the grant if lookup is temporarily unavailable.
        const account = await client
          .grant(current, id)
          .catch(() => ({ id, email: null, provider: null }));
        const accounts = [...(current.accounts ?? []).filter((item) => item.id !== id), account];
        await store.write({ ...current, accounts, callback: 'registered' });
        return redirect(res, 'connected');
      } catch {
        return redirect(res, 'failed');
      } finally {
        running = false;
      }
    }
    const path = url.pathname.slice(base.length);
    if (mailReadPaths.has(path)) {
      if (req.method !== 'GET') return reply(res, 405, { error: 'method_not_allowed' });
      if (req.headers['sec-fetch-site'] !== 'same-origin')
        return reply(res, 403, { error: 'forbidden' });
      try {
        return reply(res, 200, await readMail(path, url.searchParams));
      } catch (e) {
        const error = e instanceof NylasError ? e.code : 'storage_error';
        const wait = /^\d{1,6}$/.test(e.retryAfter ?? '') ? Number(e.retryAfter) : null;
        if (error === 'provider_limit' && wait !== null) res.setHeader('Retry-After', String(wait));
        return reply(res, statuses[error] ?? 500, {
          error,
          ...(wait === null ? {} : { retryAfter: wait }),
        });
      }
    }
    if (req.method === 'GET' && path === '/status') {
      if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')
        return reply(res, 403, { error: 'forbidden' });
      try {
        return reply(res, 200, {
          ...(managed ? { managed: true } : {}),
          configured: publicConfig(await store.read()),
          callbackUrl: callback,
        });
      } catch {
        return reply(res, 500, { error: 'storage_error' });
      }
    }
    if (req.method !== 'POST' || !['/test', '/save', '/authorize'].includes(path)) {
      return reply(res, 404, { error: 'missing_route' });
    }
    if (req.headers.origin !== origin) return reply(res, 403, { error: 'forbidden' });
    if (managed && path !== '/authorize')
      return reply(res, 405, { error: 'managed_configuration' });
    if (running) return reply(res, 409, { error: 'busy' });
    running = true;
    try {
      const input = await readBody(req);
      if (path === '/test') {
        draft = null;
        const values = candidate(input);
        const metadata = await client.application(values);
        const registered = await client.callbackRegistered(values, callback).catch(() => null);
        const testId = token();
        draft = {
          testId,
          expires: now() + ttl,
          row: {
            ...values,
            ...metadata,
            callback: registered === null ? 'unknown' : registered ? 'registered' : 'missing',
          },
        };
        setTimeout(() => {
          if (draft?.testId === testId) draft = null;
        }, ttl).unref();
        return reply(res, 200, { testId, result: publicConfig(draft.row) });
      }
      const current = await store.read();
      if (path === '/save') {
        if (!draft || input.testId !== draft.testId || draft.expires < now())
          throw new NylasError('stale_test');
        const next = draft.row;
        draft = null;
        if (
          current &&
          (current.applicationId !== next.applicationId || current.region !== next.region)
        ) {
          throw new NylasError('application_mismatch');
        }
        const saved = { ...next, accounts: current?.accounts ?? [], revision: token() };
        await store.write(saved);
        authorization = null;
        return reply(res, 200, { configured: publicConfig(saved), callbackUrl: callback });
      }
      if (!current) throw new NylasError('missing_configuration');
      if (
        input.provider &&
        !['google', 'microsoft', 'imap', 'yahoo', 'icloud'].includes(input.provider)
      )
        throw new NylasError('invalid_input');
      const registered = await client.callbackRegistered(current, callback).catch(() => null);
      if (registered !== true) throw new NylasError('callback_unavailable');
      const state = token();
      authorization = { state, expires: now() + ttl, revision: current.revision };
      res.setHeader(
        'Set-Cookie',
        cookie + '=' + state + '; Max-Age=300; HttpOnly; SameSite=Lax; Path=' + base + '/callback',
      );
      return reply(res, 200, {
        url: client.authorizationUrl(current, callback, state, input.provider),
      });
    } catch (e) {
      const error = e instanceof NylasError ? e.code : 'storage_error';
      return reply(res, statuses[error] ?? 500, { error });
    } finally {
      running = false;
    }
  };
}
