import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const image = process.argv[2];
if (!image || image.startsWith('-')) throw new Error('Usage: node scripts/check-production-compose-image.mjs IMAGE');
const migrationCount = readdirSync('app/backend/migrations').filter(name => /^[0-9]{4}_.+\.sql$/.test(name)).length;
const project = 'getrich-compose-' + randomBytes(8).toString('hex');
const directory = mkdtempSync(join(tmpdir(), 'getrich-release-compose-'));
const dockerEnv = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !/^(GETRICH_|POSTGRES_|GMAIL_|GOOGLE_|ZERNIO_|COMPOSE_|PORT$)/.test(key)));
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', env: dockerEnv }).trim();
const compose = (...args) => docker('compose', '-p', project, '--project-directory', directory, ...args);
const query = (sql, database = 'facai') =>
  compose('exec', '-T', 'postgres', 'psql', '-XAt', '-U', 'facai_owner', '-d', database, '-v', 'ON_ERROR_STOP=1', '-c', sql);
const freePort = await new Promise((resolve, reject) => {
  const listener = createServer().once('error', reject);
  listener.listen(0, '127.0.0.1', () => {
    const { port } = listener.address();
    listener.close((error) => error ? reject(error) : resolve(port));
  });
});

let configured = false;
try {
  copyFileSync('docker-compose.example.yml', join(directory, 'docker-compose.yml'));
  const secrets = docker('run', '--rm', '--pull', 'never', '--network', 'none', image,
    '/usr/local/bin/getrich-app', '--generate-deployment-secrets');
  const entries = Object.fromEntries(secrets.split('\n').map(line => line.split('=')));
  assert.deepEqual(Object.keys(entries).sort(), ['GETRICH_MASTER_KEY', 'POSTGRES_PASSWORD',
    'GETRICH_MAIL_DB_PASSWORD', 'GETRICH_WEBHOOK_DB_PASSWORD', 'GETRICH_SYNC_DB_PASSWORD',
    'GETRICH_PIXEL_DB_PASSWORD'].sort());
  assert.equal(new Set(Object.values(entries)).size, 6);
  assert.match(entries.GETRICH_MASTER_KEY, /^[A-Za-z0-9_-]{43}$/);
  for (const [key, value] of Object.entries(entries)) {
    if (key !== 'GETRICH_MASTER_KEY') assert.match(value, /^[a-f0-9]{64}$/);
  }

  const email = 'bootstrap@example.test';
  const password = randomBytes(24).toString('base64url');
  const verifier = execFileSync(process.execPath, ['scripts/admin-password-verifier.mjs', email], {
    input: password, encoding: 'utf8',
  }).trim();
  const privateEnv = (path, ...lines) => writeFileSync(join(directory, path), [...lines, ''].join('\n'), { mode: 0o600 });
  mkdirSync(join(directory, 'config'), { mode: 0o700 });
  privateEnv('.env',
    `GETRICH_IMAGE=${image}`,
    `GETRICH_HOST_PORT=${freePort}`,
  );
  privateEnv('config/app.env',
    `GETRICH_ADMIN_EMAIL=${email}`,
    `GETRICH_ADMIN_VERIFIER=${verifier}`,
    `GETRICH_MASTER_KEY=${entries.GETRICH_MASTER_KEY}`,
  );
  privateEnv('config/postgres.env', `POSTGRES_PASSWORD=${entries.POSTGRES_PASSWORD}`);
  privateEnv('config/database-roles.env', ...Object.entries(entries)
    .filter(([key]) => key.endsWith('_DB_PASSWORD')).map(([key, value]) => key + '=' + value));
  assert.deepEqual(readdirSync(directory).sort(), ['.env', 'config', 'docker-compose.yml']);
  configured = true;
  compose('up', '-d', '--wait', '--wait-timeout', '90', 'app', 'redis');

  const running = compose('ps', '--status', 'running', '--services').split('\n').sort();
  assert.deepEqual(running, ['app', 'postgres', 'redis']);
  const migrateId = compose('ps', '-a', '-q', 'migrate');
  assert.equal(docker('inspect', migrateId, '--format', '{{.State.ExitCode}}'), '0');
  const pgId = compose('ps', '-q', 'postgres');
  assert.equal(docker('inspect', pgId, '--format', '{{json .HostConfig.PortBindings}}'), '{}');
  const appId = compose('ps', '-q', 'app');
  const envKeys = JSON.parse(docker('inspect', appId, '--format', '{{json .Config.Env}}')).map(s => s.split('=')[0]);
  assert.ok(!envKeys.includes('POSTGRES_PASSWORD'));
  const pgMount = JSON.parse(docker('inspect', pgId, '--format', '{{json .Mounts}}'))
    .find(entry => entry.Destination === '/var/lib/postgresql/data');
  assert.equal(pgMount.Type, 'bind');
  assert.ok(pgMount.Source.endsWith(join(directory.split('/').at(-1), 'data', 'postgres')));
  assert.equal(compose('exec', '-T', 'postgres', 'cat', '/var/lib/postgresql/data/PG_VERSION'), '16');
  const ledger = () => query('SELECT version, checksum, applied_at FROM facai.schema_migrations ORDER BY version');
  const before = ledger();
  assert.equal(before.split('\n').length, migrationCount);
  assert.match(compose('logs', '--no-log-prefix', 'migrate'), new RegExp(`${migrationCount} migrations applied, 0 already recorded`));

  const origin = `http://127.0.0.1:${freePort}`;
  const account = (path, options = {}) => fetch(origin + '/api/account/' + path, {
    method: options.body ? 'POST' : 'GET',
    headers: {
      Origin: origin, 'Content-Type': 'application/json', Connection: 'close',
      ...(options.cookie ? { Cookie: options.cookie } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(5000),
  });
  const login = async (oldCookie, currentPassword = password) => {
    const response = await account('login', { body: { email, password: currentPassword }, cookie: oldCookie });
    assert.equal(response.status, 200);
    const header = response.headers.get('set-cookie') ?? '';
    assert.match(header, /Max-Age=28800; HttpOnly; Secure; SameSite=Strict/);
    await response.body?.cancel();
    return header.split(';', 1)[0];
  };
  const sessionStatus = async (cookie) => {
    const response = await account('session', { cookie });
    if (response.ok) assert.equal((await response.json()).email, email);
    else await response.body?.cancel();
    return response.status;
  };
  const mailAuth = async (path, cookie) => {
    const response = await fetch(origin + '/api/mail/' + path, {
      headers: {
        Origin: origin, 'Sec-Fetch-Site': 'same-origin', Connection: 'close',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      signal: AbortSignal.timeout(5000),
    });
    return [response.status, (await response.json()).error];
  };
  const originalCookie = await login();
  assert.equal(await sessionStatus(originalCookie), 200);
  assert.equal(await sessionStatus(), 401);
  const rawWebToken = originalCookie.split('=')[1];
  assert.match(rawWebToken, /^[a-f0-9]{64}$/);
  const storedDigest = query('SELECT token_digest FROM facai.web_account_sessions');
  assert.match(storedDigest, /^[a-f0-9]{64}$/);
  assert.notEqual(storedDigest, rawWebToken);
  assert.equal(query("SELECT has_table_privilege('getrich_mail_sync', 'facai.web_account_sessions', 'SELECT')"), 'f');
  const page = async (path) => {
    const response = await fetch(`http://127.0.0.1:${freePort}${path}`, { headers: { Connection: 'close' }, signal: AbortSignal.timeout(5000) });
    await response.body?.cancel();
    return response.status;
  };
  assert.equal(await page('/sign-in'), 200);
  assert.equal(await page('/webhooks/nylas?challenge=disabled'), 404);
  assert.equal(await page('/api/integrations/nylas/status'), 404);

  // Redis is an accelerator, not a requirement for a new App process.
  compose('stop', 'redis');
  compose('up', '-d', '--no-deps', '--force-recreate', '--wait', '--wait-timeout', '60', 'app');
  assert.deepEqual(compose('ps', '--status', 'running', '--services').split('\n').sort(), ['app', 'postgres']);
  assert.equal(await page('/sign-in'), 200, 'App must cold-start without Redis');
  assert.equal(await sessionStatus(originalCookie), 200, 'Same browser cookie must survive App replacement without Redis');
  assert.equal(compose('ps', '-q', 'postgres'), pgId, 'Redis degradation must not replace PostgreSQL');
  assert.equal(ledger(), before, 'Redis degradation must not replace the migration ledger');
  const degradedAppId = compose('ps', '-q', 'app');
  assert.notEqual(degradedAppId, appId);
  const protectedMailPaths = [
    'accounts',
    'send/00000000-0000-0000-0000-000000000001',
  ];
  query('REVOKE SELECT ON facai.web_account_sessions FROM getrich_mail_app');
  try {
    assert.equal(await sessionStatus(originalCookie), 503, 'A storage failure is not a logout or an auth bypass');
    for (const path of protectedMailPaths) {
      assert.deepEqual(await mailAuth(path, originalCookie), [503, 'account_api_unavailable'], path);
      assert.deepEqual(await mailAuth(path), [401, 'login_required'], path);
    }
  } finally {
    query('GRANT SELECT ON facai.web_account_sessions TO getrich_mail_app');
  }
  assert.equal(await sessionStatus(originalCookie), 200);
  for (const path of protectedMailPaths) {
    const [status] = await mailAuth(path, originalCookie);
    assert.ok(status !== 401 && status !== 503, `The original cookie must recover for ${path}`);
  }
  compose('up', '-d', '--wait', '--wait-timeout', '60', 'redis');
  assert.deepEqual(compose('ps', '--status', 'running', '--services').split('\n').sort(), ['app', 'postgres', 'redis']);
  assert.equal(compose('ps', '-q', 'app'), degradedAppId, 'Redis recovery must not recreate App');
  assert.equal(await page('/mail-open/' + 'A'.repeat(43) + '.png'), 404);
  const rotatedCookie = await login(originalCookie);
  assert.notEqual(rotatedCookie, originalCookie);
  assert.equal(await sessionStatus(originalCookie), 401, 'Re-login must revoke the previous cookie');
  assert.equal(await sessionStatus(rotatedCookie), 200);
  const logout = await account('logout', { cookie: rotatedCookie, body: {} });
  assert.equal(logout.status, 200);
  await logout.body?.cancel();

  query("CREATE TABLE public.fixture_retained (value text NOT NULL); INSERT INTO public.fixture_retained VALUES ('retained')");
  assert.match(compose('run', '--rm', '--no-deps', 'migrate'), new RegExp(`0 migrations applied, ${migrationCount} already recorded`));
  compose('up', '-d', '--no-deps', '--force-recreate', '--wait', '--wait-timeout', '60', 'app');
  assert.equal(compose('ps', '-q', 'postgres'), pgId, 'application upgrade must not replace PostgreSQL');
  assert.notEqual(compose('ps', '-q', 'app'), degradedAppId);
  assert.equal(ledger(), before);
  assert.equal(query('SELECT value FROM public.fixture_retained'), 'retained');
  assert.equal(await page('/sign-in'), 200);
  assert.equal(await sessionStatus(rotatedCookie), 401, 'Logged-out cookie must stay revoked after restart');
  const expiringCookie = await login();
  assert.equal(await sessionStatus(expiringCookie), 200);
  query("UPDATE facai.web_account_sessions SET expires_at = now() - interval '1 second'");
  assert.equal(await sessionStatus(expiringCookie), 401, 'An expired token is not accepted');
  const beforeRotationCookie = await login();
  const nextPassword = randomBytes(24).toString('base64url');
  const nextVerifier = execFileSync(process.execPath, ['scripts/admin-password-verifier.mjs', email], {
    input: nextPassword, encoding: 'utf8',
  }).trim();
  privateEnv('config/app.env',
    `GETRICH_ADMIN_EMAIL=${email}`,
    `GETRICH_ADMIN_VERIFIER=${nextVerifier}`,
    `GETRICH_MASTER_KEY=${entries.GETRICH_MASTER_KEY}`,
  );
  compose('up', '-d', '--no-deps', '--force-recreate', '--wait', '--wait-timeout', '60', 'app');
  assert.equal(await sessionStatus(beforeRotationCookie), 401, 'Credential rotation must invalidate the old cookie');
  assert.equal(await sessionStatus(await login(undefined, nextPassword)), 200);

  // Archive and restore only this throwaway database; production procedures use a separate deployment.
  const dump = execFileSync('docker', ['exec', pgId, 'pg_dump', '-Fc', '-U', 'facai_owner', '-d', 'facai']);
  query('CREATE DATABASE restore_fixture');
  execFileSync('docker', ['exec', '-i', pgId, 'pg_restore', '--exit-on-error', '-U', 'facai_owner', '-d', 'restore_fixture'], { input: dump });
  assert.equal(query('SELECT value FROM public.fixture_retained', 'restore_fixture'), 'retained');
  assert.equal(query('SELECT count(*) FROM facai.schema_migrations', 'restore_fixture'), String(migrationCount));
  console.log('Production image: Compose install, Redis-off App replacement, Web session persistence, rotation, expiry and logout, migration replay and backup/restore passed.');
} finally {
  try {
    if (configured) compose('down', '--volumes', '--remove-orphans');
    const data = join(directory, 'data');
    if (existsSync(data)) {
      const postgresImage = readFileSyncTemplateImage();
      // PostgreSQL writes bind-directory contents as its own UID on Linux.
      docker('run', '--rm', '--pull', 'never', '--network', 'none', '--entrypoint', 'sh',
        '--mount', 'type=bind,src=' + data + ',dst=/fixture', postgresImage,
        '-ec', 'find /fixture -mindepth 1 -delete');
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function readFileSyncTemplateImage() {
  const rendered = JSON.parse(compose('config', '--format', 'json'));
  return rendered.services.postgres.image;
}
