import {
  apiFailureMatches,
  foregroundMail,
  parseQuery,
  routes,
} from '../../../contracts/http/routes.mjs';
import * as sdk from '../generated/api/sdk.gen.ts';
import {
  zMailAccountsResponse,
  zSocialInboxConfiguration,
  zWorkspaceNotificationEvent,
} from '../generated/api/validation-schema-core.gen.ts';
import { operationSchemaLoader } from '../generated/api/validation-loader.gen.ts';
import {
  desktopPlatform,
  getActiveDesktopServer,
  isDesktopRuntime,
} from '../lib/platform/index.ts';
import { getMemoryCacheScope, subscribeCacheScope } from '../lib/query-client.ts';
import type {
  ForegroundMailEvent,
  WorkspaceNotificationEvent,
} from '../generated/api/types.gen.ts';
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

function resolveBaseUrl(): string {
  if (isDesktopRuntime()) {
    const active = getActiveDesktopServer();
    if (active) return active;
  }
  return globalThis.location?.origin ?? 'http://localhost';
}

/** Capture the intended transport and identity before any async request preparation. */
function captureRequestContext(signal?: AbortSignal) {
  const baseUrl = resolveBaseUrl();
  const scope = getMemoryCacheScope();
  const desktopServer = isDesktopRuntime() ? getActiveDesktopServer() : null;
  const ensureCurrent = () => {
    signal?.throwIfAborted();
    if (baseUrl !== resolveBaseUrl() || scope !== getMemoryCacheScope() ||
        desktopServer !== (isDesktopRuntime() ? getActiveDesktopServer() : null)) {
      throw new DOMException('Account context changed', 'AbortError');
    }
  };
  return { baseUrl, desktopServer, ensureCurrent, signal };
}
type RequestContext = ReturnType<typeof captureRequestContext>;

