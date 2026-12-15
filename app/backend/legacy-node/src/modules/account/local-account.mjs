import { findRoute, knownPath, preferencesPatchBodyLimit, routes } from '../../../../../contracts/http/routes.mjs';
import { contractResponder, queryMatches } from '../../core/http-contract.mjs';
// Shared single-instance account session; production explicitly restricts login to the configured administrator.
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const ttl = 8 * 60 * 60;
const cookieName = 'getrich_local_account';
const prefix = '/api/account';
const operations = new Map(Object.entries(routes)
  .filter(([, route]) => route.path.startsWith(prefix + '/'))
  .map(([id, route]) => [route, id]));
const pushCookieName = 'getrich_push_device';
const pushCookie = (id, lifetime = 31536000) =>
  `${pushCookieName}=${id}; Path=${prefix}; Max-Age=${lifetime}; HttpOnly; Secure; SameSite=Strict`;
const readCookie = (req, name) => (req.headers.cookie ?? '').split(';').map((entry) => entry.trim())
  .find((entry) => entry.startsWith(name + '='))?.slice(name.length + 1);
const attemptWindow = 60_000;
const attemptLimit = 8;
const maximumSessions = 64;
const verifierPattern = /^([a-f0-9]{32}):([a-f0-9]{64})$/;

