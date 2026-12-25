import { requestAccountOperation, type VaultwardenUpdateRequest } from '../http-client';

export const getVaultwardenConfig = (signal?: AbortSignal) =>
  requestAccountOperation('vaultwardenConfigGet', { signal });
export const saveVaultwardenConfig = (body: VaultwardenUpdateRequest) =>
  requestAccountOperation('vaultwardenConfigUpdate', { body });
export const testVaultwardenConfig = (origin: string) =>
  requestAccountOperation('vaultwardenConfigTest', { body: { origin } });