async function desktopAwareFetch(
  context: RequestContext,
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  context.ensureCurrent();
  const serverUrl = context.desktopServer;
  if (!serverUrl) {
    // A network error from a retired session is stale too.
    try {
      const response = await fetch(input, init);
      context.ensureCurrent();
      return response;
    } catch (error) {
      context.ensureCurrent();
      throw error;
    }
  }
  const req = input instanceof Request ? input : new Request(new URL(String(input), serverUrl), init);
  const parsedUrl = new URL(req.url, serverUrl);
  if (parsedUrl.origin !== new URL(serverUrl).origin) throw invalid(400, 'invalid_request');
  const path = parsedUrl.pathname + parsedUrl.search;
  const headers: Record<string, string> = {};
  req.headers.forEach((value, key) => {
    headers[key] = value;
  });
  const body =
    req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.text();
  // Native IPC cannot be cancelled. Recheck after serializing the body, pin the
  // original server, and reject its result after a scope change or abort.
  context.ensureCurrent();
  const isBinaryDownload =
    req.method === 'GET' &&
    (parsedUrl.pathname === '/api/mail/attachment' ||
      parsedUrl.pathname === '/api/mail/message/raw' ||
      parsedUrl.pathname === '/api/account/webdav/files/download');
  if (isBinaryDownload) {
    let binRes;
    try {
      binRes = await desktopPlatform.httpBinaryRequest(serverUrl, {
        method: req.method,
        path,
        headers,
      });
    } catch (error) {
      context.ensureCurrent();
      throw error;
    }
    context.ensureCurrent();
    const binBody =
      binRes.status === 204 || binRes.status === 304
        ? null
        : (binRes.bodyBytes as unknown as BodyInit);
    return new Response(binBody, {
      status: binRes.status,
      headers: binRes.headers,
    });
  }
  let res;
  try {
    res = await desktopPlatform.httpRequest(serverUrl, {
      method: req.method,
      path,
      headers,
      body,
    });
  } catch (error) {
    context.ensureCurrent();
    throw error;
  }
  context.ensureCurrent();
  let bodyInit: BodyInit | null = null;
  if (res.status !== 204 && res.status !== 304) {
    if (res.bodyBase64) {
      const binary = globalThis.atob(res.bodyBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      bodyInit = bytes;
    } else {
      bodyInit = res.body;
    }
  }
  return new Response(bodyInit, {
    status: res.status,
    headers: res.headers,
  });
}

/** Binary/SSE callers consume the body after the request promise returns. Retire
 * its reader too, so already-open downloads/streams cannot leak into a new scope. */
function guardStreamingResponse(response: Response, context: RequestContext): Response {
  if (!response.body) return response;
  context.ensureCurrent();
  const reader = response.body.getReader();
  let controller: ReadableStreamDefaultController<Uint8Array>;
  let finished = false;
  let unsubscribe: (() => void) | undefined;
  const cleanup = () => {
    finished = true;
    unsubscribe?.();
    context.signal?.removeEventListener('abort', check);
  };
  function check() {
    if (finished) return;
    try {
      context.ensureCurrent();
    } catch (error) {
      cleanup();
      controller.error(error);
      void reader.cancel(error).catch(() => {});
    }
  }
  const body = new ReadableStream<Uint8Array>({
    start(target) {
      controller = target;
      unsubscribe = subscribeCacheScope(check);
      context.signal?.addEventListener('abort', check, { once: true });
      check();
    },
    async pull(target) {
      if (finished) return;
      try {
        context.ensureCurrent();
        const { done, value } = await reader.read();
        if (finished) return;
        context.ensureCurrent();
        if (done) { cleanup(); target.close(); }
        else target.enqueue(value);
      } catch (error) {
        if (finished) return;
        cleanup();
        target.error(error);
        void reader.cancel(error).catch(() => {});
      }
    },
    cancel(reason) {
      cleanup();
      return reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export function binaryApiHref(id: ApiRouteId, query: Record<string, string>): string {
  const route = routes[id];
  const entries = new URLSearchParams(query);
  if (route.transport !== 'binary' || !parseQuery(route, entries).success) {
    throw invalid(400, 'invalid_request');
  }
  return route.path + (entries.size ? '?' + entries.toString() : '');
}

// Older desktop bundles validate strict response shapes; these reads opt in
// to new mail metadata regardless of which API adapter the caller uses.
function operationHeaders(id: string): Record<string, string> | undefined {
  if (id === 'accountSession' || id === 'accountLogin') return { 'x-getrich-vaultwarden': '1' };
  if (id === 'mailSend') return { 'x-getrich-mail-send-protocol': '4' };
  if (id === 'mailSendStatus') return { 'x-getrich-mail-send-protocol': '3' };
  if (id === 'mailHealthSummary') return { 'x-getrich-mail-health': '2' };
  return id === 'mailThread' || id === 'mailMessage'
    ? { 'x-getrich-mail-sent': '1', 'x-getrich-mail-assets': '1' }
    : undefined;
}

const accountSessionRejected = new EventTarget();

function isAccountLoginRequired(data: unknown): boolean {
  return typeof data === 'object' && data !== null && 'error' in data &&
    data.error === 'login_required';
}

export function subscribeAccountSessionRejected(listener: EventListener): () => void {
  accountSessionRejected.addEventListener('rejected', listener);
  return () => accountSessionRejected.removeEventListener('rejected', listener);
}

export async function requestApi<T = unknown>(
  id: ApiRouteId | string,
  { query, payload, signal, keepalive }: RequestApiOptions = {},
): Promise<RequestApiResult<T>> {
  const context = captureRequestContext(signal);
  const { ensureCurrent, baseUrl } = context;
  ensureCurrent();
  const route = Object.hasOwn(routes, id) ? routes[id as ApiRouteId] : undefined;
  const hasPathParams = Boolean(route && 'params' in route && route.params);
  const entries = new URLSearchParams(hasPathParams ? undefined : query);
  const paramsValid = hasPathParams
    ? (
        route as unknown as { params: { safeParse: (v: unknown) => { success: boolean } } }
      ).params.safeParse(query ?? {}).success
    : true;
  if (
    !route ||
    !['json', 'binary'].includes(route.transport) ||
    !paramsValid ||
    (!hasPathParams && !parseQuery(route, entries).success)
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
    headers: operationHeaders(id),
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
    const operation = sdk[id as keyof typeof sdk] as unknown as (
      options: typeof transport & {
        baseUrl: string;
        path?: Record<string, string>;
        query: Record<string, string>;
        body: unknown;
        parseAs: 'stream';
        responseStyle: 'fields';
        throwOnError: false;
        fetch?: typeof fetch;
      },
    ) => Promise<{ response?: Response; error?: unknown }>;
    if (typeof operation !== 'function') throw invalid(400, 'invalid_request');
    const result = await operation({
      ...transport,
      baseUrl,
      path: hasPathParams ? query : undefined,
      query: Object.fromEntries(entries),
      body: input?.data,
      parseAs: 'stream',
      responseStyle: 'fields',
      throwOnError: false,
      fetch: (input, init) => desktopAwareFetch(context, input, init),
    });
    ensureCurrent();
    if (!result.response) throw result.error ?? invalid(502);
    response = result.response;
    sdkError = result.error;
  } else {
    // Binary responses must remain unread for downstream download callers.
    const url = route.path + (entries.size ? '?' + entries.toString() : '');
    response = await desktopAwareFetch(context, new URL(url, baseUrl), { ...transport, method: route.method });
  }
  ensureCurrent();
  if (response.ok && route.transport === 'binary') return { response: guardStreamingResponse(response, context) };
  const data: unknown =
    route.transport === 'binary' || response.ok
      ? await response.json().catch(() => null)
      : typeof sdkError === 'string' || sdkError === undefined
        ? null
        : sdkError;
  ensureCurrent();
  if (
    response.status === 401 &&
    !signal?.aborted &&
    id !== 'accountLogin' &&
    id !== 'accountSession' &&
    id !== 'accountLogout' &&
    (isDesktopRuntime() ? isAccountLoginRequired(data) : route.path.startsWith('/api/account/'))
  ) {
    accountSessionRejected.dispatchEvent(new Event('rejected'));
  }
  if (response.ok) {
    const responseSchema = 'response' in route ? route.response : undefined;
    if (!responseSchema?.safeParse(data).success) throw invalid(502);
  } else if (data !== null && !apiFailureMatches(route, data)) {
    throw invalid(502);
  }
  ensureCurrent();
  return { response, data: data as T };
}

type AccountOperationResponse<K extends keyof typeof sdk> = NonNullable<
  Extract<Awaited<ReturnType<(typeof sdk)[K]>>, { data: unknown }>['data']
>;

type AccountOperationOptions<K extends keyof typeof sdk> =
  NonNullable<Parameters<(typeof sdk)[K]>[0]>;

// Rust-native operations have no legacy Node/Zod contract. The generated SDK
// owns their request/response types and OpenAPI-generated Zod schemas validate at the boundary.
export async function requestAccountOperation<K extends keyof typeof sdk>(
  id: K,
  options: {
    signal?: AbortSignal;
    body?: AccountOperationOptions<K> extends { body?: infer B } ? B : never;
    path?: AccountOperationOptions<K> extends { path?: infer P } ? P : never;
    query?: AccountOperationOptions<K> extends { query?: infer Q } ? Q : never;
  } = {},
): Promise<AccountOperationResponse<K>> {
  const schemaLoader = operationSchemaLoader(String(id));
  if (!schemaLoader) throw invalid(502, 'missing_response_schema');
  const context = captureRequestContext(options.signal);
  const { baseUrl, ensureCurrent } = context;
  ensureCurrent();
  // GET can start while its validators download. Mutations retain their
  // validation before dispatch and never run when their chunk fails to load.
  const validated = !schemaLoader.parallelRead || options.body !== undefined
    ? await schemaLoader.load()
    : null;
  ensureCurrent();
  if (options.body !== undefined && validated?.body && !validated.body.safeParse(options.body).success) {
    throw invalid(400, 'invalid_request');
  }
  // A read's transport error must win even if its lazy chunk is slow or has
  // disappeared after an app update. Observe rejection immediately without
  // letting it mask session expiry, rate limits, or other HTTP errors.
  const pendingSchemas = validated === null
    ? schemaLoader.load().then(
        (schemas) => ({ ok: true as const, schemas }),
        (error: unknown) => ({ ok: false as const, error }),
      )
    : null;
  const request = sdk[id] as unknown as (options: {
    signal?: AbortSignal;
    body?: unknown;
    path?: unknown;
    query?: unknown;
    baseUrl: string;
    headers?: HeadersInit;
    credentials: 'same-origin';
    cache: 'no-store';
    redirect: 'error';
    responseStyle: 'fields';
    throwOnError: false;
    fetch?: typeof fetch;
  }) => Promise<{ response?: Response; data?: unknown; error?: unknown }>;
  const { response, data, error } = await request({
    ...options,
    baseUrl,
    headers: operationHeaders(String(id)),
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    responseStyle: 'fields',
    throwOnError: false,
    fetch: (input, init) => {
      // The SDK awaits request preparation before invoking fetch. Recheck
      // here as well, before an old operation can use the next account.
      ensureCurrent();
      return desktopAwareFetch(context, input, init);
    },
  });
  ensureCurrent();
  if (response?.status === 401 && !options.signal?.aborted &&
      (!isDesktopRuntime() || isAccountLoginRequired(error))) {
    accountSessionRejected.dispatchEvent(new Event('rejected'));
  }
  if (!response?.ok || data == null) {
    const errorCode =
      error &&
      typeof error === 'object' &&
      'error' in error &&
      typeof (error as { error?: unknown }).error === 'string'
        ? (error as { error: string }).error
        : 'connection_request_failed';
    const err = invalid(response?.status ?? 502, errorCode) as ApiContractError & { retryAfter?: number };
    const retryHeader = response?.headers.get('Retry-After');
    if (retryHeader && /^\d+$/.test(retryHeader.trim())) {
      err.retryAfter = Number(retryHeader.trim());
    }
    throw err;
  }
  const result = pendingSchemas ? await pendingSchemas : null;
  ensureCurrent();
  if (result && !result.ok) throw result.error;
  const schemas = validated ?? result?.schemas;
  if (!schemas) throw invalid(502, 'missing_response_schema');
  if (!schemas.response.safeParse(data).success) {
    throw invalid(502, 'invalid_response');
  }
  return data as AccountOperationResponse<K>;
}

export const requestGeneratedOperation = requestAccountOperation;

export async function requestAgentRunStream(
  body: unknown,
  signal?: AbortSignal,
): Promise<Response> {
  if (isDesktopRuntime() && getActiveDesktopServer()) {
    throw Object.assign(
      new Error('桌面客户端暂不支持 Agent 真实 SSE 流式传输，请在 Web 端使用该功能'),
      { code: 'desktop_sse_unsupported', status: 501 },
    );
  }
  const context = captureRequestContext(signal);
  const { baseUrl, ensureCurrent } = context;
  ensureCurrent();
  const target = baseUrl ? `${baseUrl}/api/account/agent/runs` : '/api/account/agent/runs';
  const response = await desktopAwareFetch(context, target, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify(body),
    signal,
  });
  ensureCurrent();
  if (response.status === 401 && !signal?.aborted) {
    accountSessionRejected.dispatchEvent(new Event('rejected'));
  }
  if (!response.ok) {
    let errorCode = 'agent_stream_failed';
    try {
      const payload = (await response.json()) as { error?: unknown };
      if (typeof payload?.error === 'string' && payload.error) {
        errorCode = payload.error;
      }
    } catch {
      // ignore non-json error body
    }
    ensureCurrent();
    throw invalid(response.status, errorCode);
  }
  ensureCurrent();
  return guardStreamingResponse(response, context);
}

export async function uploadBinaryApi<T>(
  id: ApiRouteId,
  query: Record<string, string>,
  file: Blob | Uint8Array,
  options?: {
    contentType?: string;
    signal?: AbortSignal;
    onProgress?: (loaded: number, total: number) => void;
  },
): Promise<T> {
  const context = captureRequestContext(options?.signal);
  const route = routes[id];
  const searchParams = new URLSearchParams(query);
  const parsedQuery = parseQuery(route, searchParams);
  if (!parsedQuery.success) {
    throw invalid(400, 'invalid_request');
  }
  const qs = searchParams.toString();
  const targetUrl = new URL(qs ? `${route.path}?${qs}` : route.path, context.baseUrl);
  if (targetUrl.origin !== new URL(context.baseUrl).origin) {
    throw invalid(400, 'invalid_request');
  }
  const contentType =
    options?.contentType ||
    (file instanceof Blob && file.type ? file.type : 'application/octet-stream');

  if (context.desktopServer) {
    const rawBytes =
      file instanceof Uint8Array ? file : new Uint8Array(await file.arrayBuffer());
    context.ensureCurrent();
    options?.onProgress?.(0, rawBytes.byteLength);
    const transfer = new AbortController();
    const checkContext = () => {
      try { context.ensureCurrent(); }
      catch (error) { transfer.abort(error); }
    };
    const unsubscribe = subscribeCacheScope(checkContext);
    options?.signal?.addEventListener('abort', checkContext, { once: true });
    checkContext();
    let res;
    try {
      res = await desktopPlatform.httpUploadBinary(context.desktopServer, {
        method: 'POST',
        path: targetUrl.pathname + targetUrl.search,
        contentType,
        bytes: rawBytes,
        signal: transfer.signal,
        onProgress: options?.onProgress,
      });
      context.ensureCurrent();
    } finally {
      unsubscribe();
      options?.signal?.removeEventListener('abort', checkContext);
    }
    options?.onProgress?.(rawBytes.byteLength, rawBytes.byteLength);
    if (res.status < 200 || res.status >= 300) {
      let code = 'upload_failed';
      try {
        const parsed = JSON.parse(res.body) as { error?: string };
        if (typeof parsed?.error === 'string' && parsed.error) code = parsed.error;
      } catch {
        // ignore non-json error
      }
      throw invalid(res.status, code);
    }
    return JSON.parse(res.body) as T;
  }

  if (typeof XMLHttpRequest !== 'undefined' && file instanceof Blob) {
    return new Promise<T>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const onAbort = () => {
        xhr.abort();
        reject(new DOMException('Upload aborted', 'AbortError'));
      };
      if (options?.signal?.aborted) {
        onAbort();
        return;
      }
      options?.signal?.addEventListener('abort', onAbort, { once: true });
      xhr.open('POST', targetUrl.href, true);
      xhr.withCredentials = true;
      xhr.setRequestHeader('Content-Type', contentType);
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) {
          options?.onProgress?.(event.loaded, event.total);
        }
      };
      xhr.onload = () => {
        options?.signal?.removeEventListener('abort', onAbort);
        try {
          context.ensureCurrent();
        } catch (err) {
          reject(err);
          return;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            resolve(JSON.parse(xhr.responseText) as T);
          } catch {
            reject(invalid(xhr.status, 'invalid_response'));
          }
        } else {
          let code = 'upload_failed';
          try {
            const parsed = JSON.parse(xhr.responseText) as { error?: string };
            if (typeof parsed?.error === 'string' && parsed.error) code = parsed.error;
          } catch {
            // ignore
          }
          reject(invalid(xhr.status, code));
        }
      };
      xhr.onerror = () => {
        options?.signal?.removeEventListener('abort', onAbort);
        reject(invalid(0, 'network_error'));
      };
      xhr.send(file);
    });
  }

  const body = file instanceof Uint8Array ? (file as unknown as BodyInit) : file;
  const response = await fetch(targetUrl.href, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': contentType },
    body,
    signal: options?.signal,
  });
  context.ensureCurrent();
  if (!response.ok) {
    let code = 'upload_failed';
    try {
      const parsed = (await response.json()) as { error?: string };
      if (typeof parsed?.error === 'string' && parsed.error) code = parsed.error;
    } catch {
      // ignore
    }
    throw invalid(response.status, code);
  }
  return (await response.json()) as T;
}

