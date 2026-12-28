import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { desktopWindow } from '../../app/frontend/src/lib/platform/index.ts';

test('window controls use the current Tauri window and request a normal close', async (t) => {
  const previous = globalThis.__TAURI_INTERNALS__;
  t.after(() => {
    if (previous === undefined) delete globalThis.__TAURI_INTERNALS__;
    else globalThis.__TAURI_INTERNALS__ = previous;
  });
  const commands = [];
  globalThis.__TAURI_INTERNALS__ = {
    async invoke(command, args) {
      assert.equal(args?.label, undefined);
      commands.push(command);
      if (command === 'plugin:window|is_maximized') return true;
    },
  };

  assert.equal(await desktopWindow.isMaximized(), true);
  await desktopWindow.toggleMaximize();
  await desktopWindow.minimize();
  await desktopWindow.close();
  assert.deepEqual(commands, [
    'plugin:window|is_maximized',
    'plugin:window|toggle_maximize',
    'plugin:window|minimize',
    'plugin:window|close',
  ]);
});

test('main window grants the title bar controls and native drag region', () => {
  const url = new URL(
    '../../app/desktop/windows/src-tauri/capabilities/default.json',
    import.meta.url,
  );
  const { windows, permissions } = JSON.parse(readFileSync(url, 'utf8'));
  assert.deepEqual(windows, ['main']);
  for (const action of ['start-dragging', 'toggle-maximize', 'minimize', 'close', 'is-maximized']) {
    assert.ok(permissions.includes(`core:window:allow-${action}`), action);
  }
});
