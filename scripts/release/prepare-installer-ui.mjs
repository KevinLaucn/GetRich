// Generate NSIS-native assets from the same source palette and logo as the web shell.
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { inflateSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const installer = join(root, 'app/desktop/windows/installer');
const generated = join(installer, '.generated');

export function paletteFromTheme(css) {
  const token = (name) => {
    const value = css.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1].trim();
    if (!value) throw new Error(`Missing installer theme token: ${name}`);
    return value;
  };
  const rgb = (name) => {
    const value = token(name);
    if (/^#[a-f0-9]{6}$/i.test(value)) return value.slice(1).match(/../g).map((part) => parseInt(part, 16));
    const parts = value.split(/\s+/).map(Number);
    if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      throw new Error(`Invalid installer RGB token: ${name}`);
    }
    return parts;
  };
  const opacity = Number(token('shell-pastel-opacity'));
  const edge = Number(token('shell-pastel-edge-stop').replace('%', '')) / 100;
  if (!Number.isFinite(opacity) || opacity < 0 || opacity > 1 || !Number.isFinite(edge) || edge <= 0) {
    throw new Error('Invalid shell pastel gradient tokens');
  }
  return {
    base: rgb('shell-page-base'),
    ink: rgb('palette-mauve-600'),
    muted: rgb('palette-mauve-500'),
    hover: rgb('palette-mauve-800'),
    paper: rgb('palette-mauve-100'),
    progress: rgb('palette-violet-300'),
    opacity,
    layers: [
      ['violet', 0, 0, edge],
      ['mint', 0.35, 0.12, 0.55],
      ['yellow', 0.65, 0, 0.55],
      ['rose', 1, 0.25, edge],
      ['lilac', 0.9, 1, 0.65],
      ['blue', 0.4, 1, 0.65],
      ['green', 0, 0.85, 0.55],
    ].map(([name, x, y, stop]) => ({ rgb: rgb(`shell-pastel-${name}`), x, y, stop })),
  };
}

function blend(bottom, top, alpha) {
  return bottom.map((v, i) => v + (top[i] - v) * alpha);
}

export function backgroundAt(palette, x, y) {
  let color = palette.base;
  for (const layer of [...palette.layers].reverse()) {
    const rx = Math.max(layer.x, 1 - layer.x) * Math.SQRT2;
    const ry = Math.max(layer.y, 1 - layer.y) * Math.SQRT2;
    const distance = Math.hypot((x - layer.x) / rx, (y - layer.y) / ry);
    const alpha = palette.opacity * Math.max(0, 1 - distance / layer.stop);
    color = blend(color, layer.rgb, alpha);
  }
  return color;
}

// The actual GetRich logo is an 8-bit RGBA PNG. Decode its lossless scanlines,
// including all five PNG filters, without adding a packaging-time dependency.
export function decodeLogo(png) {
  if (!png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error('Invalid brand PNG');
  let width, height;
  const chunks = [];
  for (let pos = 8; pos + 12 <= png.length;) {
    const size = png.readUInt32BE(pos);
    const type = png.toString('ascii', pos + 4, pos + 8);
    const data = png.subarray(pos + 8, pos + 8 + size);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8 || data[9] !== 6 || data[12] !== 0) throw new Error('Expected non-interlaced RGBA brand PNG');
    }
    if (type === 'IDAT') chunks.push(data);
    pos += size + 12;
    if (type === 'IEND') break;
  }
  const raw = inflateSync(Buffer.concat(chunks));
  const stride = width * 4;
  if (raw.length !== (stride + 1) * height) throw new Error('Invalid brand PNG scanlines');
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x;
      const a = x >= 4 ? pixels[i - 4] : 0;
      const b = y > 0 ? pixels[i - stride] : 0;
      const c = x >= 4 && y > 0 ? pixels[i - stride - 4] : 0;
      const p = a + b - c;
      const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      const predicted = [0, a, b, Math.floor((a + b) / 2), paeth][filter];
      if (predicted === undefined) throw new Error('Invalid PNG filter');
      pixels[i] = (raw[y * (stride + 1) + 1 + x] + predicted) & 255;
    }
  }
  return { width, height, pixels };
}

