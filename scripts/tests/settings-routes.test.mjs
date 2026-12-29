import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isAppPagePath,
  signInPath,
  toolPaths,
  workspacePaths,
  workspaceRoot,
  workspaceRedirectPath,
  mailThreadIdFromPath,
  mailThreadPath,
  mailThreadIdFromLocation,
  mailDetailRedirect,
} from '../../app/contracts/navigation/page-paths.mjs';
import { workspaceRouteKey } from '../../app/frontend/src/config/page-paths.ts';
import {
  defaultSettingsSection,
  filterSettingsGroups,
  movedSettingsPath,
  settingsSectionFromPath,
  settingsSectionPath,
  settingsSections,
} from '../../app/frontend/src/pages/settings/settings-sections.ts';

test('every settings entry has a unique direct URL', () => {
  const paths = settingsSections.map(({ id }) => settingsSectionPath(id));
  assert.equal(new Set(paths).size, settingsSections.length);
  for (const { id } of settingsSections) {
    const path = settingsSectionPath(id);
    assert.equal(settingsSectionFromPath(path), id);
    assert.equal(isAppPagePath(path), true);
  }
});

test('only a UUID is routed as an independent mail thread', () => {
  const id = '01a19e0b-e209-7933-aa11-0e133cc254c1';
  const path = '/app/mail/' + id;
  const canonical = '/app/mail?thread=' + id;
  assert.equal(mailThreadPath(id), canonical);
  assert.equal(mailThreadIdFromLocation('/app/mail', '?thread=' + id), id);
  assert.equal(mailThreadIdFromLocation('/app/mail', '?tab=inbox'), null);
  assert.equal(mailDetailRedirect(path, '?tab=inbox'), canonical);
  assert.equal(mailDetailRedirect('/app/mail', '?tab=inbox&thread=' + id), canonical);
  assert.equal(mailDetailRedirect('/app/mail', '?thread=' + id), null);
  assert.equal(mailThreadIdFromPath(path), id);
  assert.equal(workspaceRouteKey(path), 'mail');
  assert.equal(isAppPagePath(path), true);
  assert.equal(workspaceRedirectPath(path + '/'), path);
  assert.equal(isAppPagePath(path + '/extra'), false);
  assert.equal(isAppPagePath('/app/mail/provider-id'), false);
});

test('only known and complete settings subpaths match in the app', () => {
  for (const path of [
    workspacePaths.settings,
    '/app/settings/missing',
    '/app/settings/account/extra',
    '/mail',
  ]) {
    assert.equal(settingsSectionFromPath(path), null);
  }
});

test('server fallback does not serve the app for missing assets or APIs', () => {
  for (const path of ['/', signInPath, workspaceRoot, ...Object.values(workspacePaths)]) {
    assert.equal(isAppPagePath(path), true);
  }
  for (const path of [
    '/app/quotes',
    '/app/quotes/',
    '/assets/missing.js',
    '/api/mail',
    '/app/settings/account/extra',
    '/unknown',
    '#/mail',
  ]) {
    assert.equal(isAppPagePath(path), false);
  }
});

test('appearance is consolidated under account without a separate navigation item', () => {
  assert.equal(defaultSettingsSection, 'account');
  assert.equal(settingsSectionFromPath('/app/settings/appearance'), null);
  assert.equal(movedSettingsPath('/app/settings/appearance'), '/app/settings/account');
  for (const query of ['外观', '字体', '掌柜助手']) {
    assert.deepEqual(
      filterSettingsGroups(query).flatMap(({ sections }) => sections.map(({ id }) => id)),
      ['account'],
    );
  }
});

test('workspace routes and legacy canonical redirects are bounded to /app', () => {
  assert.equal(workspacePaths.mail, '/app/mail');
  assert.equal(workspaceRouteKey('/app/mail'), 'mail');
  assert.equal(workspaceRouteKey('/app/settings/account'), 'settings');
  assert.equal(workspaceRedirectPath('/app/'), '/app');
  assert.equal(workspaceRedirectPath('/app/mail/'), '/app/mail');
  assert.equal(workspaceRedirectPath('/mail'), '/app/mail');
  assert.equal(workspaceRedirectPath('/settings/account'), '/app/settings/account');
  for (const path of [
    '/apps/mail',
    '/api/mail',
    '/assets/mail.js',
    '/src/mail',
    '/app/mail/extra',
    '#/mail',
    '/app/mail',
  ]) {
    assert.equal(workspaceRedirectPath(path), null);
  }
});


test('tools path and feature management settings have canonical distinct paths', () => {
  assert.equal(workspacePaths.tools, '/app/tools');
  assert.equal(isAppPagePath('/app/tools'), true);
  assert.equal(workspaceRouteKey('/app/tools'), 'tools');
  assert.equal(workspaceRedirectPath('/tools'), '/app/tools');
  assert.equal(settingsSectionFromPath('/app/settings/features'), 'features');
  assert.ok(filterSettingsGroups('运费查询').flatMap(({sections}) => sections).some(section => section.id === 'features'));
});

test('tool detail pages share the Tools navigation item and only accept registered paths', () => {
  assert.equal(toolPaths.shippingRates, '/app/tools/shipping-rates');
  assert.equal(toolPaths.webdav, '/app/tools/webdav');
  assert.equal(toolPaths.vault, '/app/tools/vault');
  for (const path of Object.values(toolPaths)) {
    assert.equal(isAppPagePath(path), true);
    assert.equal(workspaceRouteKey(path), 'tools');
    assert.equal(workspaceRedirectPath(path), null);
    assert.equal(workspaceRedirectPath(path + '/'), path);
  }
  assert.equal(Object.hasOwn(workspacePaths, 'webdav'), false);
  assert.equal(Object.hasOwn(workspacePaths, 'vault'), false);
  for (const path of [
    '/app/vault', '/app/vault/', '/vault', '/vault/', '/vault/api/config',
    '/webdav', '/app/webdav', '/app/webdav/',
    '/app/tools/other', '/app/tools/webdav/files', '/app/tools/vault/other',
  ]) {
    assert.equal(isAppPagePath(path), false);
    assert.equal(workspaceRedirectPath(path), null);
  }
});

test('WebDAV protocol endpoints stay outside SPA routes', () => {
  assert.equal(isAppPagePath('/dav'), false);
  assert.equal(isAppPagePath('/dav/'), false);
  assert.equal(isAppPagePath('/dav/Tampermonkey/scripts.json'), false);
  assert.equal(workspaceRedirectPath('/dav'), null);
  assert.equal(workspaceRedirectPath('/dav/'), null);
  assert.ok(filterSettingsGroups('WebDAV').flatMap(({sections}) => sections).some(section => section.id === 'features'));
});
