import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { resolveChromiumBinary, waitForDevToolsPage } from '../browser/isolated-chromium.mjs';

const running = () => ({ stopped: false, detail: 'running' });
test('browser override selects the explicitly configured executable', () => {
  assert.equal(resolveChromiumBinary({ CHROME_BINARY: 'fixture.exe' }, 'win32'), 'fixture.exe');
});
test('readiness waits for a valid isolated page, not merely a port file', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'getrich-cdp-test-'));
  let pageReady = false;
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(pageReady ? [{ type: 'page', url: 'about:blank', webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/page/test` }] : []));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    // Simulate a partially written DevToolsActivePort then an HTTP endpoint
    // that is available before the blank page has appeared.
    await writeFile(join(profile, 'DevToolsActivePort'), 'incomplete');
    const ready = waitForDevToolsPage(profile, running, { timeoutMs: 2000, pollMs: 15 });
    await wait(80);
    await writeFile(join(profile, 'DevToolsActivePort'), `${server.address().port}\r\n/devtools/browser/test`);
    await wait(80);
    pageReady = true;
    const result = await ready;
    assert.equal(result.port, server.address().port);
    assert.ok(result.elapsedMs >= 120);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(profile, { recursive: true, force: true });
  }
});
test('startup exit and readiness deadline are distinct hard failures', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'getrich-cdp-test-'));
  try {
    await assert.rejects(waitForDevToolsPage(profile, () => ({ stopped: true, detail: 'exit=7' })), /exited before CDP readiness: exit=7/);
    await assert.rejects(waitForDevToolsPage(profile, running, { timeoutMs: 60, pollMs: 10 }), /CDP not ready after 60ms.*DevToolsActivePort/);
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});
