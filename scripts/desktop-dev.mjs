import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const devDataDir = join(root, '.desktop-dev-data');
const viteUrl = 'http://127.0.0.1:4178';
const isWindows = process.platform === 'win32';
const npmCmd = isWindows ? 'npm.cmd' : 'npm';
const tauriBin = join(root, 'node_modules', '.bin', isWindows ? 'tauri.cmd' : 'tauri');

mkdirSync(devDataDir, { recursive: true });

async function isViteReachable() {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    const res = await fetch(viteUrl, { signal: controller.signal });
    clearTimeout(timer);
    return res.status < 500;
  } catch {
    return false;
  }
}

async function waitForVite(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isViteReachable()) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

let viteChild = null;
let tauriChild = null;
let shuttingDown = false;

function cleanup(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (tauriChild && !tauriChild.killed) {
    try {
      tauriChild.kill('SIGTERM');
    } catch {
      // Ignore
    }
  }
  if (viteChild && !viteChild.killed) {
    try {
      viteChild.kill('SIGTERM');
    } catch {
      // Ignore
    }
  }
  process.exit(exitCode);
}

process.on('SIGINT', () => cleanup(0));
process.on('SIGTERM', () => cleanup(0));

async function main() {
  console.log(`[desktop-dev] Platform: ${process.platform} (${process.arch})`);
  console.log(`[desktop-dev] Isolated dev data root: ${devDataDir}`);

  if (await isViteReachable()) {
    console.log(`[desktop-dev] Reusing existing Vite HMR server at ${viteUrl}`);
  } else {
    console.log(`[desktop-dev] Starting Vite dev server at ${viteUrl}...`);
    viteChild = spawn(npmCmd, ['run', 'dev', '--workspace', '@getrich/frontend'], {
      cwd: root,
      stdio: 'inherit',
      shell: isWindows,
    });
    viteChild.on('exit', (code) => {
      if (!shuttingDown) {
        console.error(`[desktop-dev] Vite dev server exited unexpectedly (code=${code ?? 'null'})`);
        cleanup(code ?? 1);
      }
    });
    const ready = await waitForVite();
    if (!ready) {
      console.error(`[desktop-dev] Timed out waiting for ${viteUrl}`);
      cleanup(1);
    }
  }

  const openDevtools = process.argv.includes('--devtools') ? '1' : process.env.GETRICH_DESKTOP_DEVTOOLS ?? '0';
  const env = {
    ...process.env,
    GETRICH_DESKTOP_DEV_ROOT: devDataDir,
    GETRICH_DESKTOP_DEVTOOLS: openDevtools,
    RUST_LOG: process.env.RUST_LOG ?? 'info,getrich_desktop_core=debug,getrich_desktop_windows=debug',
  };

  console.log('[desktop-dev] Launching Tauri 2 native window (HMR + Rust watch enabled)...');
  tauriChild = spawn(
    tauriBin,
    ['dev', '--config', join(root, 'app/desktop/windows/src-tauri/tauri.conf.json')],
    {
      cwd: join(root, 'app/desktop/windows/src-tauri'),
      env,
      stdio: 'inherit',
      shell: isWindows,
    },
  );

  tauriChild.on('exit', (code) => {
    cleanup(code ?? 0);
  });
}

void main();