// 24-bit BMP is supported by NSIS natively. Render with the actual logo's alpha
// composited onto the shared pastel gradient. NSIS stretches to the dialog size.
export function createBrandBitmap(palette, logo, width = 1000, height = 960, expanded = false) {
  const stride = Math.ceil(width * 3 / 4) * 4;
  const bmp = Buffer.alloc(54 + stride * height);
  bmp.write('BM');
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(width, 18);
  bmp.writeInt32LE(height, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  bmp.writeUInt32LE(stride * height, 34);
  const size = Math.round(height * (expanded ? 64 : 86) / 480);
  const left = Math.round((width - size) / 2);
  const top = Math.round(height * (expanded ? 44 : 98) / 480);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let color = backgroundAt(palette, x / (width - 1), y / (height - 1));
      const radius = Math.hypot(x - width / 2, y - top - size / 2) * 480 / height;
      const rim = expanded ? 36 : 48;
      if (radius <= rim) color = blend(color, [255, 255, 255], radius > rim - 1.5 ? 0.85 : 0.42);
      else if (radius < rim + 11) color = blend(color, palette.ink, 0.07 * (1 - (radius - rim) / 11));
      if (x >= left && x < left + size && y >= top && y < top + size) {
        const lx = Math.min(logo.width - 1, Math.floor((x - left) / size * logo.width));
        const ly = Math.min(logo.height - 1, Math.floor((y - top) / size * logo.height));
        const i = (ly * logo.width + lx) * 4;
        color = blend(color, [...logo.pixels.subarray(i, i + 3)], logo.pixels[i + 3] / 255);
      }
      const offset = 54 + (height - 1 - y) * stride + x * 3;
      bmp[offset] = Math.round(color[2]);
      bmp[offset + 1] = Math.round(color[1]);
      bmp[offset + 2] = Math.round(color[0]);
    }
  }
  return bmp;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status}`);
}

function findWindowsTools() {
  const programFiles = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const sdk = join(programFiles, 'Windows Kits', '10', 'bin');
  const rc = readdirSync(sdk).filter((name) => /^10\./.test(name))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    .map((name) => join(sdk, name, 'x64', 'rc.exe')).find(existsSync);
  const vswhere = join(programFiles, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  const result = spawnSync(vswhere, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-find', 'VC\\Tools\\MSVC\\**\\bin\\Hostx64\\x86\\link.exe'], { encoding: 'utf8' });
  const link = result.stdout?.trim().split(/\r?\n/).find(existsSync);
  if (!rc || !link) throw new Error('Windows SDK rc.exe and MSVC link.exe are required to build the native installer UI.');
  const vcvars = resolve(dirname(link), '../../../../../../Auxiliary/Build/vcvarsall.bat');
  if (!existsSync(vcvars)) throw new Error('Missing MSVC environment: ' + vcvars);
  return { rc, link, vcvars };
}

function main() {
  mkdirSync(generated, { recursive: true });
  const theme = paletteFromTheme(readFileSync(join(root, 'app/frontend/src/styles/theme.css'), 'utf8'));
  const logo = decodeLogo(readFileSync(join(root, 'app/frontend/src/assets/brand/getrich-logo-round.png')));
  writeFileSync(join(generated, 'brand-background.bmp'), createBrandBitmap(theme, logo));
  writeFileSync(join(generated, 'expanded.bmp'), createBrandBitmap(theme, logo, 1000, 960, true));
  const colors = { Ink: theme.ink, Muted: theme.muted, Hover: theme.hover, Paper: theme.paper };
  writeFileSync(join(generated, 'brand-colors.h'), Object.entries(colors)
    .map(([name, rgb]) => `constexpr COLORREF ${name} = RGB(${rgb.join(',')});`)
    .join('\n') + '\n');
  const hex = (rgb) => rgb.map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase();
  const colorref = (rgb) => hex([...rgb].reverse());
  writeFileSync(join(generated, 'brand-theme.nsh'), [
    `!define GETRICH_BRAND_BASE 0x${hex(theme.base)}`,
    `!define GETRICH_BRAND_INK 0x${hex(theme.ink)}`,
    `!define GETRICH_BRAND_MUTED 0x${hex(theme.muted)}`,
    `!define GETRICH_BRAND_PROGRESS 0x${colorref(theme.progress)}`,
    '',
  ].join('\n'));
  if (process.argv.includes('--assets-only')) return;
  if (process.platform !== 'win32') throw new Error('NSIS installer UI resource compilation requires Windows.');
  const { rc, link, vcvars } = findWindowsTools();
  run('cmd.exe', ['/d', '/c', 'call build-window.cmd "%GETRICH_VCVARS%"'], {
    cwd: installer,
    env: { ...process.env, GETRICH_VCVARS: vcvars },
    windowsVerbatimArguments: true,
  });
  const res = join(generated, 'brand-ui.res');
  run(rc, ['/nologo', '/fo', res, join(installer, 'brand-ui.rc')]);
  run(link, ['/NOLOGO', '/DLL', '/NOENTRY', '/MACHINE:X86', `/OUT:${join(generated, 'brand-ui.exe')}`, res]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
