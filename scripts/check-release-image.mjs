import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';

const image = process.argv[2];
if (!image || image.startsWith('-')) throw new Error('Usage: node scripts/check-release-image.mjs IMAGE');
const name = `getrich-release-${randomBytes(8).toString('hex')}`;
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();

// Verify the production image has only the two production Rust binaries + dist/, and zero Node/source/secret files.
docker('run', '--rm', '--network', 'none', '--read-only', '--entrypoint', 'sh', image, '-eu', '-c', `
  if command -v node >/dev/null 2>&1; then
    echo "Unexpected Node.js runtime in Rust production image" >&2
    exit 1
  fi
  for bin in /usr/local/bin/getrich-app /usr/local/bin/getrich-bootstrap /usr/local/bin/codex; do
    test -x "$bin"
  done
  /usr/local/bin/codex --version >/dev/null
  test -f /app/dist/index.html
  for bin in getrich-mail-webhook getrich-mail-worker getrich-mail-pixel; do
    test ! -e "/usr/local/bin/$bin"
  done
  for forbidden in /app/app /app/frontend /app/backend /app/dev /app/.env /app/app/frontend/.env.local /app/app/frontend/.env.demo.local; do
    if [ -e "$forbidden" ]; then
      echo "Unexpected local source or secret in release image: $forbidden" >&2
      exit 1
    fi
  done
`);

// Verify UID 1000 can write synthetic Codex state to a fresh named volume under a read-only root
// and read it back after container recreation.
const codexVol = `getrich-codex-persist-${randomBytes(6).toString('hex')}`;
try {
  docker('volume', 'create', codexVol);
  docker(
    'run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL',
    '-v', `${codexVol}:/var/lib/getrich/codex`,
    '--entrypoint', 'sh', image, '-eu', '-c',
    'test "$(id -u)" = "1000" && mkdir -p /var/lib/getrich/codex/codex && printf "%s" "{\\"synthetic\\":true}" > /var/lib/getrich/codex/codex/auth-state.json',
  );
  const persisted = docker(
    'run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL',
    '-v', `${codexVol}:/var/lib/getrich/codex`,
    '--entrypoint', 'cat', image, '/var/lib/getrich/codex/codex/auth-state.json',
  );
  assert.equal(persisted, '{"synthetic":true}');
} finally {
  try { docker('volume', 'rm', '-f', codexVol); } catch {}
}

