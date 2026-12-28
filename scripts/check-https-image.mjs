import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { gmailOAuthFinishPath } from './browser/gmail-oauth-bridge.mjs';

const image = process.argv[2];
if (!image || image.startsWith('-')) throw new Error('Usage: node scripts/check-https-image.mjs IMAGE');
const migrationCount = readdirSync('app/backend/migrations').filter(name => /^[0-9]{4}_.+\.sql$/.test(name)).length;
const project = 'getrich-https-' + randomBytes(8).toString('hex');
const origin = 'https://getrich.example.test';
const host = new URL(origin).host;
const pixelHost = 'pixel.getrich.example.test';
const gmailPath = '/api/integrations/gmail';
const callbackPath = gmailPath + '/callback';
const callbackUrl = origin + callbackPath;
const statusPath = gmailPath;
const pubsubAudience = origin + '/webhooks/gmail/pubsub';
const pubsubServiceAccount = 'gmail-push@fixture-proj.iam.gserviceaccount.com';
const pubsubSubscription = 'projects/fixture-proj/subscriptions/gmail-sub';
const { publicKey: jwtPublicKey, privateKey: jwtPrivateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwkPub = { ...jwtPublicKey.export({ format: 'jwk' }), kid: 'fixture-kid-1', use: 'sig', alg: 'RS256' };
function signPubSubJwt() {
  const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const head = b64u({ alg: 'RS256', typ: 'JWT', kid: 'fixture-kid-1' });
  const claims = b64u({
    iss: 'https://accounts.google.com',
    aud: pubsubAudience,
    email: pubsubServiceAccount,
    email_verified: true,
    exp: Math.floor(Date.now() / 1000) + 300,
  });
  const sig = createSign('RSA-SHA256').update(head + '.' + claims).sign(jwtPrivateKey).toString('base64url');
  return head + '.' + claims + '.' + sig;
}
const sessionPath = '/api/account/session';
const email = 'admin@example.test';
const mailbox = 'test-mailbox@example.test';
const password = randomBytes(24).toString('base64url');
const verifier = execFileSync(process.execPath, ['scripts/admin-password-verifier.mjs', email], {
  input: password, encoding: 'utf8',
}).trim();

const releaseCompose = readFileSync('docker-compose.example.yml', 'utf8');
const postgresImage = releaseCompose.match(/^    image: (postgres:[^\s]+)$/m)?.[1];
const proxyImage = 'caddy:2-alpine@sha256:5f5c8640aae01df9654968d946d8f1a56c497f1dd5c5cda4cf95ab7c14d58648';
const nodeImage = readFileSync('Dockerfile', 'utf8').match(/^FROM .* (node:[^\s]+@sha256:[a-f0-9]{64}) AS node-build$/m)?.[1];
assert.ok(postgresImage && proxyImage && nodeImage, 'Use the release dependency images');
const caddyfile = readFileSync('app/backend/config/Caddyfile', 'utf8');
const site = /^(\{\$FACAI_PUBLIC_ORIGIN\}\s*\{)[ \t]*$/m;
assert.match(caddyfile, site, 'Test TLS must attach to the production site block');

const scratch = mkdtempSync(join(tmpdir(), 'getrich-https-'));
const mockPath = join(scratch, 'mock.mjs');
const proxyPath = join(scratch, 'Caddyfile');
const composeFile = join(scratch, 'docker-compose.yml');
const envFile = join(scratch, 'fixture.env');
const integrationImportEnv = join(scratch, 'integration-import.env');
const ownerPassword = randomBytes(32).toString('hex');
const rolePasswords = Object.fromEntries(['MAIL', 'WEBHOOK', 'SYNC', 'PIXEL'].map(role => [
  'GETRICH_' + role + '_DB_PASSWORD', randomBytes(32).toString('hex'),
]));
const composeArgs = ['compose', '--project-name', project, '--project-directory', scratch,
  '--env-file', envFile, '-f', composeFile];
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const compose = (...args) => docker(...composeArgs, ...args);
function db(...args) {
  return execFileSync('bash', ['scripts/facai-db.sh', ...args], {
    env: { ...process.env, FACAI_DEPLOY_DIR: scratch, FACAI_COMPOSE_ENV_FILE: envFile, COMPOSE_PROJECT_NAME: project },
    encoding: 'utf8',
  }).trim();
}

const mock = `
import { createServer } from 'node:http';
let exchanges = 0;
let mailReady = false;
const jwks = ${JSON.stringify({ keys: [jwkPub] })};
const callback = ${JSON.stringify(callbackUrl)};
const mailbox = ${JSON.stringify(mailbox)};
createServer(async (req, res) => {
  const url = new URL(req.url, 'http://mock');
  res.setHeader('Content-Type', 'application/json');
  const reply = (value, code = 200) => { res.statusCode = code; res.end(JSON.stringify(value)); };
  if (url.pathname === '/health') return reply({ exchanges });
  if (req.method === 'POST' && url.pathname === '/fixture-mail-ready') { mailReady = true; return reply({ ready: true }); }
  if (req.method === 'GET' && url.pathname === '/oauth2/v3/certs') return reply(jwks);
  if (req.method === 'POST' && url.pathname === '/token') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    exchanges++;
    if (form.get('redirect_uri') !== callback || form.get('code') !== 'test-auth-code'
        || form.get('client_id') !== 'getrich-https-fixture' || form.get('client_secret') !== 'fixture-secret-value') {
      return reply({ error: 'invalid_grant' }, 400);
    }
    return reply({ access_token: 'fixture-access-token', refresh_token: 'fixture-refresh-token', expires_in: 3600, scope: 'https://www.googleapis.com/auth/gmail.modify openid email', token_type: 'Bearer' });
  }
  if (req.headers.authorization !== 'Bearer fixture-access-token') return reply({}, 401);
  if (req.method === 'GET' && url.pathname === '/gmail/v1/users/me/profile') {
    return reply({ emailAddress: mailbox, historyId: '100', messagesTotal: 1, threadsTotal: 1 });
  }
  if (req.method === 'GET' && url.pathname === '/oauth2/v3/userinfo') {
    return reply({ sub: 'sub-https-1', email: mailbox, name: 'Test Mailbox', email_verified: true });
  }
  if (req.method === 'POST' && url.pathname === '/gmail/v1/users/me/watch') {
    return reply({ historyId: '100', expiration: String(Date.now() + 7 * 86400_000) });
  }
  if (req.method === 'GET' && url.pathname === '/gmail/v1/users/me/messages') {
    return reply({ messages: [] });
  }
  if (req.method === 'GET' && url.pathname === '/gmail/v1/users/me/history') {
    if (!mailReady) return reply({ historyId: '100', history: [] });
    if (url.searchParams.get('startHistoryId') === '105') return reply({ historyId: '105', history: [] });
    return reply({
      historyId: '105',
      history: [{ id: '105', messagesAdded: [{ message: { id: 'fixture-event-message', threadId: 'fixture-thread' } }] }],
    });
  }
  if (req.method === 'GET' && url.pathname === '/gmail/v1/users/me/messages/fixture-event-message') {
    return reply({
      id: 'fixture-event-message',
      threadId: 'fixture-thread',
      labelIds: ['INBOX', 'UNREAD'],
      historyId: '105',
      internalDate: String(Date.now() - 1000),
      payload: {
        mimeType: 'text/html',
        headers: [
          { name: 'Message-ID', value: '<fixture-event-message@example.test>' },
          { name: 'From', value: 'sender@example.test' },
          { name: 'To', value: mailbox },
          { name: 'Subject', value: 'HTTPS PubSub Fixture' },
        ],
        body: { data: Buffer.from('synthetic webhook body').toString('base64url') },
      },
    });
  }
  return reply({}, 404);
}).listen(9033, '0.0.0.0');
`;

function writeFixture(port, pixelOrigin = 'https://' + pixelHost) {
  // JSON is valid YAML. No inherited .env, live ports, user mounts or real credentials.
  writeFileSync(composeFile, JSON.stringify({
    name: project,
    services: {
      postgres: {
        image: postgresImage,
        environment: {
          POSTGRES_USER: 'facai_owner', POSTGRES_DB: 'facai',
          POSTGRES_PASSWORD: ownerPassword,
        },
        networks: ['isolated'],
        healthcheck: { test: ['CMD-SHELL', 'pg_isready -h 127.0.0.1 -U facai_owner -d facai'], interval: '1s', timeout: '2s', retries: 40 },
      },
      mock: {
        image: nodeImage,
        command: ['node', '/fixture.mjs'],
        volumes: [mockPath + ':/fixture.mjs:ro'],
        networks: ['isolated'],
        healthcheck: { test: ['CMD', 'node', '-e', "fetch('http://127.0.0.1:9033/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"], interval: '1s', timeout: '2s', retries: 20 },
      },
      migrate: {
        image, pull_policy: 'never', command: ['/usr/local/bin/getrich-bootstrap'],
        environment: { POSTGRES_PASSWORD: ownerPassword, ...rolePasswords },
        networks: ['isolated'], read_only: true, cap_drop: ['ALL'],
      },
      app: {
        image,
        pull_policy: 'never',
        environment: {
          GETRICH_RUNTIME: 'docker', PORT: String(port),
          GETRICH_PUBLIC_ORIGIN: origin, GETRICH_ADMIN_EMAIL: email, GETRICH_ADMIN_VERIFIER: verifier,
          GETRICH_MASTER_KEY: masterKey, ...rolePasswords,
          GETRICH_MAIL_PIXEL_ORIGIN: pixelOrigin,
          GETRICH_ISOLATED_TEST_MODE: '1',
          GETRICH_TEST_GMAIL_API_ORIGIN: 'http://mock:9033',
        },
        user: process.getuid() + ':' + process.getgid(),
        networks: ['isolated'],
        read_only: true, cap_drop: ['ALL'],
        healthcheck: { test: ['CMD', '/usr/local/bin/getrich-app', '--healthcheck'], interval: '1s', timeout: '3s', retries: 25 },
      },
      proxy: {
        image: proxyImage,
        environment: { FACAI_PUBLIC_ORIGIN: origin, PORT: String(port) },
        volumes: [proxyPath + ':/etc/caddy/Caddyfile:ro', 'proxydata:/data'],
        ports: ['127.0.0.1::80', '127.0.0.1::443'],
        networks: ['edge', 'isolated'],
      },
    },
    volumes: { proxydata: {} },
    networks: { edge: {}, isolated: { internal: true } },
  }), { mode: 0o600 });
}

const masterKey = randomBytes(32).toString('base64url');
let proxyPort;
let ca;
function call(path, { method = 'GET', browserOrigin, body, cookie, headers = {}, requestHost = host } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', servername: requestHost, port: proxyPort, ca, agent: false, path, method,
      headers: {
        Host: requestHost, ...(browserOrigin ? { Origin: browserOrigin } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (data) => chunks.push(data));
      res.on('error', reject);
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.setTimeout(4000, () => req.destroy(new Error('HTTPS probe timed out')));
    req.end(payload);
  });
}

function requireStatus(response, status, description) {
  assert.equal(response.status, status, description + ': ' + response.body.slice(0, 160));
  return response;
}

async function waitForProxy() {
  proxyPort = Number(compose('port', 'proxy', '443').split(':').at(-1));
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      ca = execFileSync('docker', [...composeArgs, 'exec', '-T', 'proxy', 'cat',
        '/data/caddy/pki/authorities/local/root.crt'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      if ((await call('/')).status === 200) return;
    } catch { /* Caddy may still be starting. */ }
    await wait(400);
  }
  throw new Error('The production Caddy configuration never served the app with a trusted test certificate');
}

async function checkHttpRedirect() {
  const port = Number(compose('port', 'proxy', '80').split(':').at(-1));
  const response = await new Promise((resolve, reject) => {
    get({ hostname: '127.0.0.1', port, path: '/sign-in', headers: { Host: host },
      signal: AbortSignal.timeout(4000) }, (res) => {
      res.resume();
      resolve(res);
    }).on('error', reject);
  });
  assert.equal(response.statusCode, 308);
  assert.equal(response.headers.location, origin + '/sign-in');
}

const login = (browserOrigin, headers) =>
  call('/api/account/login', { method: 'POST', body: { email, password }, browserOrigin, headers });
async function session() {
  const response = requireStatus(await login(origin), 200, 'HTTPS administrator login');
  assert.deepEqual(JSON.parse(response.body), { email, isSuperAdmin: true });
  assert.equal(response.headers['cache-control'], 'no-store');
  const cookie = response.headers['set-cookie'][0];
  assert.match(cookie, /; Path=\/api;/);
  assert.match(cookie, /; HttpOnly; Secure; SameSite=Strict/);
  assert.doesNotMatch(cookie, /;\s*domain=/i);
  return cookie.split(';')[0];
}
const authorize = (cookie) =>
  call(gmailPath + '/authorize', { method: 'POST', cookie, browserOrigin: origin, body: { returnTo: 'mail' } });
async function beginOAuth(cookie) {
  const response = requireStatus(await authorize(cookie), 200, 'Gmail authorization start');
  const url = new URL(JSON.parse(response.body).url);
  assert.equal(url.pathname, '/o/oauth2/v2/auth');
  assert.equal(url.searchParams.get('redirect_uri'), callbackUrl);
  const state = url.searchParams.get('state');
  assert.ok(state);
  const stateHeaders = response.headers['set-cookie'];
  assert.equal(stateHeaders.length, 2, 'Both the legacy and state-scoped transaction cookies');
  const stateCookies = stateHeaders.map(stateHeader => {
    assert.match(stateHeader, /; HttpOnly(?:;[^;]+)*; SameSite=Lax/);
    assert.match(stateHeader, /; Secure(?:;|$)/);
    assert.ok(stateHeader.includes('; Path=' + gmailPath));
    assert.doesNotMatch(stateHeader, /;\s*domain=/i);
    assert.equal(stateHeader.split(';')[0].split('=')[1], state);
    return stateHeader.split(';')[0];
  });
  assert.equal(stateCookies[1].split('=')[0], stateCookies[0].split('=')[0] + '_' + state.slice(0, 8));
  return { path: callbackPath + '?' + new URLSearchParams({ state, code: 'test-auth-code' }), cookie: stateCookies.join('; ') };
}
function checkCallback(response, disposition) {
  requireStatus(response, 302, 'OAuth callback');
  assert.match(response.headers.location, new RegExp('(?:[?&])gmail_oauth=' + disposition + '$'));
}
const tokenExchanges = () => JSON.parse(compose('exec', '-T', 'mock', 'node', '-e',
  "fetch('http://127.0.0.1:9033/health').then(r=>r.text()).then(console.log)")).exchanges;
async function oauthBridge(flow, expectedExchanges) {
  const bridge = await call(flow.path, {
    cookie: flow.cookie,
    headers: { 'Sec-Fetch-Site': 'cross-site' },
  });
  const finishPath = gmailOAuthFinishPath(flow.path, bridge);
  assert.equal(tokenExchanges(), expectedExchanges, 'Cross-site bridge must not exchange the authorization code');
  return finishPath;
}
function finishOAuth(flow, finishPath, sessionCookie) {
  return call(finishPath, {
    cookie: sessionCookie ? sessionCookie + '; ' + flow.cookie : flow.cookie,
    headers: { 'Sec-Fetch-Site': 'same-origin' },
  });
}

try {
  writeFileSync(envFile, '');
  writeFileSync(mockPath, mock);
  const integrationFixture = [
    'ZERNIO_API_KEY=fixture-zernio-key', 'GETRICH_FRANKFURTER_ENABLED=1',
    'GETRICH_FRANKFURTER_BASE=EUR', 'GETRICH_FRANKFURTER_QUOTES=USD,JPY', '',
  ].join('\n');
  const importSettings = () => compose('run', '--rm', '--no-deps', '--env-from-file', integrationImportEnv,
    'app', '/usr/local/bin/getrich-app', '--import-integration-settings');
  writeFileSync(integrationImportEnv, integrationFixture, { mode: 0o600 });
  writeFileSync(proxyPath, caddyfile.replace(site, '$1\n  tls internal') + `
https://${pixelHost} {
  tls internal
  reverse_proxy app:{$PORT}
}
`);
  writeFixture(18480);
  compose('up', '-d', '--wait', '--wait-timeout', '65', 'postgres', 'mock');
  assert.match(compose('run', '--rm', '--no-deps', 'migrate'), new RegExp(`${migrationCount} migrations applied`));
  importSettings();
  // Import must not overwrite the stored key.
  writeFileSync(integrationImportEnv, integrationFixture.replace('ZERNIO_API_KEY=fixture-zernio-key', 'ZERNIO_API_KEY=wrong-repeat-import-key'), { mode: 0o600 });
  assert.match(importSettings(), /0 provider\(s\)/);
  rmSync(integrationImportEnv);
  compose('up', '-d', '--wait', '--wait-timeout', '40', 'app', 'proxy');
  await waitForProxy();
  await checkHttpRedirect();

  requireStatus(await call(sessionPath), 401, 'Anonymous session');
  const wrongHost = await login(origin, { Host: 'other.example.test', 'X-Forwarded-Host': host });
  assert.ok([403, 404, 421].includes(wrongHost.status), `Expected wrong Host to be refused, got ${wrongHost.status}`);
  const forged = { Forwarded: 'proto=https;host=' + host, 'X-Forwarded-Host': host, 'X-Forwarded-Proto': 'https' };
  requireStatus(await login('https://other.example.test', forged), 403, 'Wrong Origin with forwarded headers');
  requireStatus(await login(undefined, forged), 403, 'Missing Origin with forwarded headers');
  requireStatus(await login(origin, { 'Sec-Fetch-Site': 'cross-site' }), 403, 'Cross-site browser context');
  const cookie = await session();
  requireStatus(await call(sessionPath, { cookie }), 200, 'Authenticated session');
  requireStatus(await call(statusPath), 401, 'Unauthorized integration status');
  requireStatus(await call('/api/integrations/nylas/status', { cookie }), 404, 'Legacy Nylas route removed');
  requireStatus(await call('/webhooks/nylas?challenge=disabled'), 404, 'Legacy Nylas challenge removed');
  const legacyWebhook = await call('/webhooks/nylas', { method: 'POST', body: {} });
  // Axum's GET-only SPA fallback may reject an unknown POST with 405 before
  // its missing-path handler returns 404. Neither response can ACK a webhook.
  assert.ok([404, 405].includes(legacyWebhook.status), 'Legacy Nylas webhook POST must not be accepted');

  const zernioPath = '/api/account/integrations/zernio/configuration';
  requireStatus(await call(zernioPath), 401, 'Anonymous Zernio configuration');
  const zernioSettings = requireStatus(await call(zernioPath, { cookie }), 200, 'Admin Zernio configuration');
  assert.equal(JSON.parse(zernioSettings.body).hasApiKey, true);
  assert.doesNotMatch(zernioSettings.body, /fixture-zernio-key/);

  requireStatus(await call(gmailPath, {
    method: 'PUT', browserOrigin: origin, cookie,
    headers: { 'Sec-Fetch-Site': 'same-origin' },
    body: {
      clientId: 'getrich-https-fixture',
      clientSecret: 'fixture-secret-value',
      pubsubProjectId: 'fixture-proj',
      pubsubTopic: 'gmail-events',
      pubsubSubscription: pubsubSubscription,
      pubsubAudience: pubsubAudience,
      pubsubServiceAccountEmail: pubsubServiceAccount,
      pubsubEnabled: true,
      syncEnabled: true,
      trackingEnabled: true,
    },
  }), 200, 'Configure Gmail integration');
  assert.equal(db('psql', '-Atc', "SELECT count(*) FROM facai.integration_settings WHERE encrypted_config NOT LIKE '%fixture-secret-value%' AND encrypted_config NOT LIKE '%fixture-zernio-key%'"), '2');
  const frankfurterPath = '/api/account/integrations/frankfurter';
  const frankfurter = JSON.parse(requireStatus(await call(frankfurterPath, { cookie }), 200, 'Imported Frankfurter configuration').body);
  assert.equal(frankfurter.apiUrl, 'https://api.frankfurter.dev/v2');
  assert.equal(frankfurter.baseCurrency, 'EUR');
  assert.deepEqual(frankfurter.enabledAssets, ['USD', 'JPY']);
  assert.equal(frankfurter.lastStatus, 'unverified');
  requireStatus(await call(frankfurterPath, {
    method: 'PATCH', browserOrigin: origin, cookie, body: { apiUrl: 'https://other.example.test/v2' },
  }), 400, 'Reject unsanctioned Frankfurter endpoint');
  requireStatus(await authorize(undefined), 401, 'Unauthorized OAuth initiation');
  const first = requireStatus(await call(statusPath, { cookie, headers: { 'X-Forwarded-Host': 'other.example.test', 'X-Forwarded-Proto': 'http' } }), 200, 'OAuth status ignores forwarder-supplied public origin');
  assert.equal(JSON.parse(first.body).callbackUrl, callbackUrl);
  assert.equal(JSON.parse(first.body).trackingAvailable, true, 'Pixel availability is independent of Gmail settings');
  const preferencesPath = '/api/account/mail-preferences';
  const accountRequest = { cookie, headers: { 'Sec-Fetch-Site': 'same-origin' } };
  const defaults = requireStatus(await call(preferencesPath, accountRequest), 200, 'Account mail preferences');
  assert.equal(JSON.parse(defaults.body).mailOpenTrackingEnabled, false);
  const enabledTracking = requireStatus(await call(preferencesPath, {
    ...accountRequest, method: 'PATCH', browserOrigin: origin, body: { mailOpenTrackingEnabled: true },
  }), 200, 'Enable tracking from account preferences');
  assert.equal(JSON.parse(enabledTracking.body).mailOpenTrackingEnabled, true);
  const persistedTracking = requireStatus(await call(preferencesPath, accountRequest), 200, 'Read saved tracking preference');
  assert.equal(JSON.parse(persistedTracking.body).mailOpenTrackingEnabled, true);

  const flow = await beginOAuth(cookie);
  checkCallback(await call(flow.path, { cookie }), 'state_mismatch');
  const badState = new URL(flow.path, origin);
  badState.searchParams.set('state', 'wrong');
  checkCallback(await call(badState.pathname + badState.search, { cookie: cookie + '; ' + flow.cookie }), 'state_mismatch');
  badState.searchParams.set('state', 'aaaaaaa邮件');
  checkCallback(await call(badState.pathname + badState.search, { cookie: cookie + '; ' + flow.cookie }), 'state_mismatch');
  const finishPath = await oauthBridge(flow, 0);
  checkCallback(await finishOAuth(flow, finishPath), 'login_required');
  const otherSession = await session();
  assert.notEqual(otherSession, cookie, 'Independent administrator session');
  checkCallback(await finishOAuth(flow, finishPath, otherSession), 'expired');
  assert.equal(tokenExchanges(), 0, 'Unbound session must not exchange authorization code');
  const success = await finishOAuth(flow, finishPath, cookie);
  checkCallback(success, 'connected');
  checkCallback(await finishOAuth(flow, finishPath, cookie), 'expired');
  assert.equal(db('psql', '-Atc', `SELECT address FROM facai.mail_accounts WHERE provider_application_id = 'getrich-https-fixture' AND grant_id = 'gmail:${mailbox}'`), mailbox);

  const pubsubPath = '/webhooks/gmail/pubsub';
  const pushEnvelope = {
    subscription: pubsubSubscription,
    message: {
      messageId: 'fixture-delivery',
      publishTime: new Date().toISOString(),
      data: Buffer.from(JSON.stringify({ emailAddress: mailbox, historyId: 105 })).toString('base64url'),
    },
  };
  requireStatus(await call(pubsubPath, { method: 'POST', body: pushEnvelope }), 401, 'Unsigned Pub/Sub push');
  const jwt = signPubSubJwt();
  const invalidPush = structuredClone(pushEnvelope);
  delete invalidPush.message.publishTime;
  requireStatus(await call(pubsubPath, {
    method: 'POST', body: invalidPush, headers: { Authorization: 'Bearer ' + jwt },
  }), 400, 'Signed push missing publishTime');
  const unknownPush = structuredClone(pushEnvelope);
  unknownPush.message.messageId = 'fixture-obsolete-mailbox';
  unknownPush.message.data = Buffer.from(JSON.stringify({ emailAddress: 'unknown@example.test', historyId: 105 })).toString('base64url');
  requireStatus(await call(pubsubPath, {
    method: 'POST', body: unknownPush, headers: { Authorization: 'Bearer ' + jwt },
  }), 204, 'Signed obsolete mailbox push ACK');
  assert.equal(db('psql', '-Atc', "SELECT count(*) FROM facai.gmail_pubsub_notifications WHERE message_id='fixture-obsolete-mailbox'"), '0');
  const baselineEnvelope = {
    subscription: pubsubSubscription,
    message: {
      messageId: 'fixture-baseline',
      publishTime: new Date().toISOString(),
      data: Buffer.from(JSON.stringify({ emailAddress: mailbox, historyId: 100 })).toString('base64url'),
    },
  };
  requireStatus(await call(pubsubPath, {
    method: 'POST', body: baselineEnvelope, headers: { Authorization: 'Bearer ' + jwt },
  }), 204, 'Signed baseline bootstrap');
  for (let i = 0; i < 35; i++) {
    if (db('psql', '-Atc', "SELECT count(*) FROM facai.gmail_pubsub_notifications WHERE message_id = 'fixture-baseline' AND status = 'done'") === '1') break;
    await wait(400);
  }
  assert.equal(db('psql', '-Atc', "SELECT count(*) FROM facai.gmail_pubsub_notifications WHERE message_id = 'fixture-baseline' AND status = 'done'"), '1');
  compose('exec', '-T', 'mock', 'node', '-e',
    "fetch('http://127.0.0.1:9033/fixture-mail-ready',{method:'POST'}).then(r=>r.json()).then(r=>{if(!r.ready)process.exit(1)})");
  // A real incremental messagesAdded now arrives, distinct from the bootstrap.
  pushEnvelope.message.publishTime = new Date().toISOString();
  for (let i = 0; i < 2; i++) {
    requireStatus(await call(pubsubPath, {
      method: 'POST', body: pushEnvelope, headers: { Authorization: 'Bearer ' + jwt },
    }), 204, 'Signed Pub/Sub push delivery');
  }
  for (let i = 0; i < 25; i++) {
    if (db('psql', '-Atc', "SELECT count(*) FROM facai.gmail_pubsub_notifications WHERE message_id = 'fixture-delivery' AND status = 'done'") === '1') break;
    await wait(400);
  }
  assert.equal(db('psql', '-Atc', "SELECT count(*) FROM facai.gmail_pubsub_notifications WHERE message_id = 'fixture-delivery'"), '1');
  assert.equal(db('psql', '-Atc', "SELECT count(*) FROM facai.mail_message_bodies WHERE original_body = 'synthetic webhook body'"), '1');
  assert.equal(db('psql', '-Atc', "SELECT count(*) FROM facai.gmail_pubsub_notifications WHERE message_id = 'fixture-delivery' AND status = 'done'"), '1');
  assert.equal(db('psql', '-Atc', "SELECT count(*) FROM facai.notification_events WHERE kind='mail_new' AND title_label='HTTPS PubSub Fixture' AND target_payload->>'threadId' IS NOT NULL"), '1');
  assert.equal(db('psql', '-Atc', "SELECT count(*) FROM facai.background_jobs j JOIN facai.notification_events e ON j.payload->>'eventId'=e.id::text WHERE j.queue='notifications' AND e.title_label='HTTPS PubSub Fixture'"), '1');

  const pixelToken = randomBytes(32).toString('base64url');
  const pixelDigest = createHash('sha256').update(pixelToken).digest('hex');
  const pixelPath = '/mail-open/' + pixelToken + '.png';
  db('psql', '-qAtc', `SELECT facai.prepare_local_mail_receipt('getrich-https-fixture','google','gmail:${mailbox}','${pixelDigest}'); SELECT facai.confirm_local_mail_receipt('getrich-https-fixture','google','gmail:${mailbox}','${pixelDigest}','fixture-event-message','fixture-thread');`);
  requireStatus(await call(pixelPath), 404, 'Main app hostname cannot track');
  requireStatus(await call('/sign-in', { requestHost: pixelHost }), 403, 'Pixel hostname cannot serve app');
  const pixel = requireStatus(await call(pixelPath, { requestHost: pixelHost }), 200, 'Tracking pixel on isolated hostname');
  assert.equal(pixel.headers['content-type'], 'image/png');
  assert.equal(pixel.headers['cache-control'], 'no-store');
  assert.equal(db('psql', '-Atc', `SELECT opened FROM facai.list_local_mail_receipts('getrich-https-fixture','google','gmail:${mailbox}',ARRAY['fixture-event-message'],false)`), 't');

  const invalidated = await beginOAuth(cookie);
  requireStatus(await call('/api/account/logout', { method: 'POST', cookie, browserOrigin: origin }), 200, 'Logout');
  requireStatus(await call(sessionPath, { cookie }), 401, 'Logged-out session');
  const invalidatedFinishPath = await oauthBridge(invalidated, 1);
  checkCallback(await finishOAuth(invalidated, invalidatedFinishPath), 'login_required');
  checkCallback(await finishOAuth(invalidated, invalidatedFinishPath, cookie), 'login_required');
  assert.equal(tokenExchanges(), 1, 'Only a valid callback reaches the mock token endpoint');

  writeFixture(18481, origin);
  compose('up', '-d', '--force-recreate', '--no-deps', '--wait', '--wait-timeout', '40', 'app', 'proxy');
  await waitForProxy();
  const sameOriginPixel = requireStatus(await call(pixelPath), 200, 'Same-origin tracking pixel on app hostname');
  assert.equal(sameOriginPixel.headers['content-type'], 'image/png');
  assert.equal(sameOriginPixel.headers['cache-control'], 'no-store');
  requireStatus(await call(sessionPath), 401, 'Same-origin protected API still requires session');
  const freshCookie = await session();
  assert.equal(freshCookie.split('=')[0], cookie.split('=')[0], 'Internal port change must not rename session cookie');
  const changedPort = requireStatus(await call(statusPath, { cookie: freshCookie }), 200, 'Integration status after changing PORT');
  assert.equal(JSON.parse(changedPort.body).callbackUrl, callbackUrl);
  await beginOAuth(freshCookie);
  console.log('HTTPS image: trusted TLS, Host/Origin and cookie guards, one-shot Gmail OAuth with encrypted integration settings, Pub/Sub-to-worker archival, isolated tracking pixel and callback invariance across PORT changes.');
} finally {
  try {
    compose('down', '--volumes', '--remove-orphans');
  } finally {
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {
      execFileSync(
        'docker',
        [
          'run',
          '--rm',
          '--pull',
          'never',
          '--network',
          'none',
          '--entrypoint',
          'sh',
          '--mount',
          `type=bind,src=${scratch},dst=/fixture`,
          nodeImage,
          '-ec',
          'find /fixture -mindepth 1 -delete',
        ],
        { stdio: 'ignore' },
      );
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}
