import { requestApi, type ApiRouteId, type SessionResponse } from '../http-client.ts';
import { isDesktopRuntime } from '../../lib/platform/index.ts';

declare const __FACAI_LOCAL_ACCOUNT_API__: boolean | undefined;

export interface AccountRequestError extends Error {
  status: number;
}

// The desktop bridge is a real account API transport, independently of the
// web bundle's compile-time flag. Transport capability never grants privileges.
export const usesWebAccountApi: boolean =
  !isDesktopRuntime() &&
  typeof __FACAI_LOCAL_ACCOUNT_API__ !== 'undefined' && __FACAI_LOCAL_ACCOUNT_API__;
export const usesAccountApi: boolean = isDesktopRuntime() || usesWebAccountApi;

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
): Promise<SessionResponse> => request<SessionResponse>('accountSession', { signal });

export async function signInToAccountApi(
  email: string,
  password: string,
): Promise<SessionResponse | null> {
  try {
    return await request<SessionResponse>('accountLogin', {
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
