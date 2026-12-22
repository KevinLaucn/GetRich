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
  .filter(([key]) => !/^(GETRICH_|POSTGRES_|NYLAS_|ZERNIO_|COMPOSE_|PORT$)/.test(key)));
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
  const login = await fetch(origin + '/api/account/login', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', Connection: 'close' },
    body: JSON.stringify({ email, password }), signal: AbortSignal.timeout(5000),
  });
  assert.equal(login.status, 200);
  assert.match(login.headers.get('set-cookie') ?? '', /HttpOnly; Secure; SameSite=Strict/);
  const page = async (path) => {
    const response = await fetch(`http://127.0.0.1:${freePort}${path}`, { headers: { Connection: 'close' }, signal: AbortSignal.timeout(5000) });
    await response.body?.cancel();
    return response.status;
  };
  assert.equal(await page('/sign-in'), 200);
  assert.equal(await page('/webhooks/nylas?challenge=disabled'), 404);

  // Redis is an accelerator, not a requirement for a new App process.
  compose('stop', 'redis');
  compose('up', '-d', '--no-deps', '--force-recreate', '--wait', '--wait-timeout', '60', 'app');
  assert.deepEqual(compose('ps', '--status', 'running', '--services').split('\n').sort(), ['app', 'postgres']);
  assert.equal(await page('/sign-in'), 200, 'App must cold-start without Redis');
  assert.equal(compose('ps', '-q', 'postgres'), pgId, 'Redis degradation must not replace PostgreSQL');
  assert.equal(ledger(), before, 'Redis degradation must not replace the migration ledger');
  const degradedAppId = compose('ps', '-q', 'app');
  assert.notEqual(degradedAppId, appId);
  compose('up', '-d', '--wait', '--wait-timeout', '60', 'redis');
  assert.deepEqual(compose('ps', '--status', 'running', '--services').split('\n').sort(), ['app', 'postgres', 'redis']);
  assert.equal(compose('ps', '-q', 'app'), degradedAppId, 'Redis recovery must not recreate App');
  assert.equal(await page('/mail-open/' + 'A'.repeat(43) + '.png'), 404);

  query("CREATE TABLE public.fixture_retained (value text NOT NULL); INSERT INTO public.fixture_retained VALUES ('retained')");
  assert.match(compose('run', '--rm', '--no-deps', 'migrate'), new RegExp(`0 migrations applied, ${migrationCount} already recorded`));
  compose('up', '-d', '--no-deps', '--force-recreate', '--wait', '--wait-timeout', '60', 'app');
  assert.equal(compose('ps', '-q', 'postgres'), pgId, 'application upgrade must not replace PostgreSQL');
  assert.notEqual(compose('ps', '-q', 'app'), degradedAppId);
  assert.equal(ledger(), before);
  assert.equal(query('SELECT value FROM public.fixture_retained'), 'retained');
  assert.equal(await page('/sign-in'), 200);

  // Archive and restore only this throwaway database; production procedures use a separate deployment.
  const dump = execFileSync('docker', ['exec', pgId, 'pg_dump', '-Fc', '-U', 'facai_owner', '-d', 'facai']);
  query('CREATE DATABASE restore_fixture');
  execFileSync('docker', ['exec', '-i', pgId, 'pg_restore', '--exit-on-error', '-U', 'facai_owner', '-d', 'restore_fixture'], { input: dump });
  assert.equal(query('SELECT value FROM public.fixture_retained', 'restore_fixture'), 'retained');
  assert.equal(query('SELECT count(*) FROM facai.schema_migrations', 'restore_fixture'), String(migrationCount));
  console.log('Production image: fresh Compose install with scoped env files, Redis-enabled startup, Redis-off cold startup, app upgrade, migration replay and backup/restore passed.');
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
