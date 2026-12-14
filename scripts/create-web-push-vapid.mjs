import { open } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import * as webPush from 'web-push';

const [, , path, subject] = process.argv;
const app = new URL('../', import.meta.url);
const fromRoot = path && relative(decodeURIComponent(app.pathname), resolve(path));
if (!path || !isAbsolute(path) || !fromRoot?.startsWith('..' + sep) ||
    !/^mailto:[^\s@]+@[^\s@]+$/.test(subject ?? '')) {
  console.error('Usage: node scripts/create-web-push-vapid.mjs /absolute/private/web-push-vapid.json mailto:operator@example.com');
  process.exitCode = 1;
} else {
  const file = await open(path, 'wx', 0o600);
  try { await file.writeFile(JSON.stringify({ ...webPush.generateVAPIDKeys(), subject }) + '\n'); }
  finally { await file.close(); }
}
