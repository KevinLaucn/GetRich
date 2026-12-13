import assert from 'node:assert/strict';
import test from 'node:test';
import { isAppPagePath, signInPath, workspacePaths } from '../../frontend/src/config/page-paths.js';
import {
  defaultSettingsSection,
  filterSettingsGroups,
  movedSettingsPath,
  settingsSectionFromPath,
  settingsSectionPath,
  settingsSections,
} from '../../frontend/src/pages/settings/settings-sections.js';

test('every settings entry has a unique direct URL', () => {
  const paths = settingsSections.map(({ id }) => settingsSectionPath(id));
  assert.equal(new Set(paths).size, settingsSections.length);
  for (const { id } of settingsSections) {
    const path = settingsSectionPath(id);
    assert.equal(settingsSectionFromPath(path), id);
    assert.equal(isAppPagePath(path), true);
  }
});

test('only known and complete settings subpaths match in the app', () => {
  for (const path of [
    workspacePaths.settings,
    '/settings/missing',
    '/settings/account/extra',
    '/mail',
  ]) {
    assert.equal(settingsSectionFromPath(path), null);
  }
});

test('server fallback does not serve the app for missing assets or APIs', () => {
  for (const path of ['/', signInPath, ...Object.values(workspacePaths)]) {
    assert.equal(isAppPagePath(path), true);
  }
  for (const path of [
    '/assets/missing.js',
    '/api/mail',
    '/settings/account/extra',
    '/unknown',
    '#/mail',
  ]) {
    assert.equal(isAppPagePath(path), false);
  }
});

test('appearance is consolidated under account without a separate navigation item', () => {
  assert.equal(defaultSettingsSection, 'account');
  assert.equal(settingsSectionFromPath('/settings/appearance'), null);
  assert.equal(movedSettingsPath('/settings/appearance'), '/settings/account');
  for (const query of ['外观', '字体', '掌柜助手']) {
    assert.deepEqual(
      filterSettingsGroups(query).flatMap(({ sections }) => sections.map(({ id }) => id)),
      ['account'],
    );
  }
});
