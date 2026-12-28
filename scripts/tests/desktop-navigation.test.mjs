import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canGoBack,
  canGoForward,
  navigateTo,
  subscribeToPath,
} from '../../app/frontend/src/lib/browser-navigation.ts';

function setup(t, desktop = true) {
  const browser = new EventTarget();
  const location = new URL('http://localhost/app/contacts');
  const entries = [{ path: location.pathname, state: null }];
  let index = 0;
  const history = {
    get state() {
      return entries[index].state;
    },
    replaceState(state, _, path) {
      entries[index] = { state, path };
      location.href = new URL(path, location);
    },
    pushState(state, _, path) {
      entries.splice(++index);
      this.replaceState(state, _, path);
    },
    go(delta) {
      index += delta;
      location.href = new URL(entries[index].path, location);
      browser.dispatchEvent(new Event('popstate'));
    },
  };
  Object.assign(browser, { location, history });
  globalThis.window = browser;
  if (desktop) globalThis.__TAURI_INTERNALS__ = { invoke() {} };
  t.after(() => {
    delete globalThis.window;
    delete globalThis.__TAURI_INTERNALS__;
  });
  return browser;
}

test('desktop uses native history availability when supported and preserves route state', (t) => {
  const browser = setup(t);
  browser.navigation = { canGoBack: false, canGoForward: true };
  assert.equal(canGoBack(), false);
  assert.equal(canGoForward(), true);
  navigateTo('/app/mail', { state: { mailTab: 'starred' } });
  assert.deepEqual(browser.history.state, { mailTab: 'starred' });
  browser.navigation = { canGoBack: true, canGoForward: false };
  assert.equal(canGoBack(), true);
  assert.equal(canGoForward(), false);
});

test('legacy desktop tracks push, traversal, replacement and forward branching', (t) => {
  const { history } = setup(t);
  const buttons = () => [canGoBack(), canGoForward()];
  const changes = [];
  const unsubscribe = subscribeToPath(() => changes.push(buttons()));
  assert.deepEqual(buttons(), [false, false]);
  navigateTo('/app/mail?thread=1', { state: { mailTab: 'starred' } });
  navigateTo('/app/tasks');
  history.go(-1);
  assert.equal(history.state.mailTab, 'starred');
  navigateTo('/app/mail?tab=starred', { replace: true });
  history.go(-1);
  history.go(1);
  navigateTo('/app/settings');
  navigateTo('/app/settings');
  unsubscribe();
  history.go(-1);
  assert.deepEqual(changes, [
    [true, false],
    [true, false],
    [true, true],
    [true, true],
    [false, true],
    [true, true],
    [true, false],
  ]);
});

test('web route state stays unchanged without a native navigation API', (t) => {
  const { history } = setup(t, false);
  navigateTo('/app/mail', { state: { mailTab: 'starred' } });
  assert.deepEqual(history.state, { mailTab: 'starred' });
  navigateTo('/app/tasks');
  assert.equal(history.state, null);
});
