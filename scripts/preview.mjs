import { createServer } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, sep } from 'node:path';
import { homedir, networkInterfaces } from 'node:os';
import { isAppPagePath } from '../frontend/src/config/page-paths.js';
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const runtime = process.env.FACAI_RUNTIME || 'host';
const mailProvider = process.env.FACAI_MAIL_PROVIDER || 'none';
if (!['host', 'docker'].includes(runtime)) throw new Error('Invalid application runtime.');
if (!['none', 'nylas'].includes(mailProvider)) throw new Error('Invalid mail provider.');
const dockerRuntime = runtime === 'docker';
const enableNylas = mailProvider === 'nylas';
if (dockerRuntime || process.env.FACAI_MASTER_KEY_FILE || process.env.FACAI_MASTER_KEY) {
  const { loadCredentialCrypto } = await import('../backend/src/core/credential-crypto.mjs');
  await loadCredentialCrypto();
}
const port = Number(process.env.PORT || (dockerRuntime || enableNylas ? 4180 : 4178));
const publicPort = Number(dockerRuntime ? (process.env.FACAI_PUBLIC_PORT ?? port) : port);
if (![port, publicPort].every((value) => Number.isInteger(value) && value > 1023 && value < 65536))
  throw new Error('Invalid preview port.');
const localOrigin = 'http://localhost:' + publicPort;
const expectedPeer = dockerRuntime
  ? await (await import('./docker-network.mjs')).dockerGatewayPeer()
  : '127.0.0.1';
const allowLocalPeer = (peer) => peer === expectedPeer;
const nylasHandler = enableNylas
  ? await (async () => {
      const [{ createNylasLocalHandler }, { createLocalNylasStore }] = await Promise.all([
        import('../backend/src/modules/integrations/nylas-local.mjs'),
        import('../backend/src/integrations/nylas/local-store.mjs'),
      ]);
      const folder = process.env.FACAI_APP_DATA_DIR || resolve(homedir(), '.facai-nylas');
      let store = createLocalNylasStore(folder);
      if (dockerRuntime) {
        const { createManagedNylasStore, loadManagedNylas } =
          await import('../backend/src/integrations/nylas/managed-store.mjs');
        store = createManagedNylasStore(folder, await loadManagedNylas(process.env));
        await store.read();
      }
      return createNylasLocalHandler({
        origin: localOrigin,
        store,
        managed: dockerRuntime,
        acceptPeer: allowLocalPeer,
      });
    })()
  : null;
const types = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};
function start(bind, accept, allowed) {
  const server = createServer((req, res) => {
    if (!accept(req.socket.remoteAddress)) {
      res.writeHead(403).end();
      return;
    }
    if (!allowed.has(req.headers.host)) {
      res.writeHead(403).end();
      return;
    }
    let p;
    try {
      p = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (
      nylasHandler &&
      bind !== privateAddress &&
      (p === '/api/integrations/nylas' || p.startsWith('/api/integrations/nylas/'))
    ) {
      void nylasHandler(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      return;
    }
    if (!['GET', 'HEAD'].includes(req.method ?? '')) {
      res.writeHead(405).end();
      return;
    }
    const target = resolve(dist, isAppPagePath(p) ? 'index.html' : '.' + p);
    if (!target.startsWith(dist.endsWith(sep) ? dist : dist + sep)) {
      res.writeHead(404).end();
      return;
    }
    const ext = target.slice(target.lastIndexOf('.'));
    try {
      if (
        !types[ext] ||
        (ext === '.woff2' && !/^\/assets\/Inter-Latin-[A-Za-z0-9_-]+\.woff2$/.test(p)) ||
        (ext === '.txt' &&
          p !== '/assets/Inter-OFL.txt' &&
          !/^\/assets\/HarmonyOS-Sans-LICENSE-[A-Za-z0-9_-]+\.txt$/.test(p)) ||
        !statSync(target).isFile()
      ) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': types[ext],
        'Cache-Control':
          ext === '.ttf' &&
          /^\/assets\/HarmonyOS_Sans_SC_(Regular|Medium|Bold)-[A-Za-z0-9_-]+\.ttf$/.test(p)
            ? 'public, max-age=31536000, immutable'
            : 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy':
          "default-src 'self'; img-src 'self' data:; script-src 'self'; style-src 'self'; connect-src " +
          (dockerRuntime || enableNylas ? "'self'" : "'none'") +
          "; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      });
      if (req.method === 'HEAD') res.end();
      else createReadStream(target).pipe(res);
    } catch {
      res.writeHead(404).end();
    }
  });
  server.on('error', (e) => {
    console.error(bind, e.message);
    if (bind !== privateAddress) process.exitCode = 1;
  });
  server.listen(port, bind, () => console.log('搞钱办：http://' + bind + ':' + port + '/'));
}
// Explicitly approved private preview. Do not bind all interfaces or follow a different Wi-Fi network.
const privateAddress = '192.168.1.12';
start(
  dockerRuntime ? '0.0.0.0' : '127.0.0.1',
  allowLocalPeer,
  new Set(['127.0.0.1:' + publicPort, 'localhost:' + publicPort]),
);
const localInterface = (networkInterfaces().en1 ?? []).some(
  (x) => x.family === 'IPv4' && x.address === privateAddress && x.netmask === '255.255.255.0',
);
if (!dockerRuntime && !enableNylas && process.env.FACAI_LAN === '1' && localInterface) {
  start(
    privateAddress,
    (ip) => /^192[.]168[.]1[.][0-9]{1,3}$/.test(ip ?? ''),
    new Set([privateAddress + ':' + port]),
  );
}
