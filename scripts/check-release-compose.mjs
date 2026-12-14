import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const image = 'ghcr.io/getrich-fixtures/workspace@sha256:' + '1'.repeat(64);
const config = (...profiles) => JSON.parse(execFileSync('docker', [
  'compose', '--env-file', '.env.example', '-f', 'docker-compose.example.yml',
  ...profiles.flatMap((profile) => ['--profile', profile]), 'config', '--format', 'json',
], { encoding: 'utf8', env: { ...process.env, GETRICH_IMAGE: image } }));

assert.deepEqual(Object.keys(config().services).sort(), ['app', 'postgres']);
const withMail = config('mail-webhook', 'mail-tracking');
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
console.log('Release Compose: default and optional profiles use one pinned image and keep private deployment boundaries.');
