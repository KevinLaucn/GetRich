import { requestApi } from '../http-client.js';

const authExpiredStates = new Set(['invalid_key', 'insufficient_access', 'billing_required']);
const errorStates = new Set(['rate_limited', 'unavailable']);

export function mapZernioStatus(result) {
  if (!result) return 'unverified';
  if (result.state === 'verified') {
    if (result.reconnectCount > 0) return 'auth_expired';
    return result.connectedCount > 0 ? 'healthy' : 'unverified';
  }
  if (authExpiredStates.has(result.state)) return 'auth_expired';
  if (result.state === 'not_configured') return 'not_connected';
  if (errorStates.has(result.state)) return 'error';
  return 'unverified';
}

export async function checkZernioConnection(signal) {
  const { response, data } = await requestApi('zernioStatus', { signal });
  if (response.status === 401) return { state: 'login_required' };
  if (response.status === 403) return { state: 'admin_required' };
  if (response.status === 404) return { state: 'disabled' };
  if (!response.ok) return { state: 'unavailable' };
  return data;
}
