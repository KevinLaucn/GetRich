import { findRoute } from '../../../../../contracts/http/routes.mjs';
import { contractResponder, queryMatches } from '../../core/http-contract.mjs';
import { workspaceSettingsPath } from '../../../../../contracts/navigation/page-paths.mjs';
import { randomBytes } from 'node:crypto';
import { createNylasClient, NylasError } from '../../integrations/nylas/client.mjs';
import { createNylasMailApi, mailReadPaths, mailWritePaths } from './nylas-mail-api.mjs';
import { maxMailSendBytes } from './nylas-mail-send.mjs';

const base = '/api/integrations/nylas';
const maxBody = 8192;
const ttl = 5 * 60_000;
const cookie = 'fcj_nylas_state';
const statuses = {
  invalid_input: 400,
  invalid_sender_name: 400,
  invalid_mail_signature: 400,
  invalid_mail_input: 400,
  mail_write_disabled: 403,
  mail_size_limit: 413,
  mail_sync_unavailable: 409,
  mail_reply_unavailable: 409,
  mail_send_expired: 409,
  mail_tracking_unavailable: 409,
  mail_confirmation_mismatch: 400,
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
  raw_mime_unavailable: 409,
  stale_test: 409,
  application_mismatch: 409,
  callback_unavailable: 409,
  missing_configuration: 409,
  forbidden: 403,
  missing_route: 404,
};

