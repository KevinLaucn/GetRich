import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

export function resolveChromiumBinary(env = process.env, platform = process.platform) {
  if (env.CHROME_BINARY) return env.CHROME_BINARY;
  if (platform === 'darwin') return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (platform === 'win32') {
    const roots = [env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean);
    const candidates = ['Google','Microsoft'].flatMap(vendor => roots.map(root =>
      vendor === 'Google' ? join(root, vendor, 'Chrome', 'Application', 'chrome.exe') :
        join(root, vendor, 'Edge', 'Application', 'msedge.exe')));
    return candidates.find(existsSync) || 'chrome.exe';
  }
  return 'chromium';
}

// A port file alone is not readiness: Chrome can write it before a page target
// exists, or exit before the CDP HTTP endpoint is listening. Poll only the new
// isolated profile and loopback endpoint, never restart the browser or skip QA.
export async function waitForDevToolsPage(profile, browserState, { timeoutMs = 30_000, pollMs = 100 } = {}) {
  const started = performance.now();
  let last = 'DevToolsActivePort has not been created';
  while (performance.now() - started < timeoutMs) {
    const state = browserState();
    if (state.stopped) throw Error(`Chromium exited before CDP readiness: ${state.detail}`);
    try {
      const port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('invalid DevToolsActivePort');
      const base = `http://127.0.0.1:${port}`;
      const remaining = Math.max(1, Math.ceil(timeoutMs - (performance.now() - started)));
      const signal = AbortSignal.timeout(Math.min(1000, remaining));
      const response = await fetch(`${base}/json/list`, { signal });
      if (!response.ok) throw Error(`CDP HTTP ${response.status}`);
      const targets = await response.json();
      const target = targets.find(t => t.type === 'page' && t.url === 'about:blank' && t.webSocketDebuggerUrl);
      if (target) {
        const url = new URL(target.webSocketDebuggerUrl);
        if (url.protocol !== 'ws:' || url.hostname !== '127.0.0.1' || url.port !== String(port)) throw Error('unexpected CDP target address');
        return { url: url.href, port, elapsedMs: Math.round(performance.now() - started) };
      }
      last = 'CDP endpoint available, waiting for about:blank page target';
    } catch (error) {
      last = error.code === 'ENOENT' ? 'DevToolsActivePort has not been created' : String(error);
    }
    await wait(Math.min(pollMs, Math.max(1, timeoutMs - (performance.now() - started))));
  }
  throw Error(`Chromium CDP not ready after ${timeoutMs}ms: ${last}; ${browserState().detail}`);
}

function openSocket(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => fail(Error('CDP WebSocket handshake timed out')), 5_000);
    function cleanup() { clearTimeout(timer); socket.removeEventListener('open', open); socket.removeEventListener('error', error); socket.removeEventListener('close', closed); }
    function open() { cleanup(); resolve(socket); }
    function fail(reason) { cleanup(); socket.close(); reject(reason); }
    function error() { fail(Error('CDP WebSocket handshake failed')); }
    function closed() { fail(Error('CDP WebSocket closed before handshake')); }
    socket.addEventListener('open', open);
    socket.addEventListener('error', error);
    socket.addEventListener('close', closed);
  });
}

export async function startIsolatedChromium({
  prefix = 'getrich-browser-', extraArgs = [], loopbackFixtureHost, externalNetwork = false,
} = {}) {
  const profile = await mkdtemp(join(tmpdir(), prefix));
  const binary = resolveChromiumBinary();
  const started = performance.now();
  let output = '', exit = null, spawnError = null, child, socket;
  const state = () => ({
    stopped: Boolean(exit || spawnError),
    detail: `binary=${binary}; pid=${child?.pid ?? 'none'}; ${spawnError ? `spawn=${spawnError.message}` : exit ? `exit=${exit.code}, signal=${exit.signal}` : 'running'}; elapsed=${Math.round(performance.now() - started)}ms`,
  });
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    socket?.close();
    if (child && !exit && !spawnError) {
      const done = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGTERM');
      await Promise.race([done, wait(3000, undefined, { ref: false })]);
      if (!exit) { child.kill('SIGKILL'); await Promise.race([done, wait(3000, undefined, { ref: false })]); }
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  try {
    const fixtureRule = loopbackFixtureHost ? `MAP ${loopbackFixtureHost} 127.0.0.1, ` : '';
    const isolationArgs = externalNetwork ? [] : [
      '--disable-background-networking',
      `--host-resolver-rules=${fixtureRule}MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE [::1]`,
    ];
    child = spawn(binary, [
      '--headless', '--no-first-run', '--no-proxy-server', ...isolationArgs,
      '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
      '--enable-logging=stderr', '--window-size=1440,900',
      ...extraArgs, '--user-data-dir=' + profile, 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    child.once('error', error => { spawnError = error; });
    child.once('exit', (code, signal) => { exit = {code, signal}; });
    child.stderr.on('data', bytes => { output = (output + bytes.toString()).slice(-8192); });
    const ready = await waitForDevToolsPage(profile, state);
    socket = await openSocket(ready.url);
    const devToolsBase = `http://127.0.0.1:${ready.port}`;
    const version = await fetch(`${devToolsBase}/json/version`, { signal: AbortSignal.timeout(5000) }).then(r => r.json());
    console.info(`Isolated Chromium ready: ${version.Browser} (${binary}) in ${ready.elapsedMs}ms`);
    return { socket, close, devToolsBase };
  } catch (error) {
    const failure = Error(`${error.message}\n${state().detail}\nChromium stderr (tail):\n${output || '(empty)'}`, {cause: error});
    await close().catch(cleanupError => console.error('Chromium cleanup failed:', cleanupError.message));
    throw failure;
  }
}
