import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';
import assert from 'node:assert/strict';

const src = fileURLToPath(new URL('../app/frontend/src/', import.meta.url));
const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  );
const read = (file) => readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const files = walk(src).filter((file) => /\.(css|jsx?|tsx?)$/.test(file));
const theme = join(src, 'styles/theme.css');
const tokens = read(theme);
const known = new Set(
  files.flatMap((file) => [...read(file).matchAll(/(--[\w-]+)["']?\s*:/g)].map((m) => m[1])),
);
// Base UI Tabs.Indicator supplies its measured geometry on the indicator element.
const tabsRuntimeTokens = new Set([
  '--active-tab-width', '--active-tab-height', '--active-tab-top', '--active-tab-left',
]);
// The upstream ReUI/shadcn sources keep their registry defaults. Workspace-owned
// JSX and CSS must use semantic tokens instead of choosing palette shades.
const workspaceOwned = /^(?:app|pages|features|styles|components\/(?:common|charts|editor))\//;
const literalColor = /#[\da-f]{3,8}\b|\b(?:rgb|rgba|hsl|hsla|oklch|oklab|lab|lch)\(\s*\d/i;
const paletteUtility =
  /\b(?:text|bg|fill|stroke|border|ring|outline|from|to|via|decoration|divide|accent|caret|shadow|ring-offset)-(?:black|white|(?:neutral|gray|slate|stone|zinc|mauve|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3})\b/;
let workspaceCount = 0;

for (const file of files) {
  const text = read(file);
  const name = relative(src, file).replaceAll('\\', '/');
  if (file !== theme) {
    assert(
      !/--(?:font-(?:family|size-[\w-]+|weight-[\w-]+)|text-[\w-]+|palette-[\w-]+|color-[\w-]+|shell-[\w-]+|assistant-[\w-]+|menu-[\w-]+|wash-[\w-]+|motion-[\w-]+|radius(?:-[\w-]+)?|background|foreground|primary|secondary|popover|muted|accent|destructive(?:-foreground)?|success(?:-foreground)?|info(?:-foreground)?|warning(?:-foreground)?|invert(?:-foreground)?)\s*:/.test(
        text,
      ),
      name + ': theme value defined outside theme.css',
    );
    assert(!/@font-face/.test(text), name + ': font face outside theme.css');
  }
  if (file !== theme && workspaceOwned.test(name)) {
    workspaceCount += 1;
    assert(!literalColor.test(text), name + ': raw color outside theme.css');
    assert(!paletteUtility.test(text), name + ': use a semantic theme token instead of a shade');
    assert(
      !/\bcolor-mix\s*\(|(?:var\(|\(--)(?:--)?palette-/.test(text),
      name + ': keep palette mixing and raw palette access in theme.css',
    );
    if (file.endsWith('.jsx') || file.endsWith('.tsx')) {
      assert(!/<button(?=[\s>])/.test(text), name + ': use Button or WorkspaceAction');
      assert(!/\bsize=\{\s*\d+\s*\}/.test(text), name + ': use the shared icon size scale');
      assert(!/\b(?:fontSize|fontFamily|fontWeight|letterSpacing)\s*:/.test(text), name + ': use theme typography instead of inline styles');
    }
    if (file.endsWith('.css')) {
      for (const [, prop, value] of text.matchAll(/^\s*((?:row-|column-)?gap|padding(?:-[\w-]+)?|margin(?:-[\w-]+)?):\s*([^;\n]+)/gm)) {
        assert(!/(?:^|[\s,(])-?(?:\d+\.?\d*|\.\d+)(?:px|rem)\b/.test(value), `${name}: use the spacing scale for ${prop}: ${value}`);
      }
      for (const [, prop, value] of text.matchAll(/\b(font-family|font-weight|line-height|letter-spacing)\s*:\s*([^;}]+)/g)) {
        assert(/^(?:var\(--[\w-]+\)|inherit|normal|unset)$/.test(value.trim()), `${name}: use a typography token for ${prop}: ${value}`);
      }
    }
  }
  if (file.endsWith('.css') && file !== theme) {
    assert(
      !/#[\da-f]{3,8}\b|\b(?:rgb|rgba|hsl|hsla|oklch|lab)\(\s*\d/i.test(text),
      name + ': raw color outside theme.css',
    );
    for (const [, key] of text.matchAll(/var\((--[\w-]+)/g))
      assert(known.has(key) || (name === 'components/common/workspace-tabs.css' && tabsRuntimeTokens.has(key)), name + ': undefined ' + key);
    for (const [, value] of text.matchAll(/\bfont-size:\s*([^;}]+)/g)) {
      assert(
        /^(?:var\(--font-size-[\w-]+\)|inherit)$/.test(value.trim()),
        name + ': unshared font size ' + value,
      );
    }
  }
  if (name.startsWith('components/blocks/')) {
    assert(
      !/(?<!&)#[\da-f]{3,8}\b|(?:rgba?|oklch)\(\s*\d/i.test(text),
      name + ': raw shell color outside theme.css',
    );
  }
}
assert.match(tokens, /--font-size-aux:\s*0\.75rem/);
assert.match(tokens, /--font-size-ui:\s*0\.8125rem/);
assert.match(tokens, /--font-size-body:\s*0\.875rem/);
assert.match(tokens, /--font-size-section:\s*1rem/);
assert.match(tokens, /--font-size-title:\s*1\.25rem/);
assert.match(tokens, /--font-size-metric:\s*1\.5rem/);
assert.match(tokens, /--text-base:\s*var\(--font-size-section\)/);
assert.match(tokens, /--font-device-sans:[\s\S]*?system-ui/);
assert.match(tokens, /--font-family:\s*var\(--font-device-sans\)/);
assert.doesNotMatch(tokens, /Inter Login/);
assert.match(tokens, /\.dark\s*\{/);
for (const name of [
  'destructive-foreground',
  'success',
  'success-foreground',
  'info',
  'info-foreground',
  'warning',
  'warning-foreground',
  'invert',
  'invert-foreground',
]) {
  assert(
    (tokens.match(new RegExp(`--${name}\\s*:`, 'g')) ?? []).length >= 2,
    `Missing light/dark token: ${name}`,
  );
  assert.match(
    tokens,
    new RegExp(`--color-${name}:\\s*var\\(--${name}\\)`),
    `Missing Tailwind mapping: ${name}`,
  );
}
assert.match(tokens, /:root\[data-workspace-font='harmony'\]\s*\{\s*--font-family:\s*'HarmonyOS Sans SC', var\(--font-device-sans\)/);
assert.doesNotMatch(tokens, /@font-face[\s\S]*?HarmonyOS Sans SC/);
assert.equal(
  walk(src).some(file => /HarmonyOS.*\.(?:ttf|otf|woff2?)$/i.test(file)),
  false,
  'HarmonyOS is device-only; its restricted font assets must not be distributed',
);
assert.ok(readFileSync(join(src, 'assets/fonts/HarmonyOS-Sans-LICENSE.txt')).length > 0,
  'Preserve the original font license notice');
assert.match(
  read(join(src, 'features/mail/mail-workspace.css')),
  /\.mx-row\s*\{[^}]*font-size:\s*var\(--font-size-body\)/,
);
console.log(
  'Theme: one entry, official shell colors, system-ui default fonts, dark mode, and 14px/20px body scale verified.',
);
console.log(`Theme: checked ${workspaceCount} workspace UI sources for color, spacing, typography and component reuse.`);
