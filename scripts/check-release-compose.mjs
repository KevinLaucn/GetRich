import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const image = 'ghcr.io/getrich-fixtures/workspace@sha256:' + '1'.repeat(64);
const roleNames = ['GETRICH_MAIL_DB_PASSWORD', 'GETRICH_WEBHOOK_DB_PASSWORD',
  'GETRICH_SYNC_DB_PASSWORD', 'GETRICH_PIXEL_DB_PASSWORD'];
const ownerPassword = randomBytes(32).toString('hex');
const rolePasswords = Object.fromEntries(roleNames.map(name => [name, randomBytes(32).toString('hex')]));
const verifier = 'synthetic$verifier#literal';
const masterKey = randomBytes(32).toString('base64url');
function example(name) {
  return Object.fromEntries(readFileSync(name, 'utf8').split(/\r?\n/)
    .filter(line => line && !line.startsWith('#')).map(line => line.split('=')));
}
assert.deepEqual(example('.env.example'), {
  GETRICH_IMAGE: '', PORT: '4180', GETRICH_HOST_BIND: '127.0.0.1', GETRICH_HOST_PORT: '4178',
});
assert.deepEqual(example('config/app.env.example'), {
  GETRICH_PUBLIC_ORIGIN: '', GETRICH_ADMIN_EMAIL: '', GETRICH_ADMIN_VERIFIER: '',
  GETRICH_MASTER_KEY: '', GETRICH_MAIL_PIXEL_ORIGIN: '',
});
assert.deepEqual(example('config/postgres.env.example'), { POSTGRES_PASSWORD: '' });
assert.deepEqual(example('config/database-roles.env.example'),
  Object.fromEntries(roleNames.map(name => [name, ''])));
const directory = mkdtempSync(join(tmpdir(), 'getrich-compose-config-'));

