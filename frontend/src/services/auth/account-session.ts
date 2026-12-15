import { requestApi, type ApiRouteId, type ApiSchemas } from '../http-client.ts';

declare const __FACAI_LOCAL_ACCOUNT_API__: boolean | undefined;

export interface AccountRequestError extends Error {
  status: number;
}

export const usesLocalAccountApi: boolean =
  typeof __FACAI_LOCAL_ACCOUNT_API__ !== 'undefined' && __FACAI_LOCAL_ACCOUNT_API__;

async function request<T>(
  id: ApiRouteId,
  { payload, signal }: { payload?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  const { response, data } = await requestApi<T>(id, { payload, signal });
  if (response.ok) return data as T;
  throw Object.assign(new Error('Account request failed'), {
    status: response.status,
  }) as AccountRequestError;
}

export const readAccountSession = (
  signal?: AbortSignal,
): Promise<ApiSchemas['SessionResponse']> => request<ApiSchemas['SessionResponse']>('accountSession', { signal });

export async function signInToAccountApi(
  email: string,
  password: string,
): Promise<ApiSchemas['SessionResponse'] | null> {
  try {
    return await request<ApiSchemas['SessionResponse']>('accountLogin', {
      payload: { email, password },
    });
  } catch (error) {
    if (error && typeof error === 'object' && 'status' in error && (error as { status: unknown }).status === 401) {
      return null;
    }
    throw error;
  }
}

export const revokeAccountSession = (): Promise<unknown> => request<unknown>('accountLogout');
export const readAccountMailPreferences = (signal?: AbortSignal): Promise<unknown> =>
  request<unknown>('preferencesRead', { signal });
export const updateAccountMailPreferences = (patch: Record<string, unknown>): Promise<unknown> =>
  request<unknown>('preferencesUpdate', { payload: patch });
