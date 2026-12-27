/* SPDX-License-Identifier: GPL-3.0-only */
import vaultRegistry from '../../generated/api/validation-registry-vault.gen.ts';

// Only the three fixed, credential-bearing GetRich account operations use
// this boundary. The external Vaultwarden SDK keeps its own protocol/transport.
function schemas(path: string, method: string) {
  if (method === 'POST' && path === '/api/account/integrations/vaultwarden/unlock')
    return vaultRegistry.vaultwardenUnlock;
  if (method === 'POST' && path === '/api/account/integrations/vaultwarden/pin')
    return vaultRegistry.vaultwardenPinUpdate;
  if (method === 'PUT' && path === '/api/account/integrations/vaultwarden')
    return vaultRegistry.vaultwardenConfigUpdate;
  throw new Error('保险库接口不受支持。');
}

export function parseVaultAccountBody(path: string, method: string, value: unknown) {
  const parsed = schemas(path, method).body.safeParse(value);
  if (!parsed.success) throw new Error('保险库接口请求无效，请重新验证。');
  return parsed.data;
}

export async function readVaultAccountResponse(path: string, method: string, response: Response) {
  // Do not attach Zod issues, JSON parse errors, or response content: these
  // could contain credentials and must never reach UI diagnostics.
  const expected = Object.entries(schemas(path, method).responses)
    .find(([status]) => status === String(response.status))?.[1];
  const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (!response.ok || !expected || expected.transport !== 'json' ||
      !contentType || !(expected.contentTypes as readonly string[]).includes(contentType))
    throw new Error('保险库接口响应无效，请重新验证。');
  let value: unknown;
  try { value = await response.json(); }
  catch { throw new Error('保险库接口响应无效，请重新验证。'); }
  const parsed = expected.schema.safeParse(value);
  if (!parsed.success) throw new Error('保险库接口响应无效，请重新验证。');
  return parsed.data;
}