try {
  copyFileSync('docker-compose.example.yml', join(directory, 'docker-compose.yml'));
  mkdirSync(join(directory, 'config'), { mode: 0o700 });
  const writeEnv = (file, values) => writeFileSync(join(directory, file),
    Object.entries(values).map(([key, value]) => key + '=' + value + '\n').join(''), { mode: 0o600 });

  // Stale values in the interpolation-only file must not be injected into service containers.
  writeEnv('.env', { GETRICH_IMAGE: image, GETRICH_HOST_PORT: '14380', PORT: '14379',
    POSTGRES_PASSWORD: 'wrong-interpolation-owner', NYLAS_API_KEY: 'not-a-long-lived-key',
    GETRICH_VAULTWARDEN_PUBLIC_URL: 'https://getrich.example.test/vault' });
  writeEnv('config/app.env', { GETRICH_ADMIN_EMAIL: 'admin@example.test',
    GETRICH_ADMIN_VERIFIER: verifier, GETRICH_MASTER_KEY: masterKey,
    GETRICH_PUBLIC_ORIGIN: 'https://getrich.example.test' });
  writeEnv('config/postgres.env', { POSTGRES_PASSWORD: ownerPassword });
  writeEnv('config/database-roles.env', rolePasswords);
  const composeEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(GETRICH_|POSTGRES_|NYLAS_|ZERNIO_|COMPOSE_|PORT$)/.test(key)));
  const readConfig = (...profileArgs) => JSON.parse(execFileSync('docker', ['compose', '--project-directory', directory,
    ...profileArgs, 'config', '--format', 'json'], { encoding: 'utf8', env: composeEnv }));
  const config = readConfig();

  const { app, migrate, postgres, redis } = config.services;
  assert.deepEqual(Object.keys(config.services).sort(), ['app', 'migrate', 'postgres', 'redis']);
  assert.ok(redis.image.includes('@sha256:'));
  assert.equal(redis.ports, undefined);
  assert.deepEqual(Object.keys(redis.networks), ['database']);
  assert.equal(app.image, image);
  assert.equal(migrate.image, image);
  assert.deepEqual(migrate.command, ['/usr/local/bin/getrich-bootstrap']);
  assert.equal(migrate.restart, 'no');
  assert.equal(app.depends_on.migrate.condition, 'service_completed_successfully');
  assert.equal(migrate.depends_on.postgres.condition, 'service_healthy');
  assert.equal(app.read_only, true);
  assert.equal(migrate.read_only, true);
  assert.equal(app.environment.POSTGRES_PASSWORD, undefined);
  assert.equal(app.environment.GETRICH_MASTER_KEY, masterKey);
  // Some Compose versions escape literal dollar signs when rendering interpolatable JSON.
  assert.equal(app.environment.GETRICH_ADMIN_VERIFIER.replaceAll('$$', () => '$'), verifier);
  assert.equal(migrate.environment.POSTGRES_PASSWORD, ownerPassword);
  assert.equal(postgres.environment.POSTGRES_PASSWORD, ownerPassword);
  assert.equal(migrate.environment.GETRICH_MASTER_KEY, undefined);
  assert.equal(postgres.environment.GETRICH_MASTER_KEY, undefined);
  for (const service of [app, migrate, postgres]) {
    assert.equal(service.environment.NYLAS_API_KEY, undefined);
    assert.equal(service.environment.ZERNIO_API_KEY, undefined);
  }
  for (const name of roleNames) {
    assert.equal(app.environment[name], rolePasswords[name]);
    assert.equal(migrate.environment[name], rolePasswords[name]);
    assert.equal(postgres.environment[name], undefined);
  }
  assert.equal(app.environment.PORT, '14379');
  assert.equal(app.environment.GETRICH_PUBLIC_ORIGIN, 'https://getrich.example.test');
  assert.equal(app.environment.FACAI_APP_DATA_DIR, '/var/lib/getrich/codex');
  assert.equal(app.environment.HOME, '/var/lib/getrich/codex');
  assert.equal(app.volumes[0].type, 'volume');
  assert.equal(app.volumes[0].source, 'codex_data');
  assert.equal(app.volumes[0].target, '/var/lib/getrich/codex');
  assert.ok(config.volumes?.codex_data, 'Expected named volume codex_data');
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
  const withVault = readConfig('--profile', 'vault');
  assert.deepEqual(Object.keys(withVault.services).sort(), ['app','migrate','postgres','redis','vaultwarden']);
  for (const name of ['app','migrate','postgres','redis']) assert.deepEqual(withVault.services[name], config.services[name]);
  const vault = withVault.services.vaultwarden;
  assert.deepEqual(vault.profiles, ['vault']);
  assert.equal(vault.container_name, 'GetRich-Vault');
  assert.equal(vault.image, 'getrich-vault:1.38.0');
  assert.equal(vault.pull_policy, 'never');
  assert.equal(vault.depends_on, undefined);
  assert.deepEqual(Object.keys(vault.networks), ['vault']);
  assert.equal(vault.ports[0].host_ip, '127.0.0.1');
  assert.equal(String(vault.ports[0].published), '8223');
  assert.equal(vault.ports[0].target, 80);
  assert.equal(vault.volumes[0].source, 'vaultwarden_data');
  assert.equal(vault.volumes[0].target, '/data');
  assert.equal(withVault.volumes.vaultwarden_data.external, true);
  assert.equal(withVault.volumes.vaultwarden_data.name, 'getrich-vaultwarden_vaultwarden_data');
  assert.deepEqual(vault.environment, {DOMAIN:'https://getrich.example.test/vault',SIGNUPS_ALLOWED:'false',INVITATIONS_ALLOWED:'false',LOG_LEVEL:'warn'});
  assert.ok(Object.keys(vault.environment).every(key=>!key.includes('PASSWORD')&&!key.includes('TOKEN')));


  // A containerized reverse proxy can join a stable DNS network without database access.
  writeFileSync(join(directory, 'docker-compose.override.yml'), JSON.stringify({
    services: { app: { networks: { edge: { aliases: ['getrich-app'] } } } },
    networks: { edge: { name: 'getrich-proxy', external: true } },
  }));
  const withProxy = readConfig();
  assert.deepEqual(Object.keys(withProxy.services.app.networks).sort(), ['database', 'default', 'edge']);
  assert.equal(withProxy.services.app.networks.default.gw_priority, 1);
  assert.deepEqual(withProxy.services.app.networks.edge.aliases, ['getrich-app']);
  assert.equal(withProxy.networks.edge.external, true);
  assert.deepEqual(Object.keys(withProxy.services.postgres.networks), ['database']);
  assert.deepEqual(Object.keys(withProxy.services.redis.networks), ['database']);
  assert.deepEqual(Object.keys(withProxy.services.migrate.networks), ['database']);
  console.log('Release Compose: one pinned image, three persistent services, scoped credentials, transient bootstrap and isolated database.');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
