import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { get } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';

const image = process.argv[2];
if (!image || image.startsWith('-')) throw new Error('Usage: node scripts/check-release-image.mjs IMAGE');
const name = `getrich-release-${randomBytes(8).toString('hex')}`;
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();

// Resolve the optional services' source graph without running a worker or contacting providers.
docker('run', '--rm', '--network', 'none', '--read-only', '--entrypoint', 'node', image,
  '--input-type=module', '-e', `
    import { access } from 'node:fs/promises';
    import { spawnSync } from 'node:child_process';
    for (const file of ['scripts/nylas-webhook.mjs','scripts/nylas-mail-worker.mjs','scripts/mail-open-pixel.mjs']) {
      await access(file);
      const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
      if (result.status !== 0) process.exit(1);
    }
    await import('./contracts/navigation/page-paths.mjs');
    await import('./contracts/mail/notification-content.mjs');
    await import('./backend/src/core/workspace-postgres.mjs');
    await import('./backend/src/core/background-jobs.mjs');
    await import('./backend/src/modules/integrations/nylas-local.mjs');
    await import('./backend/src/modules/integrations/nylas-webhook.mjs');
    await import('./backend/src/modules/integrations/nylas-webhook-worker.mjs');
    await import('./backend/src/modules/integrations/mail-open-pixel.mjs');
    for (const forbidden of ['/app/frontend','/app/frontend/.env.local','/app/frontend/.env.demo.local','/app/frontend/src/main.jsx']) {
      if (await access(forbidden).then(() => true, () => false)) throw new Error('Unexpected local source in release image: ' + forbidden);
    }
  `);

try {
  docker('run', '-d', '--name', name, '--read-only', '--cap-drop', 'ALL', '-p', '127.0.0.1::4180',
    '-e', 'FACAI_RUNTIME=docker', '-e', 'FACAI_MAIL_PROVIDER=none', '-e', 'PORT=4180',
    '-e', 'FACAI_PUBLIC_PORT=4180', '-e', `FACAI_MASTER_KEY=${randomBytes(32).toString('base64url')}`, image);
  const mapping = docker('port', name, '4180/tcp');
  assert.match(mapping, /^127\.0\.0\.1:\d+$/);
  const request = (path) => new Promise((resolve, reject) => {
    get(`http://${mapping}${path}`, { headers: { Host: 'localhost:4180' }, signal: AbortSignal.timeout(4000) },
      (response) => {
        const data = [];
        response.on('data', (chunk) => data.push(chunk));
        response.on('error', reject);
        response.on('end', () => resolve({ status: response.statusCode,
          contentType: response.headers['content-type'] ?? '', body: Buffer.concat(data) }));
      },
    ).on('error', reject);
  });
  let index;
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      index = await request('/');
      break;
    } catch {
      await wait(400);
    }
  }
  assert.equal(index?.status, 200, 'Release homepage');
  const html = index.body.toString('utf8');
  assert.match(html, /<html[\s>]/i);
  for (const pathname of ['/app/mail', '/app/settings/account', '/sign-in']) {
    const response = await request(pathname);
    assert.equal(response.status, 200, pathname);
    assert.match(response.contentType, /text\/html/i, pathname);
  }
  const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"\s]+\.(?:js|css))"/g)].map((match) => match[1]);
  assert.ok(assets.some((asset) => asset.endsWith('.js')), 'Built script referenced by homepage');
  for (const asset of assets) {
    const response = await request(asset);
    assert.equal(response.status, 200, asset);
    assert.match(response.contentType, /javascript|text\/css/i, asset);
  }
  // These routes are intentionally not production capabilities yet; do not pass by serving SPA HTML.
  for (const pathname of ['/api/account/session', '/api/account/integrations/frankfurter',
    '/api/account/integrations/zernio/status', '/api/integrations/nylas/mail/accounts', '/assets/not-built.js']) {
    const response = await request(pathname);
    assert.equal(response.status, 404, pathname);
    assert.doesNotMatch(response.contentType, /text\/html/i, pathname);
  }
  console.log('Release image: pages, assets, bundled mail entry points and disabled development/API boundaries verified.');
} catch (error) {
  try { console.error(docker('logs', name)); } catch { /* Container did not start. */ }
  throw error;
} finally {
  try { docker('rm', '-f', name); } catch { /* No container to remove. */ }
}
