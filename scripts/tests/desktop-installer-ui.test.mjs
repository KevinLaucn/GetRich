import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { backgroundAt, createBrandBitmap, decodeLogo, paletteFromTheme } from '../release/prepare-installer-ui.mjs';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const theme = paletteFromTheme(read('app/frontend/src/styles/theme.css'));
const logo = decodeLogo(readFileSync(new URL('../../app/frontend/src/assets/brand/getrich-logo-round.png', import.meta.url)));
const resource = read('app/desktop/windows/installer/brand-ui.rc');
const template = read('app/desktop/windows/installer/installer.nsi');

function nsisFunction(source, name) {
  // Windows Git checkouts can use CRLF while Linux/macOS use LF.
  const match = source.match(new RegExp(`^Function ${name}\\r?\\n([\\s\\S]+?)^FunctionEnd\\r?$`, 'm'));
  assert.ok(match, `Missing NSIS function: ${name}`);
  return match[1];
}

test('NSIS function extraction handles both LF and CRLF checkouts', () => {
  const lf = template.replace(/\r\n/g, '\n');
  const crlf = lf.replace(/\n/g, '\r\n');
  for (const name of ['BrandedSetupCreate', 'BrandedFinishCreate']) {
    assert.equal(nsisFunction(crlf, name).replace(/\r\n/g, '\n'), nsisFunction(lf, name));
  }
});

test('installer uses shared theme and real alpha-composited brand PNG', () => {
  assert.equal(theme.layers.length, 7);
  assert.equal(logo.width, logo.height);
  assert.ok(logo.pixels.some((value, i) => i % 4 === 3 && value === 0));
  assert.notDeepEqual(backgroundAt(theme, 0, 0), backgroundAt(theme, 1, 1));
  const bitmap = createBrandBitmap(theme, logo, 300, 188);
  assert.equal(bitmap.toString('ascii', 0, 2), 'BM');
  assert.equal(bitmap.readUInt32LE(2), bitmap.length);
  assert.equal(bitmap.readInt32LE(18), 300);
  assert.equal(bitmap.readInt32LE(22), 188);
  assert.equal(bitmap.readUInt16LE(28), 24);
});

test('the custom page paints under real controls and owns the full window', () => {
  const window = read('app/desktop/windows/installer/brand-window.cpp');
  const setup = nsisFunction(template, 'BrandedSetupCreate');
  assert.equal([...setup.matchAll(/NSD_CreateText/g)].length, 2);
  assert.match(setup, /BrandWindow::Attach .*\$InstallInputCtl .*\$DataInputCtl/);
  assert.doesNotMatch(template, /NSD_CreateBitmap|NSD_SetStretchedImage/);
  assert.match(window, /case WM_PAINT:/);
  assert.match(window, /WS_CLIPCHILDREN/);
  assert.match(window, /MonitorFromWindow/);
  assert.match(window, /width = 500, height = 480/);
  assert.match(window, /case Toggle: p.toggle/);
  assert.match(window, /place\(paths\[i\].*expanded/);
  assert.match(window, /place\(browse\[i\].*expanded/);
  for (const id of [1, 2, 3, 1018, 1028, 1004, 1006, 1016, 1027]) {
    assert.match(resource, new RegExp(`[, ]${id},`));
  }
});

test('passive upgrades skip setup and finish, retain native progress and restart flag', () => {
  for (const name of ['BrandedSetupCreate', 'BrandedFinishCreate']) {
    const body = nsisFunction(template, name);
    assert.match(body, /\$PassiveMode = 1[\s\S]*?\$UpdateMode = 1[\s\S]*?Abort/);
  }
  assert.match(resource, /1004, "msctls_progress32"/);
  assert.match(template, /Function \.onInstSuccess[\s\S]*?"\/R"[\s\S]*?RunAsUser/);
  const paths = read('app/desktop/windows/installer/directory-paths.nsh');
  assert.match(paths, /GetTempFileName \$R5 "\$R1"/);
  assert.doesNotMatch(paths, /\.getrich-install-probe\.tmp/);
});

test('application updater renders only real known download percentage and respects auto-check setting', () => {
  const dialog = read('app/frontend/src/features/desktop/DesktopUpdateDialog.tsx');
  assert.match(dialog, /isDownloading && hasKnownTotal/);
  assert.match(dialog, /value=\{progressPct\}/);
  assert.match(dialog, /if \(!active \|\| !settings\.autoCheckUpdates\) return/);
  assert.match(dialog, /inFlight\.current/);
  assert.match(dialog, /--shell-page-background/);
  assert.doesNotMatch(dialog, /性能优化与已知问题修复/);
});