export type ForegroundMailPayload = ForegroundMailEvent;
export type WorkspaceNotificationPayload = WorkspaceNotificationEvent;

export function watchNotificationStream(
  onMail: (event: ForegroundMailPayload) => void | Promise<void>,
  onNotification?: (event: WorkspaceNotificationPayload) => void | Promise<void>,
  signal?: AbortSignal,
  onTransportChange?: (open: boolean) => void,
): () => void {
  // Native HTTP sessions live in the desktop bridge, not the webview cookie
  // jar. Until that bridge supports SSE, its existing notification poller owns
  // delivery; opening a webview EventSource would use the wrong session.
  if (signal?.aborted || isDesktopRuntime() || typeof EventSource === 'undefined') {
    onTransportChange?.(false);
    return () => {};
  }
  const context = captureRequestContext(signal);
  const source = new EventSource(new URL(routes.pushForeground.path, context.baseUrl).href);
  let closed = false;
  let unsubscribe: (() => void) | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    source.close();
    onTransportChange?.(false);
    unsubscribe?.();
    signal?.removeEventListener('abort', close);
  };
  const current = () => {
    if (closed) return false;
    try {
      context.ensureCurrent();
      return true;
    } catch {
      close();
      return false;
    }
  };
  unsubscribe = subscribeCacheScope(current);
  signal?.addEventListener('abort', close, { once: true });
  source.addEventListener('open', () => { if (current()) onTransportChange?.(true); });
  source.addEventListener('error', () => { if (current()) onTransportChange?.(false); });
  source.addEventListener('mail', (event: MessageEvent<string>) => {
    if (!current()) return;
    try {
      const parsed = foregroundMail.safeParse(JSON.parse(event.data));
      if (parsed.success) void Promise.resolve(onMail(parsed.data as ForegroundMailPayload)).catch(() => {});
    } catch {
      /* Ignore malformed events. */
    }
  });
  source.addEventListener('notification', (event: MessageEvent<string>) => {
    if (!onNotification || !current()) return;
    try {
      const parsed = zWorkspaceNotificationEvent.safeParse(JSON.parse(event.data));
      if (parsed.success) void Promise.resolve(onNotification(parsed.data as WorkspaceNotificationPayload)).catch(() => {});
    } catch {
      /* Ignore malformed events. */
    }
  });
  // Let EventSource use its native reconnect policy. Every scope retirement
  // closes the stream immediately, including queued old events.
  return close;
}