try {
  docker('run', '-d', '--name', name, '--read-only', '--cap-drop', 'ALL', '-p', '127.0.0.1::4180',
    '-e', 'FACAI_RUNTIME=docker', '-e', 'FACAI_MAIL_PROVIDER=none', '-e', 'PORT=4180',
    '-e', 'FACAI_PUBLIC_PORT=4180', '-e', `FACAI_MASTER_KEY=${randomBytes(32).toString('base64url')}`, image);
  const mapping = docker('port', name, '4180/tcp');
  assert.match(mapping, /^127\.0\.0\.1:\d+$/);
  const request = (path, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
    httpRequest(`http://${mapping}${path}`, { method, headers: { Host: 'localhost:4180', ...headers }, signal: AbortSignal.timeout(4000) },
      (response) => {
        const data = [];
        response.on('data', (chunk) => data.push(chunk));
        response.on('error', reject);
        response.on('end', () => resolve({ status: response.statusCode,
          headers: response.headers, contentType: response.headers['content-type'] ?? '', body: Buffer.concat(data) }));
      },
    ).on('error', reject).end();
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
  for (const [path, title] of [
    ['/privacy', '隐私政策'],
    ['/terms', '服务条款'],
    ['/data-deletion', '数据删除说明'],
  ]) {
    const response = await request(path);
    assert.equal(response.status, 200, path);
    assert.match(response.contentType, /text\/html/i, path);
    const document = response.body.toString('utf8');
    assert.ok(document.includes(`>${title}</h1>`), path);
    assert.doesNotMatch(document, /id="root"/, path);
  }
  const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"\s]+\.(?:js|css))"/g)].map((match) => match[1]);
  assert.ok(assets.some((asset) => asset.endsWith('.js')), 'Built script referenced by homepage');
  for (const asset of assets) {
    const response = await request(asset);
    assert.equal(response.status, 200, asset);
    assert.match(response.contentType, /javascript|text\/css/i, asset);
  }
  const script = assets.find((asset) => asset.endsWith('.js'));
  const identity = await request(script, { 'Accept-Encoding': 'identity' });
  assert.equal(identity.headers['content-encoding'], undefined);
  assert.match(identity.headers.vary ?? '', /(?:^|,\s*)accept-encoding(?:$|,)/i);
  assert.match(identity.headers['cache-control'] ?? '', /immutable/);
  for (const [encoding, decompress, extension] of [
    ['br', brotliDecompressSync, 'br'], ['gzip', gunzipSync, 'gz'],
  ]) {
    const encoded = await request(script, { 'Accept-Encoding': encoding });
    assert.equal(encoded.status, 200);
    assert.equal(encoded.headers['content-encoding'], encoding);
    assert.equal(encoded.contentType, identity.contentType);
    assert.equal(encoded.headers['cache-control'], identity.headers['cache-control']);
    assert.notEqual(encoded.headers.etag, identity.headers.etag);
    assert.equal(encoded.headers.vary, identity.headers.vary);
    assert.ok(encoded.body.length < identity.body.length);
    assert.deepEqual(decompress(encoded.body), identity.body);
    const head = await request(script, { 'Accept-Encoding': encoding }, 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.headers['content-encoding'], encoding);
    assert.equal(Number(head.headers['content-length']), encoded.body.length);
    assert.equal(head.headers.etag, encoded.headers.etag);
    assert.equal(head.body.length, 0);
    const revalidated = await request(script, {
      'Accept-Encoding': encoding, 'If-None-Match': encoded.headers.etag,
    });
    assert.equal(revalidated.status, 304);
    assert.equal(revalidated.headers.vary, identity.headers.vary);
    assert.equal(revalidated.body.length, 0);
    assert.equal((await request(script, {
      'Accept-Encoding': encoding, 'If-None-Match': identity.headers.etag,
    })).status, 200);
    assert.equal((await request(`${script}.${extension}`)).status, 404);
    console.log(`Release JS over HTTP: ${encoding} ${encoded.body.length} vs identity ${identity.body.length} bytes`);
  }
  const excluded = await request(script, { 'Accept-Encoding': 'br;q=0, gzip;q=0' });
  assert.equal(excluded.headers['content-encoding'], undefined);
  assert.deepEqual(excluded.body, identity.body);
  assert.equal((await request(script, { 'Accept-Encoding': '*;q=0' })).status, 406);
  const htmlWithEncoding = await request('/sign-in', { 'Accept-Encoding': 'br, gzip' });
  assert.equal(htmlWithEncoding.headers['content-encoding'], undefined);
  assert.match(htmlWithEncoding.headers['cache-control'] ?? '', /no-cache/);
  // These routes are intentionally not production capabilities yet; do not pass by serving SPA HTML.
  for (const pathname of ['/api/account/session', '/api/account/integrations/frankfurter',
    '/api/account/integrations/zernio/status', '/api/mail/accounts', '/api/integrations/nylas/mail/accounts', '/assets/not-built.js']) {
    const response = await request(pathname);
    assert.equal(response.status, 404, pathname);
    assert.doesNotMatch(response.contentType, /text\/html/i, pathname);
  }
  console.log('Release image: pages, assets, embedded bootstrap and disabled development/API boundaries verified.');
} catch (error) {
  try { console.error(docker('logs', name)); } catch { /* Container did not start. */ }
  throw error;
} finally {
  try { docker('rm', '-f', name); } catch { /* No container to remove. */ }
}
