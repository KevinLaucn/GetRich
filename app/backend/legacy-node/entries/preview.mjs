import { createServer } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, sep } from 'node:path';
import { homedir, networkInterfaces } from 'node:os';
import {
  isAppPagePath,
  mailDetailRedirect,
  workspaceRedirectPath,
} from '../../../contracts/navigation/page-paths.mjs';
const dist = fileURLToPath(new URL('../../../../dist/', import.meta.url));
const frontendRoot = fileURLToPath(new URL('../../../frontend/', import.meta.url));
const developmentModuleRoots = [
  frontendRoot,
  fileURLToPath(new URL('../../../../node_modules/', import.meta.url)),
  '/tmp/getrich-vite/',
].map((path) => '/@fs' + path);
const developmentContractPaths = [
  '../../../contracts/http/routes.mjs',
  '../../../contracts/navigation/page-paths.mjs',
  '../../../contracts/mail/notification-content.mjs',
].map((path) => '/@fs' + fileURLToPath(new URL(path, import.meta.url)));
const runtime = process.env.FACAI_RUNTIME || 'host';
const mailProvider = process.env.FACAI_MAIL_PROVIDER || 'none';
if (!['host', 'docker'].includes(runtime)) throw new Error('Invalid application runtime.');
if (!['none', 'nylas'].includes(mailProvider)) throw new Error('Invalid mail provider.');
const dockerRuntime = runtime === 'docker';
const enableNylas = mailProvider === 'nylas';
const devMode = process.env.FACAI_PREVIEW_MODE === 'development';
if (devMode && !dockerRuntime)
  throw new Error('Use npm run dev outside the development container.');
let credentialCrypto;
let mailPush;
if (dockerRuntime || process.env.FACAI_MASTER_KEY_FILE || process.env.FACAI_MASTER_KEY) {
  const { loadCredentialCrypto } = await import('../src/core/credential-crypto.mjs');
  credentialCrypto = await loadCredentialCrypto();
}
const port = Number(process.env.PORT || (dockerRuntime || enableNylas ? 4180 : 4178));
const publicPort = Number(dockerRuntime ? (process.env.FACAI_PUBLIC_PORT ?? port) : port);
if (![port, publicPort].every((value) => Number.isInteger(value) && value > 1023 && value < 65536))
  throw new Error('Invalid preview port.');
const localOrigin = 'http://localhost:' + publicPort;
const adminEmail = process.env.FACAI_SUPER_ADMIN_EMAIL?.trim().toLowerCase();
const adminVerifier = process.env.FACAI_SUPER_ADMIN_VERIFIER?.trim();
const productionAdmin = dockerRuntime && !devMode && Boolean(adminVerifier);
if (productionAdmin &&
    (!adminEmail || adminEmail.length > 254 || !/^[^@\s]+@[^@\s]+$/.test(adminEmail) ||
     !/^[a-f0-9]{32}:[a-f0-9]{64}$/.test(adminVerifier))) {
  throw new Error('Invalid production administrator configuration.');
}
if (dockerRuntime && !devMode && enableNylas && !productionAdmin) {
  throw new Error('Production Nylas requires the configured administrator session.');
}
const accountOrigins = [localOrigin, 'http://127.0.0.1:' + publicPort];
const expectedPeer = dockerRuntime
  ? await (await import('./docker-network.mjs')).dockerGatewayPeer()
  : '127.0.0.1';
const allowLocalPeer = (peer) => peer === expectedPeer;
let workspaceDb;
function getWorkspaceDb() {
  return workspaceDb ??= import('../src/core/workspace-postgres.mjs')
    .then(({ openWorkspacePostgres }) => openWorkspacePostgres());
}
// Production uses an administrator session and stored mail preferences, not development integrations.
const accountHandler = productionAdmin
  ? await (async () => {
      const { createLocalAccountHandler } = await import('../src/modules/account/local-account.mjs');
      const store = enableNylas
        ? (await import('../src/modules/account/mail-preferences.mjs'))
            .createAccountMailPreferencesStore(await getWorkspaceDb())
        : null;
      return createLocalAccountHandler({
        origins: accountOrigins, verifier: adminVerifier, superAdminEmail: adminEmail,
        administratorOnly: true, store,
      });
    })()
  : devMode && dockerRuntime
  ? await (async () => {
      const { createLocalAccountHandler, loadLocalAccountVerifier } =
        await import('../src/modules/account/local-account.mjs');
      const { createZernioStatus } = await import('../src/modules/integrations/zernio-status.mjs');
      const { createFrankfurterService } = await import('../src/modules/integrations/frankfurter.mjs');
      const verifier = await loadLocalAccountVerifier(new URL('../../../frontend/.env.demo.local', import.meta.url));
      let store = null;
      let frankfurter = createFrankfurterService();
      if (verifier) {
        const [pool, { createAccountMailPreferencesStore }] = await Promise.all([
          getWorkspaceDb(),
          import('../src/modules/account/mail-preferences.mjs'),
        ]);
        store = createAccountMailPreferencesStore(pool);
        frankfurter = createFrankfurterService({ pool });
        if (process.env.FACAI_WEB_PUSH === '1' && enableNylas &&
            process.env.FACAI_LOCAL_MAIL_SYNC === '1') {
          try {
            const { createMailWebPush, loadWebPushVapid } =
              await import('../src/modules/notifications/mail-web-push.mjs');
            const vapid = await loadWebPushVapid(process.env.FACAI_WEB_PUSH_VAPID_FILE || '/data/app/web-push-vapid.json');
            mailPush = createMailWebPush({ pool, crypto: credentialCrypto, vapid });
          } catch {
            console.error('Web Push is disabled: check private VAPID configuration.');
          }
        }
      }
      return createLocalAccountHandler({
        origins: [localOrigin, 'http://127.0.0.1:' + publicPort],
        verifier,
        store,
        superAdminEmail: process.env.FACAI_SUPER_ADMIN_EMAIL,
        checkZernioStatus: createZernioStatus(),
        mailPush,
        frankfurter,
      });
    })()
  : null;
