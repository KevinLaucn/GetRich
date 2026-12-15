import {
  apiFailureMatches,
  foregroundMail,
  parseQuery,
  routes,
} from '../../../contracts/http/routes.mjs';
import * as sdk from '../generated/api/sdk.gen.ts';
import type { ForegroundMailEvent } from '../generated/api/types.gen.ts';
export type * from '../generated/api/types.gen.ts';
export type ApiRouteId = keyof typeof routes;

export interface ApiContractError extends Error {
  code: string;
  status: number;
}

export interface RequestApiOptions {
  query?: Record<string, string>;
  payload?: unknown;
  signal?: AbortSignal;
  keepalive?: boolean;
}

export interface RequestApiResult<T = unknown> {
  response: Response;
  data?: T;
}

const invalid = (status: number, code = 'invalid_response'): ApiContractError =>
  Object.assign(new Error('API contract violation'), { code, status });

const accountSessionRejected = new EventTarget();

export function subscribeAccountSessionRejected(listener: EventListener): () => void {
  accountSessionRejected.addEventListener('rejected', listener);
  return () => accountSessionRejected.removeEventListener('rejected', listener);
}

export async function requestApi<T = unknown>(
  id: ApiRouteId | string,
  { query, payload, signal, keepalive }: RequestApiOptions = {},
): Promise<RequestApiResult<T>> {
  const route = Object.hasOwn(routes, id) ? routes[id as ApiRouteId] : undefined;
  const entries = new URLSearchParams(query);
  if (
    !route ||
    !['json', 'binary'].includes(route.transport) ||
    !parseQuery(route, entries).success
  ) {
    throw invalid(400, 'invalid_request');
  }
  const bodySchema = 'body' in route ? route.body : undefined;
  const input = bodySchema?.safeParse(payload);
  if (input ? !input.success : payload !== undefined) {
    const bodyError = typeof route.bodyError === 'string' ? route.bodyError : undefined;
    throw invalid(400, bodyError ?? 'invalid_request');
  }
  const transport = {
    signal,
    keepalive,
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
  } satisfies RequestInit;
  let response: Response;
  let sdkError: unknown;
  if (route.transport === 'json') {
    // One adapter for the dynamic route-ID API: the compatibility schemas above
    // validate the heterogeneous input before dispatch to the matching operation.
    // The operation itself owns the URL, method and request serialization.
    const operation = sdk[id as keyof typeof sdk] as unknown as (options: typeof transport & {
      baseUrl: string;
      query: Record<string, string>;
      body: unknown;
      parseAs: 'stream';
      responseStyle: 'fields';
      throwOnError: false;
    }) => Promise<{ response?: Response; error?: unknown }>;
    if (typeof operation !== 'function') throw invalid(400, 'invalid_request');
    const result = await operation({
      ...transport,
      baseUrl: globalThis.location?.origin ?? 'http://localhost',
      query: Object.fromEntries(entries),
      body: input?.data,
      parseAs: 'stream',
      responseStyle: 'fields',
      throwOnError: false,
    });
    if (!result.response) throw result.error ?? invalid(502);
    response = result.response;
    sdkError = result.error;
  } else {
    // Binary responses must remain unread for downstream download callers.
    const url = route.path + (entries.size ? '?' + entries.toString() : '');
    response = await fetch(url, { ...transport, method: route.method });
  }
  if (
    response.status === 401 &&
    !signal?.aborted &&
    route.path.startsWith('/api/account/') &&
    id !== 'accountLogin' &&
    id !== 'accountSession' &&
    id !== 'accountLogout'
  ) {
    accountSessionRejected.dispatchEvent(new Event('rejected'));
  }
  if (response.ok && route.transport === 'binary') return { response };
  const data: unknown =
    route.transport === 'binary' || response.ok
      ? await response.json().catch(() => null)
      : typeof sdkError === 'string' || sdkError === undefined
        ? null
        : sdkError;
  if (response.ok) {
    const responseSchema = 'response' in route ? route.response : undefined;
    if (!responseSchema?.safeParse(data).success) throw invalid(502);
  } else if (data !== null && !apiFailureMatches(route, data)) {
    throw invalid(502);
  }
  return { response, data: data as T };
}

export type ForegroundMailPayload = ForegroundMailEvent;

export function watchMailStream(
  onMail: (event: ForegroundMailPayload) => void | Promise<void>,
): () => void {
  const source = new EventSource(routes.pushForeground.path);
  source.addEventListener('mail', (event: MessageEvent<string>) => {
    try {
      const parsed = foregroundMail.safeParse(JSON.parse(event.data));
      if (parsed.success) void onMail(parsed.data as ForegroundMailPayload);
    } catch {
      /* Ignore malformed events. */
    }
  });
  return () => source.close();
}
