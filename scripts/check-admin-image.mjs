import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { setTimeout } from 'node:timers/promises';

const image = process.argv[2];
if (!image || image.startsWith('-')) throw new Error('Usage: node scripts/check-admin-image.mjs IMAGE');
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const name = 'getrich-admin-check-' + randomBytes(6).toString('hex');
const email = 'admin@example.test';
const password = randomBytes(24).toString('base64url');
const verifier = execFileSync(process.execPath, ['scripts/admin-password-verifier.mjs', email], { input: password, encoding: 'utf8' }).trim();
try {
  docker('run', '-d', '--pull', 'never', '--name', name, '--read-only', '--cap-drop', 'ALL',
    '-p', '127.0.0.1::4180', '-e', 'FACAI_RUNTIME=docker', '-e', 'FACAI_MAIL_PROVIDER=none',
    '-e', 'PORT=4180', '-e', 'FACAI_PUBLIC_PORT=4180',
    '-e', 'FACAI_SUPER_ADMIN_EMAIL=' + email, '-e', 'FACAI_SUPER_ADMIN_VERIFIER=' + verifier,
    '-e', 'FACAI_MASTER_KEY=' + randomBytes(32).toString('base64url'), image);
  const address = docker('port', name, '4180/tcp');
  const origin = 'http://localhost:4180';
  const call = (path, { method = 'GET', body, cookie, site = origin } = {}) =>
    new Promise((resolve, reject) => {
      const data = body && JSON.stringify(body);
      const req = request('http://' + address + path, {
        method, headers: { Host: 'localhost:4180', Origin: site,
          ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
          ...(cookie ? { Cookie: cookie } : {}) },
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers,
          json: () => JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.setTimeout(3000, () => req.destroy(new Error('Request timed out')));
      req.end(data);
    });
  let initial;
  for (let i = 0; i < 20; i++) {
    try { initial = await call('/api/account/session'); break; } catch { await setTimeout(250); }
  }
  assert.equal(initial?.status, 401);
  const login = (body, site) => call('/api/account/login', { method: 'POST', body, site });
  assert.equal((await login({ email, password }, 'https://other.example.test')).status, 403);
  assert.equal((await login({ email: 'other@example.test', password })).status, 401);
  assert.equal((await login({ email, password: 'incorrect' })).status, 401);
  const response = await login({ email, password });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { email, isSuperAdmin: true });
  const header = response.headers['set-cookie'][0];
  assert.match(header, /; HttpOnly; Secure; SameSite=Strict/);
  assert.equal(response.headers['cache-control'], 'no-store');
  const cookie = header.split(';')[0];
  assert.equal((await call('/api/account/session', { cookie })).status, 200);
  assert.equal((await call('/api/account/logout', { method: 'POST', cookie })).status, 200);
  assert.equal((await call('/api/account/session', { cookie })).status, 401);
  assert.equal((await call('/@vite/client')).status, 404);
  assert.equal((await call('/api/integrations/nylas/mail/accounts')).status, 404);
  console.log('Production admin: server-side credentials, cookie, cross-origin rejection, session and logout verified.');
} finally {
  execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
}
