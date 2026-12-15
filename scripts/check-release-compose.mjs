import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const image = 'ghcr.io/getrich-fixtures/workspace@sha256:' + '1'.repeat(64);
const roleNames = ['GETRICH_MAIL_DB_PASSWORD', 'GETRICH_WEBHOOK_DB_PASSWORD',
  'GETRICH_SYNC_DB_PASSWORD', 'GETRICH_PIXEL_DB_PASSWORD'];
const config = JSON.parse(execFileSync('docker', [
  'compose', '--env-file', '.env.example', '-f', 'docker-compose.example.yml', 'config', '--format', 'json',
], {
  encoding: 'utf8',
  env: {
    ...process.env,
    ...Object.fromEntries(['POSTGRES_PASSWORD', ...roleNames].map(name => [name, randomBytes(32).toString('hex')])),
    GETRICH_IMAGE: image, GETRICH_ADMIN_EMAIL: 'admin@example.test',
    GETRICH_ADMIN_VERIFIER: 'synthetic-verifier', GETRICH_MASTER_KEY: randomBytes(32).toString('base64url'),
    GETRICH_PUBLIC_ORIGIN: 'https://getrich.example.test', GETRICH_HOST_PORT: '14380', PORT: '14379',
  },
}));
const { app, migrate, postgres } = config.services;
assert.deepEqual(Object.keys(config.services).sort(), ['app', 'migrate', 'postgres']);
assert.equal(app.image, image);
assert.equal(migrate.image, image);
assert.deepEqual(migrate.command, ['/usr/local/bin/getrich-bootstrap']);
assert.equal(migrate.restart, 'no');
assert.equal(app.depends_on.migrate.condition, 'service_completed_successfully');
assert.equal(migrate.depends_on.postgres.condition, 'service_healthy');
assert.equal(app.read_only, true);
assert.equal(migrate.read_only, true);
assert.equal(app.environment.POSTGRES_PASSWORD, undefined, 'owner credential must not reach app');
assert.equal(migrate.environment.NYLAS_API_KEY, undefined);
assert.equal(migrate.environment.GETRICH_MASTER_KEY, undefined);
for (const name of roleNames) assert.equal(app.environment[name], migrate.environment[name]);
assert.equal(app.environment.PORT, '14379');
assert.equal(app.environment.GETRICH_PUBLIC_ORIGIN, 'https://getrich.example.test');
assert.equal(app.ports[0].host_ip, '127.0.0.1');
assert.equal(app.ports[0].target, 14379);
assert.equal(String(app.ports[0].published), '14380');
assert.equal(postgres.ports, undefined);
assert.equal(postgres.volumes[0].type, 'bind');
assert.ok(postgres.volumes[0].source.endsWith('/data/postgres'));
assert.equal(postgres.volumes[0].target, '/var/lib/postgresql/data');
assert.equal(config.networks.database.internal, true);
assert.deepEqual(Object.keys(postgres.networks), ['database']);
assert.deepEqual(Object.keys(migrate.networks), ['database']);
assert.equal(app.profiles, undefined);
console.log('Release Compose: one pinned image, two persistent services, transient bootstrap and isolated database.');