const nylasHandler = enableNylas
  ? await (async () => {
      const [{ createNylasLocalHandler }, { createLocalNylasStore }] = await Promise.all([
        import('../src/modules/integrations/nylas-local.mjs'),
        import('../src/integrations/nylas/json-binding-store.mjs'),
      ]);
      const folder = process.env.FACAI_APP_DATA_DIR || resolve(homedir(), '.facai-nylas');
      let store = createLocalNylasStore(folder);
      const { createMailboxAvatars } = await import('../src/integrations/nylas/mailbox-avatars.mjs');
      const avatars = createMailboxAvatars({ directory: folder });
      let tracking = null;
      let sync = null;
      let archive = null;
      if (dockerRuntime) {
        const [{ loadManagedNylas }, { createPostgresNylasStore }, pool] =
          await Promise.all([
            import('../src/integrations/nylas/server-configured-bindings.mjs'),
            import('../src/integrations/nylas/postgres-bindings.mjs'),
            getWorkspaceDb(),
          ]);
        store = createPostgresNylasStore(pool, await loadManagedNylas(process.env));
        const { createMailArchiveStore } = await import('../src/integrations/nylas/mail-archive-store.mjs');
        archive = createMailArchiveStore(pool);
        if (devMode && process.env.FACAI_LOCAL_MAIL_SYNC === '1') {
          const [{ createNylasClient }, { createNylasMailSync }] = await Promise.all([
            import('../src/integrations/nylas/client.mjs'),
            import('../src/modules/integrations/nylas-mail-sync.mjs'),
          ]);
          sync = createNylasMailSync({
            archive, store, client: createNylasClient(),
            webhookDestinationId: process.env.NYLAS_WEBHOOK_DESTINATION_ID?.trim(),
          });
          sync.start();
        }
        if (process.env.FACAI_MAIL_PIXEL_ORIGIN) {
          const { loadLocalTracking } = await import('../src/integrations/nylas/mail-tracking.mjs');
          tracking = await loadLocalTracking(pool);
        }
      }
      return createNylasLocalHandler({
        origin: localOrigin,
        sessionGuard: productionAdmin ? {
          origins: accountOrigins,
          current: accountHandler.currentAdministratorSession,
          isActive: accountHandler.isAdministratorSession,
        } : null,
        store,
        managed: dockerRuntime,
        // Keep message mutations in development until separately enabled and verified.
        writeEnabled: devMode && process.env.FACAI_LOCAL_MAIL_WRITES === '1',
        tracking,
        sync,
        archive,
        avatars,
        webhookDestinationId: process.env.NYLAS_WEBHOOK_DESTINATION_ID?.trim(),
        acceptPeer: allowLocalPeer,
        accountKey: credentialCrypto && ((appId, grant) => credentialCrypto.stableId('mail-account', appId, grant)),
        configurePushSource: mailPush && ((source) => mailPush.start(source)),
      });
    })()
  : null;
