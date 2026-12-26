import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { releaseChangesFromArtifact } from './changelog-notes.mjs';

const root = new URL('../../', import.meta.url);
const config = JSON.parse(
  readFileSync(new URL('app/desktop/windows/src-tauri/tauri.conf.json', root)),
);
const feed = new URL(config.plugins.updater.endpoints[0]);
const bucket = 'getrich';
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function prepareWindowsUpdate(version, bundleDir) {
  assert.match(
    version,
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/,
    'Stable release version required',
  );
  assert.equal(feed.protocol, 'https:');
  assert.match(feed.pathname, /^\/windows\/stable\/latest\.json$/);
  const installers = readdirSync(bundleDir).filter((name) => name.endsWith('-setup.exe'));
  const name = `GetRich_${version}_x64-setup.exe`;
  assert.deepEqual(installers, [name], 'Expected exactly one x64 installer for this version');
  const installer = join(bundleDir, name);
  const signature = readFileSync(`${installer}.sig`, 'utf8').trim();
  assert.match(signature, /^[A-Za-z0-9+/]+={0,2}$/, 'Missing or malformed Tauri signature');
  const sourceFile = join(bundleDir, 'CLIENT-SOURCE.txt');
  const licenseFile = join(bundleDir, 'CLIENT-LICENSES.txt');
  const identity = readFileSync(sourceFile, 'utf8').match(/^Source identity: ([a-f0-9]{40})$/m);
  assert.ok(identity, 'Missing corresponding source identity for update');
  assert.ok(
    readFileSync(licenseFile, 'utf8').includes('GNU GENERAL PUBLIC LICENSE'),
    'Missing client GPL license notice',
  );
  // Keep the standard updater schema. Public source and license details are
  // linked in its notes; both text files are immutable, versioned artifacts.
  const sourceUrl = new URL(`./${version}/CLIENT-SOURCE.txt`, feed);
  const licenseUrl = new URL(`./${version}/CLIENT-LICENSES.txt`, feed);
  const sourceArchive = `https://github.com/KevinLaucn/GetRich/archive/${identity[1]}.tar.gz`;
  const changes = releaseChangesFromArtifact(readFileSync(join(bundleDir, 'RELEASE_NOTES.md'), 'utf8'));
  const notes = `${changes}\n\nClient source: ${sourceUrl.href}\nLicenses: ${licenseUrl.href}`;
  const url = new URL(`./${version}/${name}`, feed);
  const platforms = Object.fromEntries(
    ['windows-x86_64', 'windows-x86_64-nsis'].map((key) => [key, { url: url.href, signature }]),
  );
  return {
    installer,
    url,
    sourceFile,
    licenseFile,
    sourceUrl,
    licenseUrl,
    sourceArchive,
    manifest: { version, notes, platforms },
  };
}

async function publish(bundleDir) {
  const version = readFileSync(new URL('VERSION', root), 'utf8').trim();
  const {
    installer,
    url,
    sourceFile,
    licenseFile,
    sourceUrl,
    licenseUrl,
    sourceArchive,
    manifest,
  } = prepareWindowsUpdate(version, bundleDir);
  const account = process.env.GETRICH_R2_ACCOUNT_ID ?? '';
  assert.match(account, /^[a-f0-9]{32}$/, 'Set GitHub variable GETRICH_R2_ACCOUNT_ID');
  assert.ok(
    process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY,
    'Configure the bucket-scoped R2 publishing credentials',
  );
  function put(file, target, cache, type) {
    execFileSync(
      'aws',
      [
        '--endpoint-url',
        `https://${account}.r2.cloudflarestorage.com`,
        '--region',
        'auto',
        's3api',
        'put-object',
        '--bucket',
        bucket,
        '--key',
        target.pathname.slice(1),
        '--body',
        file,
        '--cache-control',
        cache,
        '--content-type',
        type,
        '--no-cli-pager',
      ],
      { stdio: 'inherit' },
    );
  }
  const read = (target) =>
    fetch(target, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(90_000) });
  const previous = await read(feed);
  if (previous.status === 200) {
    const current = (await previous.json()).version;
    assert.match(current, /^\d+\.\d+\.\d+$/);
    const diff =
      version
        .split('.')
        .map(Number)
        .map((n, i) => n - Number(current.split('.')[i]))
        .find(Boolean) ?? 0;
    assert.ok(diff >= 0, `Refusing to replace newer feed version ${current}`);
  } else assert.equal(previous.status, 404, 'Existing update feed is not readable');

  // Source access must work without release credentials before publishing the
  // update feed. GitHub redirects its source archive to codeload.
  const archiveResponse = await fetch(sourceArchive, {
    method: 'HEAD',
    redirect: 'follow',
    cache: 'no-store',
    signal: AbortSignal.timeout(30_000),
  });
  assert.equal(archiveResponse.status, 200, 'Corresponding source is not anonymously available');
  assert.equal(new URL(archiveResponse.url).protocol, 'https:');
  for (const [file, target, type] of [
    [sourceFile, sourceUrl, 'text/plain; charset=utf-8'],
    [licenseFile, licenseUrl, 'text/plain; charset=utf-8'],
    [installer, url, 'application/octet-stream'],
  ]) {
    const expected = digest(readFileSync(file));
    let asset = await read(target);
    if (asset.status === 404) {
      put(file, target, 'public, max-age=31536000, immutable', type);
      asset = await read(target);
    }
    assert.equal(
      asset.status,
      200,
      'Release artifact is not anonymously downloadable: ' + target.pathname,
    );
    assert.equal(
      digest(Buffer.from(await asset.arrayBuffer())),
      expected,
      'Published artifact differs; use a new version, never overwrite the same version: ' +
        target.pathname,
    );
  }

  const temp = mkdtempSync(join(tmpdir(), 'getrich-update-'));
  try {
    const file = join(temp, 'latest.json');
    writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
    put(file, feed, 'no-store', 'application/json; charset=utf-8');
    const confirmed = await read(feed);
    assert.equal(confirmed.status, 200);
    assert.deepEqual(
      await confirmed.json(),
      manifest,
      'Update feed does not match what was published',
    );
    console.log(`Verified Windows ${version} installer and update feed over anonymous HTTPS.`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await publish(process.argv[2] ?? 'target/release/bundle/nsis');
}
