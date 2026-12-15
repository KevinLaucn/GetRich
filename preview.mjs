// Compatibility entry for the installed local LaunchAgent.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('.', import.meta.url)));
const cargoHome = process.env.CARGO_HOME || join(homedir(), '.cargo');
const env = { ...process.env, PATH: join(cargoHome, 'bin') + ':' + (process.env.PATH ?? '') };
// Keep the existing path, but serve dist and API from the same Axum runtime as production.
process.execve('/usr/bin/env', [
  'env', 'cargo', 'run', '--locked', '-p', 'getrich-server', '--bin', 'getrich-app',
], env);
