import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ariaShortcut,
  dialogDismissBinding,
  composerBindings,
  mailNavigationBindings,
  workspaceShortcutColumns,
  mailDetailBindings,
  mailListBindings,
  mailRowBindings,
  mailThreadBindings,
  shortcutHint,
  workspaceBindings,
  WORKSPACE_SHORTCUT_COLUMNS,
} from '../../app/frontend/src/lib/shortcuts/bindings.ts';
import { listenForShortcuts, matchShortcut } from '../../app/frontend/src/lib/shortcuts/events.ts';

const key = (key, options = {}) => ({ key, ...options });

test('shortcut help and action hints derive from the actual bindings', () => {
  const rows = WORKSPACE_SHORTCUT_COLUMNS.flat().flatMap(({ entries }) => entries);
  assert.ok(rows.includes(mailListBindings.bulkMenu));
  assert.ok(rows.includes(dialogDismissBinding));
  assert.equal(ariaShortcut(dialogDismissBinding), 'Escape');
  assert.ok(rows.includes(mailRowBindings.popout));
  assert.equal(shortcutHint(mailListBindings.bulkMenu), 'Ctrl + K');
  assert.equal(ariaShortcut(mailListBindings.bulkMenu), 'Control+K');
  assert.equal(ariaShortcut(mailDetailBindings.trash), 'Shift+3');
  assert.equal(shortcutHint(mailDetailBindings.trash), '#');
});

test('resolves Windows and Mac shortcuts and rejects extra modifiers', () => {
  assert.equal(matchShortcut(key('k', { ctrlKey: true }), workspaceBindings), 'search');
  assert.equal(matchShortcut(key('k', { metaKey: true }), mailListBindings), 'bulkMenu');
  assert.equal(matchShortcut(key('a', { ctrlKey: true }), mailListBindings), 'selectAll');
  assert.equal(matchShortcut(key('Escape'), mailListBindings), 'clear');
  assert.equal(
    matchShortcut(key('k', { ctrlKey: true, shiftKey: true }), workspaceBindings),
    undefined,
  );
  assert.equal(matchShortcut(key('c', { metaKey: true }), mailRowBindings), undefined);
  assert.equal(matchShortcut(key('Enter', { shiftKey: true }), mailRowBindings), 'popout');
  assert.equal(matchShortcut(key('F10', { shiftKey: true }), mailRowBindings), 'menu');
  assert.equal(matchShortcut(key('ContextMenu'), mailRowBindings), 'menu');
  assert.equal(matchShortcut(key('#', { shiftKey: true }), mailDetailBindings), 'trash');
  assert.equal(matchShortcut(key('U', { shiftKey: true }), mailDetailBindings), 'unread');
  assert.equal(matchShortcut(key('u'), mailDetailBindings), undefined);
  assert.equal(matchShortcut(key('a'), mailDetailBindings), 'reply');
  assert.equal(matchShortcut(key('a'), mailThreadBindings), undefined);
});

test('ignores claimed or repeating events and protects input and composition', () => {
  const edit = { closest: () => ({}) };
  for (const options of [
    { defaultPrevented: true },
    { repeat: true },
    { isComposing: true },
    { nativeEvent: { isComposing: true } },
    { target: edit },
  ]) {
    assert.equal(matchShortcut(key('r', options), mailDetailBindings), undefined);
  }
});

test('listener removes the exact handler and capture mode', () => {
  const calls = [];
  const target = {
    addEventListener: (...args) => calls.push(['add', ...args]),
    removeEventListener: (...args) => calls.push(['remove', ...args]),
  };
  const handler = () => {};
  listenForShortcuts(target, handler, { capture: true })();
  assert.deepEqual(calls, [
    ['add', 'keydown', handler, true],
    ['remove', 'keydown', handler, true],
  ]);
});

test('navigation, help and composer actions share their documented bindings', () => {
  assert.equal(matchShortcut(key('j'), mailNavigationBindings), 'next');
  assert.equal(matchShortcut(key('ArrowUp'), mailNavigationBindings), 'previous');
  assert.equal(matchShortcut(key('Escape'), mailNavigationBindings), 'back');
  assert.equal(matchShortcut(key('?', { shiftKey: true }), workspaceBindings), 'help');
  const editable = { closest: () => ({}) };
  const enter = key('Enter', { target: editable });
  assert.equal(matchShortcut(enter, composerBindings), undefined);
  assert.equal(matchShortcut(enter, composerBindings, { allowEditable: true }), 'submit');
  assert.equal(
    matchShortcut({ ...enter, keyCode: 229 }, composerBindings, { allowEditable: true }),
    undefined,
  );
  assert.equal(
    matchShortcut({ ...enter, shiftKey: true }, composerBindings, { allowEditable: true }),
    'newline',
  );
  assert.equal(
    matchShortcut({ ...enter, ctrlKey: true }, composerBindings, { allowEditable: true }),
    undefined,
  );
});

test('read-only mail help lists navigation but not write actions', () => {
  const groups = workspaceShortcutColumns(true).flat();
  const entries = groups.flatMap(({ entries }) => entries);
  assert.ok(entries.includes(mailNavigationBindings.open));
  assert.ok(entries.includes(mailRowBindings.menu));
  assert.ok(!entries.includes(mailListBindings.selectAll));
  assert.ok(!entries.includes(mailDetailBindings.reply));
});