export function watchMailStream(
  onMail: (event: ForegroundMailPayload) => void | Promise<void>,
  signal?: AbortSignal,
): () => void {
  return watchNotificationStream(onMail, undefined, signal);
}

export function isValidSocialInboxConfiguration(payload: unknown): boolean {
  return zSocialInboxConfiguration.safeParse(payload).success;
}

export function isValidMailAccounts(accounts: unknown): boolean {
  return zMailAccountsResponse.safeParse({ accounts }).success;
}

export async function uploadWebDavBinary<T>(
  query: { directory: string; filename: string; overwrite?: boolean },
  file: Blob | Uint8Array,
  options?: {
    contentType?: string;
    signal?: AbortSignal;
    onProgress?: (loaded: number, total: number) => void;
  },
): Promise<T> {
  const context = captureRequestContext(options?.signal);
  const searchParams = new URLSearchParams({
    directory: query.directory,
    filename: query.filename,
  });
  if (query.overwrite !== undefined) {
    searchParams.set('overwrite', String(query.overwrite));
  }
  const targetUrl = new URL(`/api/account/webdav/files/upload?${searchParams.toString()}`, context.baseUrl);
  if (targetUrl.origin !== new URL(context.baseUrl).origin) {
    throw invalid(400, 'invalid_request');
  }
  const contentType =
    options?.contentType ||
    (file instanceof Blob && file.type ? file.type : 'application/octet-stream');

  if (context.desktopServer) {
    const rawBytes = file instanceof Uint8Array ? file : new Uint8Array(await file.arrayBuffer());
    context.ensureCurrent();
    options?.onProgress?.(0, rawBytes.byteLength);
    const transfer = new AbortController();
    const checkContext = () => {
      try {
        context.ensureCurrent();
      } catch (error) {
        transfer.abort(error);
      }
    };
    const unsubscribe = subscribeCacheScope(checkContext);
    options?.signal?.addEventListener('abort', checkContext, { once: true });
    checkContext();
    let res;
    try {
      res = await desktopPlatform.httpUploadBinary(context.desktopServer, {
        method: 'POST',
        path: targetUrl.pathname + targetUrl.search,
        contentType,
        bytes: rawBytes,
        signal: transfer.signal,
        onProgress: options?.onProgress,
      });
      context.ensureCurrent();
    } finally {
      unsubscribe();
      options?.signal?.removeEventListener('abort', checkContext);
    }
    options?.onProgress?.(rawBytes.byteLength, rawBytes.byteLength);
    if (res.status < 200 || res.status >= 300) {
      let code = 'upload_failed';
      try {
        const parsed = JSON.parse(res.body) as { error?: string };
        if (typeof parsed?.error === 'string' && parsed.error) code = parsed.error;
      } catch {
        // ignore
      }
      throw invalid(res.status, code);
    }
    return JSON.parse(res.body) as T;
  }

  if (typeof XMLHttpRequest !== 'undefined' && file instanceof Blob) {
    return new Promise<T>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const onAbort = () => {
        xhr.abort();
        reject(new DOMException('Upload aborted', 'AbortError'));
      };
      if (options?.signal?.aborted) {
        onAbort();
        return;
      }
      options?.signal?.addEventListener('abort', onAbort, { once: true });
      xhr.open('POST', targetUrl.href, true);
      xhr.withCredentials = true;
      xhr.setRequestHeader('Content-Type', contentType);
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) {
          options?.onProgress?.(event.loaded, event.total);
        }
      };
      xhr.onload = () => {
        options?.signal?.removeEventListener('abort', onAbort);
        try {
          context.ensureCurrent();
        } catch (err) {
          reject(err);
          return;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            resolve(JSON.parse(xhr.responseText) as T);
          } catch {
            reject(invalid(xhr.status, 'invalid_response'));
          }
        } else {
          let code = 'upload_failed';
          try {
            const parsed = JSON.parse(xhr.responseText) as { error?: string };
            if (typeof parsed?.error === 'string' && parsed.error) code = parsed.error;
          } catch {
            // ignore
          }
          reject(invalid(xhr.status, code));
        }
      };
      xhr.onerror = () => {
        options?.signal?.removeEventListener('abort', onAbort);
        reject(invalid(0, 'network_error'));
      };
      xhr.send(file);
    });
  }

  const body = file instanceof Uint8Array ? (file as unknown as BodyInit) : file;
  const response = await fetch(targetUrl.href, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': contentType },
    body,
    signal: options?.signal,
  });
  context.ensureCurrent();
  if (!response.ok) {
    let code = 'upload_failed';
    try {
      const parsed = (await response.json()) as { error?: string };
      if (typeof parsed?.error === 'string' && parsed.error) code = parsed.error;
    } catch {
      // ignore
    }
    throw invalid(response.status, code);
  }
  return (await response.json()) as T;
}

export async function downloadWebDavBinary(
  path: string,
  signal?: AbortSignal,
): Promise<Response> {
  const context = captureRequestContext(signal);
  context.ensureCurrent();
  const params = new URLSearchParams({ path });
  const targetUrl = new URL(`/api/account/webdav/files/download?${params.toString()}`, context.baseUrl);
  if (targetUrl.origin !== new URL(context.baseUrl).origin) {
    throw invalid(400, 'invalid_request');
  }
  const response = await desktopAwareFetch(context, targetUrl, {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    signal,
  });
  context.ensureCurrent();
  if (!response.ok) {
    let code = 'download_failed';
    try {
      const parsed = (await response.json()) as { error?: string };
      if (typeof parsed?.error === 'string' && parsed.error) code = parsed.error;
    } catch {
      // ignore
    }
    throw invalid(response.status, code);
  }
  return guardStreamingResponse(response, context);
}