const types = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};
async function start(bind, accept, allowed) {
  const allowedOrigins = new Set([...allowed].map((host) => 'http://' + host));
  let vite;
  const server = createServer((req, res) => {
    if (!accept(req.socket.remoteAddress)) {
      res.writeHead(403).end();
      return;
    }
    if (!allowed.has(req.headers.host)) {
      res.writeHead(403).end();
      return;
    }
    let p, originalUrl;
    try {
      originalUrl = new URL(req.url, 'http://127.0.0.1');
      p = decodeURIComponent(originalUrl.pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (p === '/api/account' || p.startsWith('/api/account/')) {
      if (!accountHandler || bind === privateAddress) {
        res.writeHead(404, { 'Cache-Control': 'no-store' }).end();
        return;
      }
      void accountHandler(req, res, p).catch(() => {
        if (!res.headersSent) res.writeHead(503, { 'Cache-Control': 'no-store' });
        res.end();
      });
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
    const canonical = workspaceRedirectPath(p);
    const mailCanonical = mailDetailRedirect(p, originalUrl.search);
    const redirectWorkspace = () =>
      res
        .writeHead(308, { Location: mailCanonical ?? canonical + originalUrl.search, 'Cache-Control': 'no-store' })
        .end();
    if (vite) {
      const appPage = isAppPagePath(p) || canonical !== null;
      // A link from ChatGPT or a redirect from Nylas is a legitimate new
      // document navigation. This exception never applies to assets or APIs.
      const documentNavigation =
        appPage &&
        req.headers['sec-fetch-mode'] === 'navigate' &&
        req.headers['sec-fetch-dest'] === 'document';
      if (
        !documentNavigation &&
        (req.headers['sec-fetch-site'] === 'cross-site' ||
          (req.headers.origin && !allowedOrigins.has(req.headers.origin)))
      ) {
        res.writeHead(403).end();
        return;
      }
      if (canonical || mailCanonical) return redirectWorkspace();
      if (appPage) {
        void (async () => {
          const source = await readFile(resolve(vite.config.root, 'index.html'), 'utf8');
          const html = await vite.transformIndexHtml(req.url, source);
          res.writeHead(200, {
            'Content-Type': types['.html'],
            'Cache-Control': 'no-store',
            'Content-Security-Policy': "frame-ancestors 'none'",
          });
          res.end(req.method === 'HEAD' ? undefined : html);
        })().catch(() => res.writeHead(500).end());
      } else if (p === '/mail-push-sw.js' && bind !== privateAddress) {
        void readFile(resolve(vite.config.root, 'public/mail-push-sw.js')).then((source) => {
          res.writeHead(200, {
            'Content-Type': types['.js'],
            'Cache-Control': 'no-cache',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end(req.method === 'HEAD' ? undefined : source);
        }, () => res.writeHead(404).end());
      } else if (
        /^\/(?:src\/|assets\/|@id\/)/.test(p) ||
        developmentModuleRoots.some((root) => p.startsWith(root)) ||
        developmentContractPaths.includes(p) ||
        [
          '/index.html',
          '/@vite/client',
          '/@react-refresh',
        ].includes(p)
      ) {
        vite.middlewares(req, res, () => res.writeHead(404).end());
      } else {
        res.writeHead(404).end();
      }
      return;
    }
    if (canonical || mailCanonical) return redirectWorkspace();
    const target = resolve(dist, isAppPagePath(p) ? 'index.html' : '.' + p);
    if (!target.startsWith(dist.endsWith(sep) ? dist : dist + sep)) {
      res.writeHead(404).end();
      return;
    }
    const ext = target.slice(target.lastIndexOf('.'));
    try {
      if (
        !types[ext] ||
        (ext === '.png' &&
          !/^\/assets\/getrich-(logo-round|favicon)-[A-Za-z0-9_-]+\.png$/.test(p)) ||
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
          "default-src 'self'; img-src 'self' data: https:; script-src 'self'; style-src 'self'; connect-src " +
          (dockerRuntime || enableNylas ? "'self'" : "'none'") +
          "; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      });
      if (req.method === 'HEAD') res.end();
      else createReadStream(target).pipe(res);
    } catch {
      res.writeHead(404).end();
    }
  });
  if (devMode) {
    const { createServer: createVite } = await import('vite');
    const root = frontendRoot;
    const cacheDir = '/tmp/getrich-vite';
    const hmrPath = '/__getrich_hmr';
    server.on('upgrade', (req, socket) => {
      if (
        !accept(req.socket.remoteAddress) ||
        !allowed.has(req.headers.host) ||
        !allowedOrigins.has(req.headers.origin) ||
        req.url?.split('?')[0] !== hmrPath
      )
        socket.destroy();
    });
    vite = await createVite({
      root,
      configFile: resolve(root, 'vite.config.js'),
      configLoader: 'runner',
      cacheDir,
      appType: 'custom',
      server: {
        middlewareMode: true,
        cors: false,
        hmr: { server, path: hmrPath, clientPort: publicPort },
        fs: { allow: [root, resolve(root, '../../node_modules'), resolve(root, '../contracts'), cacheDir] },
        watch: { usePolling: true, interval: 300 },
      },
    });
  }
  server.on('error', (e) => {
    console.error(bind, e.message);
    if (bind !== privateAddress) process.exitCode = 1;
  });
  server.listen(port, bind, () => console.log('搞钱办：http://' + bind + ':' + port + '/'));
}
// Explicitly approved private preview. Do not bind all interfaces or follow a different Wi-Fi network.
const privateAddress = '192.168.1.12';
await start(
  dockerRuntime ? '0.0.0.0' : '127.0.0.1',
  allowLocalPeer,
  new Set(['127.0.0.1:' + publicPort, 'localhost:' + publicPort]),
);
const localInterface = (networkInterfaces().en1 ?? []).some(
  (x) => x.family === 'IPv4' && x.address === privateAddress && x.netmask === '255.255.255.0',
);
if (!dockerRuntime && !enableNylas && process.env.FACAI_LAN === '1' && localInterface) {
  await start(
    privateAddress,
    (ip) => /^192[.]168[.]1[.][0-9]{1,3}$/.test(ip ?? ''),
    new Set([privateAddress + ':' + port]),
  );
}
