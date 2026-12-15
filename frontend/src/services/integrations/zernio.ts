import { requestApi, type ApiSchemas } from '../http-client.ts';

export type ZernioCheckResult =
  | ApiSchemas['ZernioStatusResponse']
  | { state: 'login_required' | 'admin_required' | 'disabled' | 'unavailable' };

export type ZernioMappedStatus =
  | 'unverified'
  | 'auth_expired'
  | 'healthy'
  | 'not_connected'
  | 'error';

const authExpiredStates = new Set(['invalid_key', 'insufficient_access', 'billing_required']);
const errorStates = new Set(['rate_limited', 'unavailable']);

export function mapZernioStatus(result?: ZernioCheckResult | null): ZernioMappedStatus {
  if (!result) return 'unverified';
  if (result.state === 'verified') {
    if ('reconnectCount' in result && result.reconnectCount > 0) return 'auth_expired';
    return 'connectedCount' in result && result.connectedCount > 0 ? 'healthy' : 'unverified';
  }
  if (authExpiredStates.has(result.state)) return 'auth_expired';
  if (result.state === 'not_configured') return 'not_connected';
  if (errorStates.has(result.state)) return 'error';
  return 'unverified';
}

export async function checkZernioConnection(signal?: AbortSignal): Promise<ZernioCheckResult> {
  const { response, data } = await requestApi<ApiSchemas['ZernioStatusResponse']>('zernioStatus', {
    signal,
  });
  if (response.status === 401) return { state: 'login_required' };
  if (response.status === 403) return { state: 'admin_required' };
  if (response.status === 404) return { state: 'disabled' };
  if (!response.ok || !data) return { state: 'unavailable' };
  return data;
}
