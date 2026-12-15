import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const image = 'ghcr.io/getrich-fixtures/workspace@sha256:' + '1'.repeat(64);
const config = (profiles = [], overrides = {}) => JSON.parse(execFileSync('docker', [
  'compose', '--env-file', '.env.example', '-f', 'docker-compose.example.yml',
  ...profiles.flatMap((profile) => ['--profile', profile]), 'config', '--format', 'json',
], { encoding: 'utf8', env: { ...process.env, GETRICH_IMAGE: image, ...overrides } }));

assert.deepEqual(Object.keys(config().services).sort(), ['app', 'postgres']);
const withMail = config(['mail-webhook', 'mail-tracking']);
for (const name of ['app', 'mail-webhook', 'mail-worker', 'mail-pixel']) {
  const service = withMail.services[name];
  assert.equal(service.image, image, name);
  assert.equal(service.pull_policy, 'never', name);
  assert.equal(service.build, undefined, `${name} must not build on the server`);
  assert.equal(service.read_only, true, name);
  for (const port of service.ports ?? []) assert.equal(port.host_ip, '127.0.0.1', name);
}
for (const name of ['FACAI_PREVIEW_MODE', 'FACAI_LOCAL_MAIL_WRITES', 'FACAI_LOCAL_MAIL_SYNC', 'FACAI_WEB_PUSH', 'ZERNIO_API_KEY']) {
  assert.equal(withMail.services.app.environment[name], undefined, `${name} is not a release setting`);
}
assert.ok(!withMail.services.postgres.ports?.length && !withMail.services['mail-worker'].ports?.length);
assert.equal(withMail.volumes.pgdata.external, true);
assert.equal(withMail.networks.database.internal, true);
const origin = 'https://getrich.example.test';
const https = config(['https', 'mail-webhook', 'mail-tracking'], {
  FACAI_PUBLIC_ORIGIN: origin,
  PORT: '14379',
  FACAI_PUBLIC_PORT: '14380',
  FACAI_PG_VOLUME: 'getrich-check-isolated-pgdata',
  FACAI_MAIL_WEBHOOK_PORT: '14381',
  FACAI_MAIL_PIXEL_PORT: '14382',
});
const app = https.services.app;
const proxy = https.services['https-proxy'];
assert.equal(app.environment.FACAI_PUBLIC_ORIGIN, origin);
assert.equal(proxy.environment.FACAI_PUBLIC_ORIGIN, origin);
assert.equal(app.environment.PORT, '14379');
assert.equal(proxy.environment.PORT, '14379');
assert.equal(app.ports[0].target, 14379);
assert.equal(String(app.ports[0].published), '14380');
assert.equal(app.ports[0].host_ip, '127.0.0.1');
assert.deepEqual(proxy.ports.map((port) => port.target).sort((a, b) => a - b), [80, 443]);
assert.equal(proxy.depends_on.app.condition, 'service_healthy');
assert.ok(!Object.hasOwn(proxy.networks, 'database'), 'Proxy must not join the database network');
assert.equal(https.volumes.pgdata.name, 'getrich-check-isolated-pgdata');
for (const [name, port] of [['mail-webhook', 14381], ['mail-pixel', 14382]]) {
  assert.equal(https.services[name].environment.PORT, String(port));
  assert.equal(https.services[name].ports[0].target, port);
  assert.equal(https.services[name].ports[0].host_ip, '127.0.0.1');
}
console.log('Release Compose: pinned images, isolated profiles, TLS ingress and configurable ports verified.');
