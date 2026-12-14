import { requestApi } from '../http-client.js';

export const usesLocalAccountApi =
  typeof __FACAI_LOCAL_ACCOUNT_API__ !== 'undefined' && __FACAI_LOCAL_ACCOUNT_API__;

async function request(id, { payload, signal } = {}) {
  const { response, data } = await requestApi(id, { payload, signal });
  if (response.ok) return data;
  throw Object.assign(new Error('Account request failed'), { status: response.status });
}

export const readAccountSession = (signal) => request('accountSession', { signal });
export async function signInToAccountApi(email, password) {
  try {
    return await request('accountLogin', { payload: { email, password } });
  } catch (error) {
    if (error.status === 401) return null;
    throw error;
  }
}
export const revokeAccountSession = () => request('accountLogout');
export const readAccountMailPreferences = (signal) => request('preferencesRead', { signal });
export const updateAccountMailPreferences = (patch) =>
  request('preferencesUpdate', { payload: patch });