function redirect(res, disposition, clear = true, returnTo) {
  const destination =
    returnTo === 'mail'
      ? `${workspaceSettingsPath('mail')}?`
      : `${workspaceSettingsPath('connections')}?category=mail&`;
  res
    .writeHead(303, {
      Location: destination + 'nylas=' + disposition,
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
async function readBody(req, limit = maxBody) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json')
    throw new NylasError('invalid_input');
  if (
    !/^\d+$/.test(req.headers['content-length'] ?? '') ||
    Number(req.headers['content-length']) > limit
  )
    throw new NylasError(limit === maxMailSendBytes ? 'mail_size_limit' : 'invalid_input');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new NylasError(limit === maxMailSendBytes ? 'mail_size_limit' : 'invalid_input');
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

export function createNylasLocalHandler({
  origin: defaultOrigin,
  sessionGuard = null,
  store,
  client = createNylasClient(),
  now = Date.now,
  managed = false,
  writeEnabled = false,
  tracking = null,
  sync = null,
  archive = sync?.archive,
  avatars = null,
  webhookDestinationId = '',
  accountKey,
  configurePushSource,
  acceptPeer = (peer) => peer === '127.0.0.1',
}) {
  const originsByHost = new Map((sessionGuard?.origins ?? [defaultOrigin]).map((origin) => [new URL(origin).host, origin]));
  const handleMailRequest = createNylasMailApi({
    store, client, now, writeEnabled, tracking, sync, archive, avatars, webhookDestinationId, accountKey, configurePushSource,
  });
  const saveAvatar = async (settings, account, profile) => {
    if (!avatars) return;
    const status = await avatars.saveProfile(settings, account, profile).catch(() => 'storage_error');
    // Fixed status codes only: never log tokens, profile URLs, grant IDs or email addresses.
    console.info('Mailbox avatar capture:', status);
  };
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
    const origin = originsByHost.get(req.headers.host);
    const url = new URL(req.url, origin ?? defaultOrigin);
    const callback = origin + base + '/callback';
    const route = findRoute(req.method, url.pathname);
    const send = contractResponder(route, res, { 'Referrer-Policy': 'no-referrer' });
    const validateBody = async (limit, optional = false) => {
      const data = optional && (!req.headers['content-length'] || req.headers['content-length'] === '0') && !req.headers['transfer-encoding']
        ? undefined : await readBody(req, limit);
      const parsed = route.body.safeParse(data);
      if (!parsed.success) throw new NylasError(route.bodyError ?? 'invalid_input');
      return parsed.data;
    };
    // Never trust forwarded host/IP data. All routes belong to localhost only.
    if (!acceptPeer(req.socket.remoteAddress) || !origin) {
      return send(403, { error: 'forbidden' });
    }
    if (route?.transport === 'redirect') {
      // OAuth returns from a third-party site. The one-use state cookie is scoped
      // to this callback; only a still-active initiating administrator can bind.
      if (sessionGuard && (!authorization || !sessionGuard.isActive(authorization.sessionId))) {
        return redirect(res, 'expired', false);
      }
      const state = url.searchParams.get('state');
      const cookieState = req.headers.cookie
        ?.split(/;\s*/)
        .find((v) => v.startsWith(cookie + '='))
        ?.slice(cookie.length + 1);
      if (
        !state ||
        !authorization ||
        state !== authorization.state ||
        origin !== authorization.origin ||
        state !== cookieState ||
        authorization.expires < now() ||
        running
      ) {
        return redirect(res, 'expired', false);
      }
      const attempt = authorization;
      authorization = null;
      const finish = (outcome) => redirect(res, outcome, true, attempt.returnTo);
      if (url.searchParams.has('error')) return finish('cancelled');
      const code = url.searchParams.get('code');
      if (!code || code.length > 4096) return finish('failed');
      running = true;
      try {
        const current = await store.read();
        if (!current || current.revision !== attempt.revision) return finish('expired');
        let profile;
        const id = await client.exchange(current, callback, code, (value) => { profile = value; });
        // A reconnect is not permission to replace another binding or merge
        // old archive data with a newly issued grant.
        if (attempt.grantRef && (attempt.grantRef !== id ||
            !(current.accounts ?? []).some((account) => account.id === id))) return finish('failed');
        if (store.bindAccount) {
          // The database requires a verified address and provider, not a placeholder.
          const account = await client.grant(current, id);
          if (sessionGuard && !sessionGuard.isActive(attempt.sessionId)) return finish('expired');
          await store.bindAccount(account, attempt.revision);
          if (profile) await saveAvatar(current, account, profile);
        } else {
          // Preserve the behavior of the standalone development store.
          const account = await client
            .grant(current, id)
            .catch(() => ({ id, email: null, provider: null }));
          const accounts = [...(current.accounts ?? []).filter((item) => item.id !== id), account];
          await store.write({ ...current, accounts, callback: 'registered' });
          if (profile) await saveAvatar(current, account, profile);
        }
        return finish('connected');
      } catch {
        return finish('failed');
      } finally {
        running = false;
      }
    }
    const sessionId = sessionGuard?.current(req);
    if (sessionGuard && !sessionId) return send(401, { error: 'login_required' });
    const path = url.pathname.slice(base.length);
    if (mailReadPaths.has(path) || mailWritePaths.has(path) || ['/mail/sync-retry','/mail/resync'].includes(path)) {
      const write = mailWritePaths.has(path);
      const mutate = write || ['/mail/sync-retry','/mail/resync'].includes(path);
      if (req.method !== (mutate ? 'POST' : 'GET')) return send(405, { error: 'method_not_allowed' });
      if (req.headers['sec-fetch-site'] !== 'same-origin' || (mutate && req.headers.origin !== origin))
        return send(403, { error: 'forbidden' });
      if (write && !writeEnabled) return send(403, { error: 'mail_write_disabled' });
      try {
        const input = mutate ? await validateBody(path === '/mail/send' ? maxMailSendBytes : maxBody, !write) : undefined;
        const result = await handleMailRequest(path, url.searchParams, input);
        if (path === '/mail/raw-message') {
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': result.bytes.length,
            'Content-Disposition': 'attachment; filename=original.' + (result.kind === 'message' ? 'eml' : 'mime'),
            'X-GetRich-Mail-Source': result.kind,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
          });
          return res.end(result.bytes);
        }
        if (route.transport === 'binary') {
          const safeName = result.filename.toWellFormed().replace(/[\x00-\x1f\x7f/\\]/g, '_');
          const encoded = encodeURIComponent(safeName).replace(/['()*]/g, (value) =>
            '%' + value.charCodeAt(0).toString(16).toUpperCase());
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': result.bytes.length,
            'Content-Disposition': "attachment; filename=attachment; filename*=UTF-8''" + encoded,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
          });
          return res.end(result.bytes);
        }
        return send(200, result);
      } catch (e) {
        const error = e instanceof NylasError ? e.code : 'storage_error';
        const wait = /^\d{1,6}$/.test(e.retryAfter ?? '') ? Number(e.retryAfter) : null;
        if (error === 'provider_limit' && wait !== null) res.setHeader('Retry-After', String(wait));
        return send(statuses[error] ?? 500, {
          error,
          ...(wait === null ? {} : { retryAfter: wait }),
        });
      }
    }
    if (!route) return send(404, { error: 'missing_route' });
    if (req.method === 'GET' && path === '/status') {
      if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')
        return send(403, { error: 'forbidden' });
      if (!queryMatches(route, url)) return send(400, { error: 'invalid_input' });
      try {
        return send(200, {
          ...(managed ? { managed: true } : {}),
          trackingAvailable: Boolean(tracking),
          configured: publicConfig(await store.read()),
          callbackUrl: callback,
        });
      } catch {
        return send(500, { error: 'storage_error' });
      }
    }
    if (req.method !== 'POST' || !['/test', '/save', '/authorize'].includes(path)) {
      return send(404, { error: 'missing_route' });
    }
    if (req.headers.origin !== origin) return send(403, { error: 'forbidden' });
    if (managed && path !== '/authorize')
      return send(405, { error: 'managed_configuration' });
    if (running) return send(409, { error: 'busy' });
    running = true;
    try {
      if (!queryMatches(route, url)) throw new NylasError('invalid_input');
      const input = await validateBody(maxBody);
      if (path === '/test') {
        draft = null;
        const values = { ...input, name: input.name.trim() };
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
        return send(200, { testId, result: publicConfig(draft.row) });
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
        return send(200, { configured: publicConfig(saved), callbackUrl: callback });
      }
      if (!current) throw new NylasError('missing_configuration');
      const registered = await client.callbackRegistered(current, callback).catch(() => null);
      if (registered !== true) throw new NylasError('callback_unavailable');
      let reconnect = null;
      if (input.reauthorizeEmail !== undefined) {
        if (typeof input.reauthorizeEmail !== 'string' || input.reauthorizeEmail.length > 320 || !input.provider)
          throw new NylasError('invalid_input');
        const matches = (current.accounts ?? []).filter((account) =>
          account.provider === input.provider &&
          account.email?.toLowerCase() === input.reauthorizeEmail.toLowerCase());
        if (matches.length !== 1) throw new NylasError('mail_not_connected');
        reconnect = matches[0];
      }
      const state = token();
      authorization = {
        state,
        origin,
        sessionId,
        expires: now() + ttl,
        revision: current.revision,
        returnTo: input.returnTo,
        grantRef: reconnect?.id,
      };
      res.setHeader(
        'Set-Cookie',
        cookie + '=' + state + '; Max-Age=300; HttpOnly; SameSite=Lax; Path=' + base + '/callback',
      );
      return send(200, {
        url: client.authorizationUrl(current, callback, state, input.provider, reconnect?.email),
      });
    } catch (e) {
      const error = e instanceof NylasError ? e.code : 'storage_error';
      return send(statuses[error] ?? 500, { error });
    } finally {
      running = false;
    }
  };
}