export async function loadLocalAccountVerifier(file) {
  try {
    const lines = (await readFile(file, 'utf8')).split(/\r?\n/);
    const candidate = lines
      .find((line) => line.startsWith('FACAI_DEMO_VERIFIER='))
      ?.split('=')[1]
      ?.trim();
    return verifierPattern.test(candidate ?? '') ? candidate : null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function readObject(req, limit = 4096) {
  if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json')
    throw new Error('Invalid request content type');
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new Error('Invalid request body size');
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!body || Array.isArray(body) || typeof body !== 'object')
    throw new Error('Invalid request body');
  return body;
}

export function createLocalAccountHandler({
  origins, verifier, store, now = Date.now, superAdminEmail, checkZernioStatus, mailPush, frankfurter, administratorOnly = false,
}) {
  const credential = verifierPattern.exec(verifier ?? '');
  const allowedHosts = new Map(origins.map((origin) => [new URL(origin).host, origin]));
  const sessions = new Map();
  const administrator = superAdminEmail?.trim().toLowerCase();
  const isSuperAdmin = (email) => Boolean(administrator && email === administrator);
  const sessionPayload = (email) => ({ email, isSuperAdmin: isSuperAdmin(email) });
  let attempts = [];
  let inFlight = 0;

  const cookie = (token, maxAge) =>
    `${cookieName}=${token}; Path=${administratorOnly ? '/api' : prefix}; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;
  const isAdministratorSession = (token) => {
    const session = sessions.get(token);
    return Boolean(session && session.expiry > now() && isSuperAdmin(session.email));
  };
  const currentAdministratorSession = (req) => {
    const token = readCookie(req, cookieName);
    return isAdministratorSession(token) ? token : undefined;
  };

  async function accountApi(req, res, path) {
    const route = findRoute(req.method, path);
    const send = contractResponder(route, res);
    const origin = allowedHosts.get(req.headers.host);
    if (
      !origin ||
      (req.headers.origin !== undefined && req.headers.origin !== origin) ||
      (req.headers['sec-fetch-site'] !== undefined &&
        req.headers['sec-fetch-site'] !== 'same-origin') ||
      (req.method !== 'GET' && req.headers.origin !== origin)
    )
      return send(403, { error: 'request_not_allowed' });

    if (!credential || (!administratorOnly && !store)) return send(503, { error: 'account_api_unavailable' });
    if (!route) return knownPath(path)
      ? send(405, { error: 'method_not_allowed' })
      : send(404, { error: 'not_found' });

    const operation = operations.get(route);
    const queryOK = () => queryMatches(route, new URL(req.url, 'http://localhost'));
    const validate = (value) => route.body.safeParse(value);
    const token = readCookie(req, cookieName);
    const device = readCookie(req, pushCookieName);
    const session = sessions.get(token);
    const authorized = session?.expiry > now();
    if (session && !authorized) sessions.delete(token);

    switch (operation) {
    case 'accountSession': {
      if (!authorized) return send(401, { error: 'login_required' });
      if (route && !queryOK()) return send(400, { error: 'invalid_request' });
      return send(200, sessionPayload(session.email));
    }

    case 'zernioStatus': {
      if (!authorized) return send(401, { error: 'login_required' });
      if (route && !queryOK()) return send(400, { error: 'invalid_request' });
      if (!isSuperAdmin(session.email))
        return send(403, { error: 'request_not_allowed' });
      if (!checkZernioStatus) return send(404, { error: 'not_available' });
      return send(200, await checkZernioStatus());
    }

    case 'frankfurterRead':
    case 'frankfurterUpdate':
    case 'frankfurterTest': {
      if (!authorized) return send(401, { error: 'login_required' });
      if (route && !queryOK()) return send(400, { error: 'invalid_request' });
      if (!frankfurter) return send(404, { error: 'not_available' });
      const subject = 'local-preview:' + session.email;
      if (operation === 'frankfurterTest') {
        let input;
        try { input = await readObject(req); } catch { return send(400, { error: 'invalid_request' }); }
        const parsed = validate(input);
        if (!parsed.success) return send(400, { error: 'invalid_request' });
        return send(200, await frankfurter.test(subject, parsed.data));
      }
      if (operation === 'frankfurterRead') return send(200, await frankfurter.read(subject));
      let input;
      try { input = await readObject(req); } catch { return send(400, { error: 'invalid_request' }); }
      const parsed = validate(input);
      if (!parsed.success) return send(400, { error: 'invalid_request' });
      const config = await frankfurter.update(subject, parsed.data);
      if (!config) return send(409, { error: '配置刚在其他窗口更新，请重试。' });
      return send(200, config);
    }

    case 'pushForeground':
    case 'pushAck': {
      if (!authorized) return send(401, { error: 'login_required' });
      if (route && !queryOK()) return send(400, { error: 'invalid_request' });
      if (!mailPush?.foreground || !device) return send(404, { error: 'not_available' });
      const subject = 'local-preview:' + session.email;
      if (operation === 'pushAck') {
        let input;
        try { input = await readObject(req); } catch { return send(400, { error: 'invalid_request' }); }
        const parsed = validate(input);
        if (!parsed.success) return send(400, { error: 'invalid_request' });
        const accepted = mailPush.foreground.acknowledge(device, token, parsed.data.receipt);
        return send(accepted ? 200 : 409, { accepted });
      }
      if (!await mailPush.status(subject, device)) return send(404, { error: 'not_available' });
      const isAuthorized = () => sessions.get(token) === session && session.expiry > now();
      if (!isAuthorized() || res.destroyed) return send(401, { error: 'login_required' });
      return mailPush.foreground.connect(device, token, res, isAuthorized);
    }

    case 'pushStatus':
    case 'pushSubscribe':
    case 'pushDelete':
    case 'pushTest': {
      if (!authorized) return send(401, { error: 'login_required' });
      if (route && !queryOK()) return send(400, { error: 'invalid_request' });
      if (!mailPush) return send(404, { error: 'not_available' });
      const subject = 'local-preview:' + session.email;
      if (operation === 'pushTest') {
        let input;
        try { input = await readObject(req); } catch { return send(400, { error: 'invalid_request' }); }
        const parsed = validate(input);
        if (!parsed.success) return send(400, { error: 'invalid_request' });
        const result = await mailPush.test(subject, device, await store.read(subject), parsed.data.testId);
        return send(['sent','quiet','empty'].includes(result) ? 200 : result === 'gone' ? 410 : 503, { result });
      }
      if (operation === 'pushStatus')
        return send(200, { publicKey: mailPush.publicKey, endpointHash: await mailPush.status(subject, device) });
      if (operation === 'pushDelete') {
        await mailPush.unsubscribe(subject, device);
        return send(200, {}, { 'Set-Cookie': pushCookie('', 0) });
      }
      let input;
      try { input = await readObject(req); } catch { return send(400, { error: 'invalid_request' }); }
      const parsed = validate(input);
      if (!parsed.success) return send(400, { error: 'subscription_rejected' });
      const prefs = await store.read(subject);
      if (!prefs.browserNotificationsEnabled) return send(409, { error: 'notifications_disabled' });
      const registered = await mailPush.subscribe(subject, device, parsed.data.subscription, parsed.data.timeZone);
      if (!registered) return send(registered === null ? 400 : 409, { error: 'subscription_rejected' });
      return send(201, {}, { 'Set-Cookie': pushCookie(registered) });
    }

    case 'accountLogout': {
      if (!queryOK()) return send(400, { error: 'invalid_request' });
      if (authorized && device && mailPush) await mailPush.unsubscribe('local-preview:' + session.email, device);
      sessions.delete(token);
      return send(200, {}, { 'Set-Cookie': [cookie('', 0), pushCookie('', 0)] });
    }

    case 'accountLogin': {
      if (!queryOK()) return send(400, { error: 'invalid_request' });
      let input;
      try {
        input = await readObject(req);
      } catch {
        return send(400, { error: 'invalid_request' });
      }
      const parsed = validate(input);
      if (!parsed.success) return send(401, { error: 'invalid_credentials' });
      const { email, password } = parsed.data;
      attempts = attempts.filter((time) => time > now() - attemptWindow);
      if (attempts.length >= attemptLimit || inFlight >= 2)
        return send(429, { error: 'too_many_attempts' }, { 'Retry-After': '60' });
      attempts.push(now());
      inFlight++;
      let match;
      try {
        const [, salt, digest] = credential;
        const hash = await derive(JSON.stringify([email, password]), salt, 32, {
          N: 32768,
          r: 8,
          p: 1,
          maxmem: 64 * 1024 * 1024,
        });
        match = timingSafeEqual(hash, Buffer.from(digest, 'hex'));
      } finally {
        inFlight--;
      }
      if (!match || (administratorOnly && !isSuperAdmin(email))) return send(401, { error: 'invalid_credentials' });
      sessions.delete(token);
      const time = now();
      for (const [id, value] of sessions) if (value.expiry <= time) sessions.delete(id);
      if (sessions.size >= maximumSessions) sessions.delete(sessions.keys().next().value);
      const next = randomBytes(32).toString('hex');
      sessions.set(next, { email, expiry: time + ttl * 1000 });
      return send(200, sessionPayload(email), { 'Set-Cookie': cookie(next, ttl) });
    }

    case 'preferencesRead':
    case 'preferencesUpdate': {
      if (!authorized) return send(401, { error: 'login_required' });
      if (!store) return send(503, { error: 'not_available' });
      if (route && !queryOK()) return send(400, { error: 'invalid_request' });
      const subject = 'local-preview:' + session.email;
      if (operation === 'preferencesRead') return send(200, await store.read(subject));
      let patch;
      try {
        patch = await readObject(req, preferencesPatchBodyLimit);
      } catch {
        return send(400, { error: 'invalid_request' });
      }
      const parsed = validate(patch);
      if (!parsed.success) return send(400, { error: 'invalid_preferences' });
      return send(200, await store.update(subject, parsed.data));
    }
    default:
      return send(404, { error: 'not_found' });
    }
  }
  return Object.assign(accountApi, { currentAdministratorSession, isAdministratorSession });
}
