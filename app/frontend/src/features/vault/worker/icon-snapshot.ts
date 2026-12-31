// The SDK owns the local user data key. Only the authenticated icon envelope
// may cross this boundary, never a generic decrypt operation or key material.
const purpose = 'getrich/vault-icons/v1';
export type IconRow = [host: string, refreshed: number, png: string, retryAt: number];
export const MAX_ICONS = 256;
export const MAX_FAILURES = 256;
export const MAX_ENCODED = 2 * 1024 * 1024;
export const MAX_SEALED = 4 * 1024 * 1024;

export async function iconScope(owner: string, base: string, user: string, email: string) {
  if (![owner, base, user, email].every(value => typeof value === 'string' && value.length > 0)) throw Error();
  const bytes = new TextEncoder().encode(JSON.stringify([purpose, owner, base, user, email]));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
}

function check(rows: unknown): IconRow[] {
  if (!Array.isArray(rows) || rows.length > MAX_ICONS + MAX_FAILURES) throw Error();
  let size = 0;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 4) throw Error();
    const [host, time, png, retry] = row;
    if (typeof host !== 'string' || host.length > 253 || !/^[a-z0-9.-]+$/.test(host) ||
        !Number.isSafeInteger(time) || !Number.isSafeInteger(retry) ||
        typeof png !== 'string' || png.length > 65536 || png.length % 4 !== 0 ||
        (png && !/^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(png))) throw Error();
    size += png.length;
    if (size > MAX_ENCODED) throw Error();
  }
  return rows;
}

interface LocalCrypto {
  encrypt_with_local_user_data_key(plaintext: string): string;
  decrypt_with_local_user_data_key(ciphertext: string): string;
}

export function sealIcons(sdk: LocalCrypto, scope: string, rows: unknown) {
  if (!scope) throw Error();
  return sdk.encrypt_with_local_user_data_key(JSON.stringify([purpose, scope, check(rows)]));
}

export function openIcons(sdk: LocalCrypto, scope: string, sealed: string) {
  if (!scope || typeof sealed !== 'string' || sealed.length > MAX_SEALED) throw Error();
  const value = JSON.parse(sdk.decrypt_with_local_user_data_key(sealed));
  if (!Array.isArray(value) || value.length !== 3 || value[0] !== purpose || value[1] !== scope) throw Error();
  return check(value[2]);
}
